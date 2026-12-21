/**
 * Bounded nightly catch-up planner and runner for Lagrange lab verification.
 *
 * Enforces every nightly admission and execution invariant:
 * - Approved Europe/Stockholm nightly window only (00:00-06:00); never runs
 *   outside the window, never backfills prior nights, and never starts paid
 *   cloud execution.
 * - Approved/reviewed canonical main SHA only; never admits unapproved main.
 * - Explicit fleet, role-staffing, telemetry, and thermal-headroom checks
 *   with distinct typed states (`busy-fleet`, `missing-telemetry`,
 *   `thermal-unavailable`, `unstaffed-role`, `stale-proof`, `window-closed`).
 * - Single-admission lock plus atomic no-clobber admission record so replays
 *   and concurrent catch-up calls produce at most one admission and reuse
 *   already-completed evidence.
 */
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {isDirectExecution} from '../entrypoint-identity.js';
import {
  NIGHTLY_ADMISSIONS_DIRECTORY, assertNightlyDirectory, canonicalMainSha,
  freezeNightlyAdmission, readNightlyAdmission, readNightlyFile, stockholmDate,
} from '../nightly-lab-admission.js';
import {
  NIGHTLY_EXECUTION_PHASES, NIGHTLY_INSUFFICIENT_HOSTS_REASON, NIGHTLY_OBSERVATIONS_DIRECTORY,
  NIGHTLY_UNSTAFFED_REASON, readNightlyObservation,
} from '../nightly-lab-observation.js';
import {requestNightlyDispatch} from './nightly-dispatch.js';
import {workerResult} from './nightly-execution.js';
import {nightlyDeadline, nightlySshArgs, readNightlyWorkers} from './nightly-worker-config.js';
import {THERMAL_STATE} from '../checks/wait-for-thermal-headroom.js';
import {
  NIGHTLY_CATCHUP_DECISION, NIGHTLY_CATCHUP_LOCK_SUFFIX, NIGHTLY_CATCHUP_PLAN_SCHEMA,
  NIGHTLY_CATCHUP_REASON, NIGHTLY_CATCHUP_RESULT_SCHEMA, NIGHTLY_EARLY_WARNING_HOURS,
  NIGHTLY_PHASE_DISPOSITION, NIGHTLY_PHYSICAL_HOSTS_DEFAULT, NIGHTLY_WINDOW_CLOSE_HOUR,
} from '../solve/nightly-coverage-constants.js';
import {
  assertEffectiveAdmissionWriterUid, formatNightlyCatchUpHelp, parseNightlyCatchUpArgs,
  resolveEffectiveUid, resolveNightlyRoleUids,
} from '../solve/nightly-controller-access.js';

const APPROVAL_PATH = '/etc/lagrange-nightly/reviewed-main-sha';
const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const DATE_SEPARATOR = '-';
const PHYSICAL_ROLE = 'physical';
const STOCKHOLM_HOUR_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Stockholm',
  hour: '2-digit',
  hourCycle: 'h23',
});
const LOCK_MODE = 0o600;
const EXCLUSIVE_CREATE = 'wx';
const EXISTS_CODE = 'EEXIST';
const NOT_FOUND_CODE = 'ENOENT';
const NO_PROCESS_CODE = 'ESRCH';
const PERMISSION_DENIED_CODE = 'EPERM';
const UTF8 = 'utf8';
const NEWLINE = '\n';
const LOCK_MAX_BYTES = 512;
const INVALID_DATE_ERROR = 'invalid-nightly-catchup-date';
const ACCOUNT_UNAVAILABLE_ERROR = 'nightly-catchup-account-unavailable';
const CANONICAL_MAIN_UNAVAILABLE_MESSAGE = 'nightly-admission-canonical-main-unavailable';
const JSON_INDENT = 2;
const EXIT_SUCCESS = 0;
const EXIT_REFUSED = 1;
const NO_CATCHUP_RESULT = null;
const SSH_PROBE = Object.freeze({
  BIN: '/usr/bin/ssh', ENV: Object.freeze({PATH: '/usr/bin:/bin', HOME: '/nonexistent'}), CWD: '/',
  STDIO: Object.freeze(['pipe', 'pipe', 'ignore']), OPERATION: 'inspect',
  PHASES: Object.freeze(['corpus', 'static', 'models']), TIMEOUT_MS: 15_000, OUTPUT_LIMIT: 65_536,
  KILL: 'SIGKILL', BUSY_REASON: 'worker-busy', THERMAL_REASON: 'worker-thermal',
  DATA: 'data', ERROR: 'error', CLOSE: 'close',
});
const EMPTY_STRING = '';
const WORKER_READINESS = Object.freeze({
  ELIGIBLE: 'eligible', BUSY: 'busy', MISSING_TELEMETRY: 'missing-telemetry', HOT: 'hot',
});
const PRESENT_KIND = 'present';
const ABSENT_KIND = 'absent';
const SOURCE_STAFFING_RULES = Object.freeze([
  {
    matches: (ctx) => !isValidSha(ctx.approvedSha),
    decision: NIGHTLY_CATCHUP_DECISION.REFUSED,
    reason: NIGHTLY_CATCHUP_REASON.UNAPPROVED_SOURCE,
  },
  {
    matches: (ctx) => !isValidSha(ctx.canonicalMain),
    decision: NIGHTLY_CATCHUP_DECISION.REFUSED,
    reason: NIGHTLY_CATCHUP_REASON.CANONICAL_MAIN_UNAVAILABLE,
  },
  {
    matches: (ctx) => ctx.canonicalMain !== ctx.approvedSha,
    decision: NIGHTLY_CATCHUP_DECISION.REFUSED,
    reason: NIGHTLY_CATCHUP_REASON.UNAPPROVED_SOURCE,
  },
  {
    matches: (ctx) => ctx.workers.length === 0,
    decision: NIGHTLY_CATCHUP_DECISION.REFUSED,
    reason: NIGHTLY_CATCHUP_REASON.NO_COMMISSIONED_WORKERS,
  },
  {
    matches: (ctx) => ctx.staffing.staffedRoles.length === 0 ||
      (ctx.requireFullStaff && ctx.staffing.unstaffedRoles.length > 0),
    decision: NIGHTLY_CATCHUP_DECISION.REFUSED,
    reason: NIGHTLY_CATCHUP_REASON.UNSTAFFED_ROLE,
  },
  {
    matches: (ctx) => ctx.requireCompleteTelemetry && ctx.fleet.missingTelemetryWorkers.length > 0,
    decision: NIGHTLY_CATCHUP_DECISION.REFUSED,
    reason: NIGHTLY_CATCHUP_REASON.MISSING_TELEMETRY,
  },
  {
    matches: (ctx) => ctx.eligibleStaffedRoles.length === 0,
    decision: NIGHTLY_CATCHUP_DECISION.REFUSED,
    resolveReason: (ctx) => refusalReasonForFleet(ctx.fleet),
  },
]);

function toInstantDate(now) {
  if (now instanceof Date) return now;
  if (typeof now === 'number' || typeof now === 'string') return new Date(now);
  return now();
}

function stockholmHour(instant) {
  return Number(STOCKHOLM_HOUR_FORMAT.format(instant));
}

function isValidSha(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split(DATE_SEPARATOR).map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day;
}

function assertValidCatchUpDate(value) {
  if (!isValidCalendarDate(value)) {
    throw Object.assign(new Error(INVALID_DATE_ERROR), {code: INVALID_DATE_ERROR});
  }
}

function readMapEntry(workerStates, workerName) {
  if (!workerStates) return null;
  if (workerStates instanceof Map) {
    return workerStates.has(workerName) ? workerStates.get(workerName) : null;
  }
  if (Array.isArray(workerStates)) {
    return workerStates.find((entry) => entry && entry.name === workerName) ?? null;
  }
  if (typeof workerStates === 'object' && Object.hasOwn(workerStates, workerName)) {
    return workerStates[workerName];
  }
  return null;
}

function classifyWorkerReadiness(worker, workerStates) {
  const observed = readMapEntry(workerStates, worker.name);
  if (!observed || typeof observed !== 'object') return WORKER_READINESS.MISSING_TELEMETRY;
  if (observed.reachable === false) return WORKER_READINESS.MISSING_TELEMETRY;
  if (observed.busy === true) return WORKER_READINESS.BUSY;
  if (observed.inspectedEligible === true) return WORKER_READINESS.ELIGIBLE;
  const telemetry = observed.telemetry;
  if (!telemetry || typeof telemetry !== 'object') return WORKER_READINESS.MISSING_TELEMETRY;
  if (telemetry.state === THERMAL_STATE.HOLD) return WORKER_READINESS.HOT;
  const hasNumbers = Number.isFinite(telemetry.cpuCelsius) &&
    Number.isFinite(telemetry.nvmeCelsius);
  if (telemetry.state === THERMAL_STATE.OK && hasNumbers) {
    return WORKER_READINESS.ELIGIBLE;
  }
  return WORKER_READINESS.MISSING_TELEMETRY;
}

function evaluateRoleStaffing(workers, requiredRoles, physicalHostsRequired) {
  const staffedRoles = [];
  const unstaffedRoles = [];
  for (const role of requiredRoles) {
    const roleWorkers = workers.filter((worker) =>
      Array.isArray(worker.roles) && worker.roles.includes(role));
    if (role === PHYSICAL_ROLE && roleWorkers.length < physicalHostsRequired) {
      unstaffedRoles.push({
        role,
        reason: NIGHTLY_INSUFFICIENT_HOSTS_REASON,
        phaseDisposition: NIGHTLY_PHASE_DISPOSITION.OUTSTANDING,
      });
      continue;
    }
    if (roleWorkers.length === 0) {
      unstaffedRoles.push({
        role,
        reason: NIGHTLY_UNSTAFFED_REASON,
        phaseDisposition: NIGHTLY_PHASE_DISPOSITION.OUTSTANDING,
      });
      continue;
    }
    staffedRoles.push(role);
  }
  return {staffedRoles, unstaffedRoles};
}

function partitionWorkerFleet(workers, workerStates) {
  const eligibleWorkers = [];
  const busyWorkers = [];
  const missingTelemetryWorkers = [];
  const hotWorkers = [];
  for (const worker of workers) {
    const readiness = classifyWorkerReadiness(worker, workerStates);
    if (readiness === WORKER_READINESS.ELIGIBLE) eligibleWorkers.push(worker);
    else if (readiness === WORKER_READINESS.BUSY) busyWorkers.push(worker.name);
    else if (readiness === WORKER_READINESS.HOT) hotWorkers.push(worker.name);
    else missingTelemetryWorkers.push(worker.name);
  }
  return {eligibleWorkers, busyWorkers, missingTelemetryWorkers, hotWorkers};
}

function eligibleRolesFromFleet(staffedRoles, eligibleWorkers, physicalHostsRequired) {
  return staffedRoles.filter((role) => {
    const count = eligibleWorkers.filter((worker) =>
      Array.isArray(worker.roles) && worker.roles.includes(role)).length;
    return role === PHYSICAL_ROLE ? count >= physicalHostsRequired : count > 0;
  });
}

function isProofStale(proofFreshness) {
  if (!proofFreshness || typeof proofFreshness !== 'object') return false;
  if (proofFreshness.staleCleanProof === true) return true;
  if (proofFreshness.lastCleanProofAgeHours === null) return true;
  return Number.isFinite(proofFreshness.lastCleanProofAgeHours) &&
    proofFreshness.lastCleanProofAgeHours >= NIGHTLY_EARLY_WARNING_HOURS;
}

function collectPlanConditions({
  windowClosed, unstaffedRoles, fleet, staleProof,
}) {
  const conditions = [];
  if (windowClosed) conditions.push(NIGHTLY_CATCHUP_REASON.WINDOW_CLOSED);
  if (unstaffedRoles.length > 0) conditions.push(NIGHTLY_CATCHUP_REASON.UNSTAFFED_ROLE);
  if (fleet.busyWorkers.length > 0) conditions.push(NIGHTLY_CATCHUP_REASON.BUSY_FLEET);
  if (fleet.missingTelemetryWorkers.length > 0) {
    conditions.push(NIGHTLY_CATCHUP_REASON.MISSING_TELEMETRY);
  }
  if (fleet.hotWorkers.length > 0) conditions.push(NIGHTLY_CATCHUP_REASON.THERMAL_UNAVAILABLE);
  if (staleProof) conditions.push(NIGHTLY_CATCHUP_REASON.STALE_PROOF);
  return conditions;
}

function refusalReasonForFleet(fleet) {
  if (fleet.missingTelemetryWorkers.length > 0) {
    return NIGHTLY_CATCHUP_REASON.MISSING_TELEMETRY;
  }
  if (fleet.busyWorkers.length > 0) return NIGHTLY_CATCHUP_REASON.BUSY_FLEET;
  if (fleet.hotWorkers.length > 0) return NIGHTLY_CATCHUP_REASON.THERMAL_UNAVAILABLE;
  return NIGHTLY_CATCHUP_REASON.BUSY_FLEET;
}

function buildPlanRecord({
  decision, reason, date, sha, deadlineMs, remainingWindowMs, admit, reusedExisting,
  duplicatePrevented, staffing, eligibleStaffedRoles, fleet, staleProof, conditions,
}) {
  return {
    schema: NIGHTLY_CATCHUP_PLAN_SCHEMA,
    decision,
    reason,
    date,
    sha,
    deadlineMs,
    remainingWindowMs,
    admit,
    reusedExisting,
    duplicatePrevented,
    paidCloudExecutionPermitted: false,
    staleProof,
    staffedRoles: staffing.staffedRoles,
    eligibleStaffedRoles,
    unstaffedRoles: staffing.unstaffedRoles,
    eligibleWorkers: fleet.eligibleWorkers.map((worker) => worker.name),
    busyWorkers: fleet.busyWorkers,
    missingTelemetryWorkers: fleet.missingTelemetryWorkers,
    hotWorkers: fleet.hotWorkers,
    conditions,
  };
}

function decideSourceAndStaffing(context) {
  const matched = SOURCE_STAFFING_RULES.find((rule) => rule.matches(context));
  const decision = matched ? matched.decision : NIGHTLY_CATCHUP_DECISION.ADMIT;
  let reason = NIGHTLY_CATCHUP_REASON.SLEPT_THROUGH_MIDNIGHT;
  if (matched) {
    reason = matched.resolveReason ? matched.resolveReason(context) : matched.reason;
  }
  return {decision, reason};
}

const CATCHUP_PLAN_DEFAULTS = Object.freeze({
  now: () => new Date(), targetDate: null, existingAdmission: null, existingObservation: null,
  approvedSha: null, canonicalMainSha: null, workers: Object.freeze([]),
  requiredRoles: NIGHTLY_EXECUTION_PHASES, physicalHostsRequired: NIGHTLY_PHYSICAL_HOSTS_DEFAULT,
  workerStates: null, probeWorkerStates: null, requireFullStaff: false,
  requireCompleteTelemetry: false, proofFreshness: null,
});

function isWindowClosedAt(date, today, nowDate, deadlineMs) {
  return date !== today || stockholmHour(nowDate) >= NIGHTLY_WINDOW_CLOSE_HOUR ||
    nowDate.getTime() >= deadlineMs;
}

function replayPlanRecord({
  existingAdmission, existingObservation, date, deadlineMs, remainingWindowMs,
  staffing, eligibleStaffedRoles, fleet, staleProof, conditions,
}) {
  const completed = Boolean(
    existingObservation && existingObservation.date === date &&
    existingObservation.sha === existingAdmission.sha,
  );
  return buildPlanRecord({
    decision: NIGHTLY_CATCHUP_DECISION.VALID_REUSE,
    reason: completed ? NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED :
      NIGHTLY_CATCHUP_REASON.ALREADY_ADMITTED,
    date, sha: existingAdmission.sha, deadlineMs, remainingWindowMs,
    admit: false, reusedExisting: true, duplicatePrevented: true,
    staffing, eligibleStaffedRoles, fleet, staleProof, conditions,
  });
}

/**
 * Pure bounded catch-up planner. Evaluates approved Stockholm window, existing
 * admission/observation replay, reviewed source SHA, role staffing, telemetry,
 * thermal headroom, and proof freshness without performing I/O.
 * @param {Object} [snapshot]
 * @return {Object}
 */
export function planNightlyCatchUp(snapshot = {}) {
  const opts = {...CATCHUP_PLAN_DEFAULTS, ...snapshot};
  const nowDate = toInstantDate(opts.now);
  const today = stockholmDate(nowDate);
  const date = opts.targetDate ?? today;
  assertValidCatchUpDate(date);
  const deadlineMs = nightlyDeadline(date);
  const remainingWindowMs = Math.max(0, deadlineMs - nowDate.getTime());
  const windowClosed = isWindowClosedAt(date, today, nowDate, deadlineMs);
  const staffing = evaluateRoleStaffing(
    opts.workers, opts.requiredRoles, opts.physicalHostsRequired,
  );
  const fleet = partitionWorkerFleet(opts.workers, opts.workerStates);
  const eligibleStaffedRoles = eligibleRolesFromFleet(
    staffing.staffedRoles, fleet.eligibleWorkers, opts.physicalHostsRequired,
  );
  const staleProof = isProofStale(opts.proofFreshness);
  const conditions = collectPlanConditions({
    windowClosed, unstaffedRoles: staffing.unstaffedRoles, fleet, staleProof,
  });
  if (opts.existingAdmission?.date === date) {
    return replayPlanRecord({
      existingAdmission: opts.existingAdmission, existingObservation: opts.existingObservation,
      date, deadlineMs, remainingWindowMs, staffing, eligibleStaffedRoles,
      fleet, staleProof, conditions,
    });
  }
  const sha = isValidSha(opts.approvedSha) ? opts.approvedSha : null;
  if (windowClosed) {
    return buildPlanRecord({
      decision: NIGHTLY_CATCHUP_DECISION.REFUSED, reason: NIGHTLY_CATCHUP_REASON.WINDOW_CLOSED,
      date, sha, deadlineMs, remainingWindowMs: 0, admit: false, reusedExisting: false,
      duplicatePrevented: false, staffing, eligibleStaffedRoles, fleet, staleProof, conditions,
    });
  }
  const outcome = decideSourceAndStaffing({
    approvedSha: opts.approvedSha, canonicalMain: opts.canonicalMainSha,
    workers: opts.workers, staffing, requireFullStaff: opts.requireFullStaff,
    requireCompleteTelemetry: opts.requireCompleteTelemetry, fleet, eligibleStaffedRoles,
  });
  return buildPlanRecord({
    decision: outcome.decision, reason: outcome.reason, date, sha, deadlineMs, remainingWindowMs,
    admit: outcome.decision === NIGHTLY_CATCHUP_DECISION.ADMIT,
    reusedExisting: false, duplicatePrevented: false,
    staffing, eligibleStaffedRoles, fleet, staleProof, conditions,
  });
}

function readResult(kind, value) {
  return {kind, value};
}

function readOptionalAdmission(directory, date, ownerUid) {
  try {
    return readResult(PRESENT_KIND, readNightlyAdmission(directory, date, ownerUid));
  } catch (error) {
    if (error.code === NOT_FOUND_CODE) return readResult(ABSENT_KIND, null);
    throw error;
  }
}

function readOptionalObservation(observationsDirectory, date, sha, observerUid, reader) {
  try {
    return readResult(PRESENT_KIND, reader({
      directory: observationsDirectory, date, sha, ownerUid: observerUid,
    }));
  } catch (error) {
    if (error.code === NOT_FOUND_CODE) return readResult(ABSENT_KIND, null);
    throw error;
  }
}

function readOptionalApprovedSha(approval, approvalUid) {
  try {
    const raw = readNightlyFile(path.dirname(approval), path.basename(approval), approvalUid);
    const trimmed = raw.endsWith(NEWLINE) ? raw.slice(0, -1) : raw;
    return isValidSha(trimmed) ? readResult(PRESENT_KIND, trimmed) : readResult(ABSENT_KIND, null);
  } catch (error) {
    if (error.code === NOT_FOUND_CODE) return readResult(ABSENT_KIND, null);
    throw error;
  }
}

function readOptionalMainSha(mainShaFn) {
  try {
    const sha = mainShaFn();
    return isValidSha(sha) ? readResult(PRESENT_KIND, sha) : readResult(ABSENT_KIND, null);
  } catch (error) {
    if (error.message === CANONICAL_MAIN_UNAVAILABLE_MESSAGE) {
      return readResult(ABSENT_KIND, null);
    }
    throw error;
  }
}

function isHolderProcessAlive(pid) {
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === NO_PROCESS_CODE) alive = false;
    else if (error.code !== PERMISSION_DENIED_CODE) throw error;
  }
  return alive;
}

function readLockHolderMetadata(lockPath) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath, {bigint: true});
  } catch (error) {
    if (error.code === NOT_FOUND_CODE) return null;
    throw error;
  }
  if (!stat.isFile() || stat.size === 0n || stat.size > BigInt(LOCK_MAX_BYTES)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, UTF8));
  } catch (error) {
    if (error instanceof SyntaxError || error.code === NOT_FOUND_CODE) return null;
    throw error;
  }
  const pid = parsed?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  return {pid, dev: stat.dev, ino: stat.ino};
}

function unlinkDeadHolderLock(lockPath) {
  const holder = readLockHolderMetadata(lockPath);
  if (!holder || isHolderProcessAlive(holder.pid)) return false;
  let current;
  try {
    current = fs.lstatSync(lockPath, {bigint: true});
  } catch (error) {
    if (error.code === NOT_FOUND_CODE) return true;
    throw error;
  }
  if (!current.isFile() || current.dev !== holder.dev || current.ino !== holder.ino) return false;
  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    if (error.code !== NOT_FOUND_CODE) throw error;
  }
  return true;
}

function createExclusiveLockFile(lockPath, date, acquiredAt) {
  const fd = fs.openSync(lockPath, EXCLUSIVE_CREATE, LOCK_MODE);
  try {
    const payload = JSON.stringify({pid: process.pid, date, acquiredAt}) + NEWLINE;
    fs.writeFileSync(fd, payload, UTF8);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return readResult(PRESENT_KIND, lockPath);
}

function acquireSingleAdmissionLock(lockPath, date, acquiredAt) {
  try {
    return createExclusiveLockFile(lockPath, date, acquiredAt);
  } catch (error) {
    if (error.code !== EXISTS_CODE) throw error;
  }
  if (!unlinkDeadHolderLock(lockPath)) return readResult(ABSENT_KIND, null);
  try {
    return createExclusiveLockFile(lockPath, date, acquiredAt);
  } catch (error) {
    if (error.code === EXISTS_CODE) return readResult(ABSENT_KIND, null);
    throw error;
  }
}

function releaseSingleAdmissionLock(lockPath) {
  const holder = readLockHolderMetadata(lockPath);
  if (holder && holder.pid !== process.pid) return;
  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    if (error.code !== NOT_FOUND_CODE) throw error;
  }
}

function buildCatchUpResult({
  decision, reason, date, sha, plan, admission, observation, admitted, executed,
  duplicatePrevented,
}) {
  return {
    schema: NIGHTLY_CATCHUP_RESULT_SCHEMA, decision, reason, date, sha, plan,
    admission, observation, admitted, executed, duplicatePrevented,
    paidCloudExecutionStarted: false,
  };
}

const CATCHUP_RUNNER_DEFAULTS = Object.freeze({
  directory: NIGHTLY_ADMISSIONS_DIRECTORY, observationsDirectory: NIGHTLY_OBSERVATIONS_DIRECTORY,
  lockDirectory: null, approval: APPROVAL_PATH, approvalUid: 0, now: () => new Date(),
  targetDate: null, mainSha: canonicalMainSha, workers: Object.freeze([]),
  requiredRoles: NIGHTLY_EXECUTION_PHASES, physicalHostsRequired: NIGHTLY_PHYSICAL_HOSTS_DEFAULT,
  workerStates: null, probeWorkerStates: null, requireFullStaff: false,
  requireCompleteTelemetry: false, proofFreshness: null, observe: null,
  readObservation: readNightlyObservation,
});

function catchUpRunnerOptions(options) {
  const merged = {...CATCHUP_RUNNER_DEFAULTS, ...options};
  const directory = path.resolve(merged.directory);
  const observationsDirectory = path.resolve(merged.observationsDirectory);
  const lockDirectory = path.resolve(merged.lockDirectory ?? directory);
  const approval = merged.approval ? path.resolve(merged.approval) : merged.approval;
  const roles = resolveNightlyRoleUids({
    admissionDirectory: directory, observationsDirectory, custodyDirectory: null,
    admissionUid: options.ownerUid, observerUid: options.observerUid, lookupUid: options.lookupUid,
  });
  if (!roles.ok) {
    const err = new Error(roles.detail);
    throw Object.assign(err, {code: ACCOUNT_UNAVAILABLE_ERROR, accounts: roles.missingAccounts});
  }
  return {
    ...merged, directory, observationsDirectory, lockDirectory, approval,
    ownerUid: roles.resolvedUids.admissionUid, observerUid: roles.resolvedUids.observerUid,
    effectiveUid: options.effectiveUid === undefined ? resolveEffectiveUid() : options.effectiveUid,
  };
}

function contendedLockResult(opts, date) {
  const existing = readOptionalAdmission(opts.directory, date, opts.ownerUid);
  if (existing.kind !== PRESENT_KIND) {
    return buildCatchUpResult({
      decision: NIGHTLY_CATCHUP_DECISION.REFUSED, reason: NIGHTLY_CATCHUP_REASON.LOCK_CONTENDED,
      date, sha: null, plan: null, admission: null, observation: null,
      admitted: false, executed: false, duplicatePrevented: true,
    });
  }
  const obs = readOptionalObservation(
    opts.observationsDirectory, date, existing.value.sha, opts.observerUid, opts.readObservation,
  );
  return buildCatchUpResult({
    decision: NIGHTLY_CATCHUP_DECISION.VALID_REUSE,
    reason: obs.kind === PRESENT_KIND ? NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED :
      NIGHTLY_CATCHUP_REASON.ALREADY_ADMITTED,
    date, sha: existing.value.sha, plan: null, admission: existing.value, observation: obs.value,
    admitted: false, executed: false, duplicatePrevented: true,
  });
}

const INSPECT_REFUSAL_STATES = Object.freeze({
  [SSH_PROBE.BUSY_REASON]: Object.freeze({reachable: true, busy: true, telemetry: null}),
  [SSH_PROBE.THERMAL_REASON]: Object.freeze({
    reachable: true, busy: false, telemetry: Object.freeze({state: THERMAL_STATE.HOLD}),
  }),
});

function inspectResultToWorkerState(parsed) {
  if (parsed?.eligible === true) {
    return {reachable: true, busy: false, inspectedEligible: true, observedAt: parsed.observedAt};
  }
  const mapped = INSPECT_REFUSAL_STATES[parsed?.verdict?.reason];
  return mapped ?? {reachable: false, telemetry: null};
}

function defaultRunSshInspect(worker, requestJson, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(SSH_PROBE.BIN, nightlySshArgs(worker), {
      env: SSH_PROBE.ENV, cwd: SSH_PROBE.CWD, stdio: SSH_PROBE.STDIO,
      timeout: timeoutMs, killSignal: SSH_PROBE.KILL,
    });
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      const stdout = bytes <= SSH_PROBE.OUTPUT_LIMIT ?
        Buffer.concat(chunks).toString(UTF8) : EMPTY_STRING;
      resolve({status, stdout});
    };
    child.stdout.on(SSH_PROBE.DATA, (chunk) => {
      bytes += chunk.length;
      if (bytes <= SSH_PROBE.OUTPUT_LIMIT) chunks.push(chunk);
      else child.kill(SSH_PROBE.KILL);
    });
    child.stdin.on(SSH_PROBE.ERROR, () => {});
    child.once(SSH_PROBE.ERROR, () => finish(null));
    child.once(SSH_PROBE.CLOSE, (status) => finish(status));
    child.stdin.end(requestJson);
  });
}

/**
 * Probe commissioned nightly workers using the canonical SSH `inspect` wire
 * protocol (`nightlySshArgs` + `workerResult`), failing closed whenever any
 * worker cannot be verified.
 * @param {Object} input
 * @return {Promise<Object>}
 */
export async function probeNightlyWorkerStates({
  workers, date, sha, now, deadline, runSsh = defaultRunSshInspect,
}) {
  if (!Array.isArray(workers) || workers.length === 0) return {};
  const startedMs = toInstantDate(now).getTime();
  if (!isValidSha(sha) || startedMs >= deadline) return {};
  const admittedAt = new Date(startedMs).toISOString();
  const timeoutMs = Math.min(SSH_PROBE.TIMEOUT_MS, Math.max(1, deadline - startedMs));
  const entries = await Promise.all(workers.map(async (worker) => {
    const phase = Array.isArray(worker?.roles) ?
      worker.roles.find((role) => SSH_PROBE.PHASES.includes(role)) : null;
    if (!phase) return [worker.name, {reachable: false, telemetry: null}];
    const request = {
      date, sha, files: [], phase, operation: SSH_PROBE.OPERATION, worker: worker.name,
    };
    const {status, stdout} = await runSsh(worker, JSON.stringify(request) + NEWLINE, timeoutMs);
    return [worker.name, inspectResultToWorkerState(
      workerResult(stdout, status, request, admittedAt, deadline),
    )];
  }));
  return Object.fromEntries(entries);
}

async function resolveProbedWorkerStates(probe, input) {
  try {
    return readResult(PRESENT_KIND, await probe(input));
  } catch (error) {
    return {kind: ABSENT_KIND, value: null, error: error?.message || EMPTY_STRING};
  }
}

async function executeLockedCatchUp(opts, clock, current, today, date) {
  const existing = readOptionalAdmission(opts.directory, date, opts.ownerUid);
  const existingObservation = existing.kind === PRESENT_KIND ?
    readOptionalObservation(
      opts.observationsDirectory, date, existing.value.sha, opts.observerUid, opts.readObservation,
    ).value : null;
  const needsSourceCheck = existing.kind === ABSENT_KIND &&
    !isWindowClosedAt(date, today, current, nightlyDeadline(date));
  const approvedSha = needsSourceCheck ?
    readOptionalApprovedSha(opts.approval, opts.approvalUid).value : null;
  const canonicalMain = needsSourceCheck ? readOptionalMainSha(opts.mainSha).value : null;
  const needsProbe = needsSourceCheck && opts.workerStates === null &&
    typeof opts.probeWorkerStates === 'function' &&
    isValidSha(approvedSha) && approvedSha === canonicalMain &&
    Array.isArray(opts.workers) && opts.workers.length > 0;
  const probed = needsProbe ? await resolveProbedWorkerStates(opts.probeWorkerStates, {
    workers: opts.workers, date, sha: approvedSha, now: current, deadline: nightlyDeadline(date),
  }) : readResult(PRESENT_KIND, opts.workerStates);
  const plan = planNightlyCatchUp({
    now: current, targetDate: date, existingAdmission: existing.value, existingObservation,
    approvedSha, canonicalMainSha: canonicalMain, workers: opts.workers,
    requiredRoles: opts.requiredRoles, physicalHostsRequired: opts.physicalHostsRequired,
    workerStates: probed.value, requireFullStaff: opts.requireFullStaff,
    requireCompleteTelemetry: opts.requireCompleteTelemetry, proofFreshness: opts.proofFreshness,
  });
  if (plan.decision !== NIGHTLY_CATCHUP_DECISION.ADMIT) {
    return buildCatchUpResult({
      decision: plan.decision, reason: plan.reason, date, sha: plan.sha, plan,
      admission: existing.value, observation: existingObservation,
      admitted: false, executed: false, duplicatePrevented: plan.duplicatePrevented,
    });
  }
  const admission = freezeNightlyAdmission({
    directory: opts.directory, approval: opts.approval, ownerUid: opts.ownerUid,
    approvalUid: opts.approvalUid, now: clock, mainSha: opts.mainSha,
  });
  const observation = opts.observe !== null ? await opts.observe({admission, plan, now: clock}) :
    null;
  return buildCatchUpResult({
    decision: NIGHTLY_CATCHUP_DECISION.ADMIT, reason: plan.reason, date, sha: admission.sha,
    plan, admission, observation, admitted: true, executed: opts.observe !== null,
    duplicatePrevented: false,
  });
}

/**
 * Execute bounded catch-up admission (and optional observation callback) under
 * an exclusive single-admission lock and atomic no-clobber admission record.
 * @param {Object} [options]
 * @return {Promise<Object>}
 */
export async function runNightlyCatchUp(options = {}) {
  const clock = () => toInstantDate(options.now ?? CATCHUP_RUNNER_DEFAULTS.now);
  const current = clock();
  const today = stockholmDate(current);
  const date = options.targetDate ?? today;
  assertValidCatchUpDate(date);
  const opts = catchUpRunnerOptions(options);

  assertNightlyDirectory(opts.directory, opts.ownerUid);
  assertNightlyDirectory(opts.lockDirectory, opts.ownerUid);
  assertEffectiveAdmissionWriterUid(opts.ownerUid, opts.effectiveUid);
  const lockPath = path.join(opts.lockDirectory, `${date}${NIGHTLY_CATCHUP_LOCK_SUFFIX}`);
  const lock = acquireSingleAdmissionLock(lockPath, date, current.toISOString());
  if (lock.kind === ABSENT_KIND) return contendedLockResult(opts, date);
  try {
    return await executeLockedCatchUp(opts, clock, current, today, date);
  } finally {
    releaseSingleAdmissionLock(lockPath);
  }
}

/**
 * Controller-wired nightly catch-up entrypoint. Reads the commissioned worker
 * inventory, enforces the approved Stockholm window and single-admission lock,
 * freezes today's reviewed SHA once, and hands off newly admitted runs to the
 * controller dispatch path (`requestNightlyDispatch` by default).
 * @param {Object} [options]
 * @return {Promise<Object>}
 */
export async function runNightlyControllerCatchUp(options = {}) {
  const {
    readWorkers = readNightlyWorkers,
    probeWorkerStates = probeNightlyWorkerStates,
    dispatch = ({admission}) => requestNightlyDispatch(admission),
    workers = null,
    ...rest
  } = options;
  const commissionedWorkers = Array.isArray(workers) ? workers : readWorkers();
  return runNightlyCatchUp({
    ...rest,
    workers: commissionedWorkers,
    probeWorkerStates,
    observe: async ({admission, plan, now}) => (await dispatch({admission, plan, now})) ?? null,
  });
}

/**
 * CLI wrapper for the controller catch-up entrypoint.
 * @param {string[]} [argv]
 * @param {Object} [overrides]
 * @return {Promise<{result: Object|null, exitCode: number, output: string}>}
 */
export async function runNightlyCatchUpCli(argv = process.argv.slice(2), overrides = {}) {
  const parsed = parseNightlyCatchUpArgs(argv);
  if (!parsed.ok) {
    return {result: NO_CATCHUP_RESULT, exitCode: EXIT_REFUSED, output: `${parsed.error}${NEWLINE}`};
  }
  if (parsed.help) {
    return {result: NO_CATCHUP_RESULT, exitCode: EXIT_SUCCESS, output: formatNightlyCatchUpHelp()};
  }
  const {json, options} = parsed;
  const result = await runNightlyControllerCatchUp({...options, ...overrides});
  const exitCode = result.decision === NIGHTLY_CATCHUP_DECISION.REFUSED ?
    EXIT_REFUSED : EXIT_SUCCESS;
  const summary = `nightly catch-up ${result.date}: decision=${result.decision} ` +
    `reason=${result.reason} admitted=${result.admitted} ` +
    `duplicatePrevented=${result.duplicatePrevented}${NEWLINE}`;
  const output = json ? JSON.stringify(result, null, JSON_INDENT) + NEWLINE : summary;
  return {result, exitCode, output};
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const {exitCode, output, result} = await runNightlyCatchUpCli(process.argv.slice(2));
  const stream = result === NO_CATCHUP_RESULT && exitCode !== EXIT_SUCCESS ?
    process.stderr : process.stdout;
  stream.write(output);
  process.exitCode = exitCode;
}

// Installed Harnessd native-work-v1 contract loader, read-only occupancy
// observation, native status normalization, 5-way failure classification,
// and per-physical-host slot serialization with policy cadence enforcement.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {
  nodeSatisfiesEngineRange,
  parseNodeEngineRange,
} from '../checks/test-resource-classification-requirements.js';
import {
  EXCLUDED_FLEET_HOSTS,
  FLEET_REFUSAL_CODE,
  FleetOnlyRefusalError,
  allowUnmeasurableWorkers,
  isFleetOnlyMode,
} from './fleet-policy.js';

const DEFAULT_CONTRACT_REL_PATH =
  '.local/share/harnessd/native-work-v1/src/native-lab-work.js';
const MAX_BUSY_RETRIES_PER_TASK = 3;
const MAX_BUSY_QUEUE_WAIT_MS = 60_000;
const MILLIDEGREES_PER_C = 1000;
const THERMAL_REFRESH_MAX_CPU_C = 58;
const NEWLINE = '\n';
const LIST_SEP = ', ';
const DEFAULT_SLOT_HOST = 'unknown-host';
const SLOT_FN_REQUIRED_ERROR = 'withPhysicalHostSlot requires a task function';
const MISSING_CONTRACT_PREFIX =
  'installed Harnessd native-work contract not found at ';
const INVALID_CONTRACT_PREFIX =
  'installed Harnessd native-work contract missing required exports at ';
const BAD_OCCUPANCY = 'Harnessd occupancy response invalid';
const OP_OCCUPANCY = 'occupancy';
const OP_STATUS = 'status';
const UUID_PATTERN = /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/u;

const NATIVE_FAILURE_CLASS = Object.freeze({
  CANCELLED: 'CANCELLED', DEADLINE: 'DEADLINE', PROVEN_BUSY: 'PROVEN_BUSY',
  COOLING: 'COOLING', UNCERTAIN: 'UNCERTAIN',
});
const NATIVE_CODE = Object.freeze({
  CANCELLED: 'NATIVE_CANCELLED', DEADLINE: 'NATIVE_DEADLINE', HOST_BUSY: 'NATIVE_HOST_BUSY',
  HOST_COOLING: 'NATIVE_HOST_COOLING', UNCERTAIN: 'NATIVE_UNCERTAIN',
});
const NATIVE_STATE = Object.freeze({COOLING: 'COOLING'});
const OBSERVE_SCOPE = Object.freeze({
  MEASURED: 'measured', EXCLUDED_CONTROLLER: 'excluded-controller',
  EXCLUDED_UNMEASURABLE: 'excluded-unmeasurable', EXCLUDED_UNSUPPORTED: 'excluded-unsupported',
  EXCLUDED_QUARANTINED: 'excluded-quarantined', EXCLUDED_UNRESOLVED: 'excluded-unresolved',
});
const OBSERVE_MODE = Object.freeze({SENSOR_REQUIRED: 'sensor-required'});
const OBSERVE_STATE = Object.freeze({
  READY: 'READY', FREE: 'FREE', BUSY: 'BUSY', UNSUPPORTED: 'UNSUPPORTED',
});
const UNSUPPORTED_OBSERVE_REASONS = Object.freeze(new Set([
  'WORKER_OBSERVE_UNSUPPORTED', 'CONTROLLER_OCCUPANCY_UNSUPPORTED',
]));
const EXCLUSION_REASON = Object.freeze({
  CONTROLLER: 'controller-host-excluded', HOST_NOT_READY: 'host-not-ready',
  OBSERVE_UNSUPPORTED: 'WORKER_OBSERVE_UNSUPPORTED', UNMEASURABLE: 'operator-paced-unmeasurable',
  MISSING_ENDPOINT: 'missing-endpoint', WORKER_NOT_READY: 'worker-not-ready',
  GENERATION_MISMATCH: 'generation-mismatch', THERMAL_NOT_READY: 'thermal-not-ready',
  INELIGIBLE: 'ineligible-observed-host',
});
const NO_EXCLUSION_REASON = null;
const EXCLUDED_HOSTS_SET = new Set(EXCLUDED_FLEET_HOSTS);

const CRITICAL_DISK_PACKAGES = Object.freeze([
  'better-sqlite3', 'eslint', 'tap', 'knip', 'ajv', 'fast-check',
]);
const DEPS_TEXT = Object.freeze({
  UTF8: 'utf8', PKG_JSON: 'package.json', NODE_MODULES_PREFIX: 'node_modules/',
  INSTALLED_LOCK_NAME: '.package-lock.json', SQLITE_PKG: 'better-sqlite3',
  SQLITE_MEMORY: ':memory:', SQLITE_PROBE: 'SELECT 1 AS ok', SQLITE_BAD_ROW: 'bad-sqlite-row',
});
const VERIFY_REASON = Object.freeze({
  NODE_RANGE: 'node-version-incompatible', NODE_ABI: 'node-abi-mismatch',
  MISSING_LOCK: 'missing-installed-lock', INVALID_LOCK: 'invalid-lockfile-json',
  PACKAGES_DIFFER: 'packages-differ', ADDON_INCOMPATIBLE: 'native-addon-incompatible',
  MISSING_PREFIX: 'missing:', VERSION_PREFIX: 'version:',
  INTEGRITY_MISSING_PREFIX: 'integrity-missing:', INTEGRITY_MISMATCH_PREFIX: 'integrity-mismatch:',
  EXTRA_PREFIX: 'extra:', DISK_MANIFEST_PREFIX: 'disk-manifest:',
});
const MISMATCH_SAMPLE_LIMIT = 8;
const CONTRACT_SUBPROCESS_TIMEOUT_MS = 10_000;
const CONTRACT_EXEC = Object.freeze({
  ESM_FLAG: '--input-type=module', EVAL_FLAG: '-e', PARSE_ENV: 'parseNativeErrorEnvelope',
  VERIFY_BUSY: 'verifyNativeBusyOutcome', HOST_ELIGIBLE: 'isObservedHostEligible',
});
const CONTRACT_PROBE_SCRIPT =
  'import {pathToFileURL} from "node:url";' +
  'const m=await import(pathToFileURL(process.argv[1]).href);' +
  'const miss=[...["NATIVE_ERROR_PREFIX","NATIVE_ERROR_SCHEMA"]' +
  '.filter((k)=>typeof m?.[k]!=="string"||!m[k].length),' +
  '...["parseNativeErrorEnvelope","verifyNativeBusyOutcome","isObservedHostEligible"]' +
  '.filter((k)=>typeof m?.[k]!=="function")];' +
  'process.stdout.write(JSON.stringify(miss.length?{ok:false,missing:miss}:' +
  '{ok:true,NATIVE_ERROR_PREFIX:m.NATIVE_ERROR_PREFIX,NATIVE_ERROR_SCHEMA:m.NATIVE_ERROR_SCHEMA}));';
const CONTRACT_CALL_SCRIPT =
  'import fs from "node:fs";import {pathToFileURL} from "node:url";' +
  'const m=await import(pathToFileURL(process.argv[1]).href);' +
  'const r=m[process.argv[2]](...JSON.parse(fs.readFileSync(0,"utf8")));' +
  'process.stdout.write(JSON.stringify({result:r===undefined?null:r}));';
const SQLITE_PROBE_SCRIPT =
  'const D=require(process.argv[1]);const db=new D(":memory:");' +
  'const r=db.prepare("SELECT 1 AS ok").get();db.close();' +
  'if(!r||r.ok!==1){process.stderr.write("bad-sqlite-row");process.exit(1);}';

const contractCache = new Map();
const hostSlotTails = new Map();
const hostLastSettledAtMs = new Map();

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function optionalBool(value) {
  return typeof value === 'boolean' ? value : null;
}

function defaultSleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultContractPath() {
  return path.join(os.homedir(), DEFAULT_CONTRACT_REL_PATH);
}

function invokeContractMethod(targetPath, methodName, args) {
  const res = spawnSync(
    process.execPath,
    [CONTRACT_EXEC.ESM_FLAG, CONTRACT_EXEC.EVAL_FLAG, CONTRACT_CALL_SCRIPT, targetPath, methodName],
    {
      input: JSON.stringify(args),
      encoding: DEPS_TEXT.UTF8,
      timeout: CONTRACT_SUBPROCESS_TIMEOUT_MS,
    },
  );
  if (res.error || res.status !== 0) return null;
  try {
    return JSON.parse(String(res.stdout || '')).result;
  } catch {
    return null;
  }
}

async function loadNativeWorkContract({modulePath = null} = {}) {
  const targetPath = modulePath ? path.resolve(modulePath) : defaultContractPath();
  if (contractCache.has(targetPath)) return contractCache.get(targetPath);
  if (!fs.existsSync(targetPath)) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.PREPARATION_FAILED,
      `${MISSING_CONTRACT_PREFIX}${targetPath}`,
      {details: {modulePath: targetPath}},
    );
  }
  const probe = spawnSync(
    process.execPath,
    [CONTRACT_EXEC.ESM_FLAG, CONTRACT_EXEC.EVAL_FLAG, CONTRACT_PROBE_SCRIPT, targetPath],
    {encoding: DEPS_TEXT.UTF8, timeout: CONTRACT_SUBPROCESS_TIMEOUT_MS},
  );
  let info = null;
  try {
    if (!probe.error && probe.status === 0) info = JSON.parse(String(probe.stdout || ''));
  } catch {
    info = null;
  }
  if (!info || info.ok !== true) {
    const missing = Array.isArray(info?.missing) ? info.missing : [];
    const detail = missing.length > 0 ?
      `${INVALID_CONTRACT_PREFIX}${targetPath}: ${missing.join(LIST_SEP)}` :
      `${INVALID_CONTRACT_PREFIX}${targetPath}`;
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.PREPARATION_FAILED, detail, {details: {modulePath: targetPath, missing}},
    );
  }
  const prefix = info.NATIVE_ERROR_PREFIX;
  const contract = Object.freeze({
    modulePath: targetPath,
    NATIVE_ERROR_PREFIX: prefix,
    NATIVE_ERROR_SCHEMA: info.NATIVE_ERROR_SCHEMA,
    parseNativeErrorEnvelope: (stderrText) => {
      if (typeof stderrText !== 'string' || !stderrText.includes(prefix)) return null;
      return invokeContractMethod(targetPath, CONTRACT_EXEC.PARSE_ENV, [stderrText]);
    },
    verifyNativeBusyOutcome: (envelope, terminal) => {
      if (!envelope || typeof envelope !== 'object' || !terminal || typeof terminal !== 'object') {
        return false;
      }
      return invokeContractMethod(
        targetPath, CONTRACT_EXEC.VERIFY_BUSY, [envelope, terminal],
      ) === true;
    },
    isObservedHostEligible: (entry, endpoint, caps) => {
      if (!entry || typeof entry !== 'object') return false;
      return invokeContractMethod(
        targetPath, CONTRACT_EXEC.HOST_ELIGIBLE, [entry, endpoint, caps],
      ) === true;
    },
  });
  contractCache.set(targetPath, contract);
  return contract;
}

async function resolveNativeContract({contract = null, failClosed = false} = {}) {
  if (contract) return contract;
  if (failClosed) return loadNativeWorkContract();
  try {
    return await loadNativeWorkContract();
  } catch {
    return null;
  }
}

function extractRequestIdFromError(error) {
  if (nonEmptyText(error?.requestId)) return error.requestId;
  const match = UUID_PATTERN.exec(String(error?.message || ''));
  return match ? match[0] : null;
}

function extractNativeErrorEnvelope(error, contract) {
  if (!error || typeof contract?.parseNativeErrorEnvelope !== 'function') return null;
  if (Array.isArray(error.errorJsonLines) && error.errorJsonLines.length > 0) {
    const parsed = contract.parseNativeErrorEnvelope(error.errorJsonLines.join(NEWLINE));
    if (parsed) return parsed;
  }
  if (typeof error.stderr === 'string' && error.stderr.length > 0) {
    return contract.parseNativeErrorEnvelope(error.stderr);
  }
  return null;
}

function normalizeNativeStatusRecord(raw, requestId) {
  const record = raw && typeof raw === 'object' ? raw : {};
  return {
    job_id: record.job_id ?? requestId,
    requestId: record.requestId ?? record.job_id ?? requestId,
    host: record.host ?? null,
    generation: record.generation ?? null,
    intentDigest: record.intentDigest ?? null,
    state: record.state ?? null,
    reason: record.reason ?? null,
    retryable: optionalBool(record.retryable),
    cancelRequested: typeof record.cancelRequested === 'boolean' ?
      record.cancelRequested : undefined,
    execution_scope_closed: optionalBool(record.execution_scope_closed),
    workload_started: optionalBool(record.workload_started),
    source_execution_started: optionalBool(record.source_execution_started),
    lease_acquired: optionalBool(record.lease_acquired),
    lease_released: optionalBool(record.lease_released),
    host_lock_free_guaranteed: optionalBool(record.host_lock_free_guaranteed),
    exit_code: Number.isInteger(record.exit_code) ? record.exit_code : null,
    outcome_known: optionalBool(record.outcome_known),
  };
}

function checkObservedContractEligibility(entry, contract) {
  const caps = Array.isArray(entry.capabilities) ? entry.capabilities : [];
  if (typeof contract?.isObservedHostEligible === 'function') {
    return contract.isObservedHostEligible({
      state: entry.state,
      target: entry.target ?? null,
      worker_state: entry.workerState,
      generation_match: entry.generationMatch,
      worker_generation: entry.workerGeneration ?? undefined,
      generation: entry.worker,
      eligible: entry.eligible,
      occupancy: entry.occupancy,
      execution_policy: entry.executionPolicy,
      thermal: entry.thermal,
    }, entry.endpoint, caps) === true;
  }
  const occState = entry.occupancy?.state;
  return entry.eligible === true && nonEmptyText(entry.worker) && nonEmptyText(entry.endpoint) &&
    (occState === OBSERVE_STATE.FREE || occState === OBSERVE_STATE.BUSY);
}

function classifyObservedReadiness(entry, mode, contractEligible) {
  if (!nonEmptyText(entry.endpoint)) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_UNRESOLVED,
      exclusionReason: EXCLUSION_REASON.MISSING_ENDPOINT,
    };
  } else if (entry.workerState !== OBSERVE_STATE.READY) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_UNRESOLVED,
      exclusionReason: pickString(entry.workerState, EXCLUSION_REASON.WORKER_NOT_READY),
    };
  } else if (entry.generationMatch !== true) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_UNRESOLVED,
      exclusionReason: EXCLUSION_REASON.GENERATION_MISMATCH,
    };
  } else if (mode === OBSERVE_MODE.SENSOR_REQUIRED &&
      entry.thermal?.outcome !== OBSERVE_STATE.READY) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_UNRESOLVED,
      exclusionReason: pickString(
        entry.thermalReason, entry.thermal?.outcome, EXCLUSION_REASON.THERMAL_NOT_READY,
      ),
    };
  } else if (!contractEligible || entry.eligible !== true) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_UNRESOLVED,
      exclusionReason: pickString(entry.occupancy?.reason, EXCLUSION_REASON.INELIGIBLE),
    };
  }
  return {scope: OBSERVE_SCOPE.MEASURED, exclusionReason: NO_EXCLUSION_REASON};
}

function classifyObservedHostScope(entry, {allowUnmeasurable, contractEligible}) {
  const mode = entry.executionPolicy?.mode;
  if (EXCLUDED_HOSTS_SET.has(entry.host)) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_CONTROLLER,
      exclusionReason: EXCLUSION_REASON.CONTROLLER,
    };
  } else if (entry.state !== OBSERVE_STATE.READY || entry.target != null) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_QUARANTINED,
      exclusionReason: pickString(entry.state, EXCLUSION_REASON.HOST_NOT_READY),
    };
  } else if (UNSUPPORTED_OBSERVE_REASONS.has(entry.occupancy?.reason) ||
      UNSUPPORTED_OBSERVE_REASONS.has(entry.thermalReason) ||
      entry.workerState === OBSERVE_STATE.UNSUPPORTED) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_UNSUPPORTED,
      exclusionReason: pickString(
        entry.occupancy?.reason, entry.thermalReason, EXCLUSION_REASON.OBSERVE_UNSUPPORTED,
      ),
    };
  } else if (mode !== OBSERVE_MODE.SENSOR_REQUIRED && !allowUnmeasurable) {
    return {
      scope: OBSERVE_SCOPE.EXCLUDED_UNMEASURABLE,
      exclusionReason: pickString(mode, EXCLUSION_REASON.UNMEASURABLE),
    };
  }
  return classifyObservedReadiness(entry, mode, contractEligible);
}

function observedThermalCpuCelsius(thermal) {
  const milli = thermal?.observations?.cpu?.millidegrees;
  if (Number.isFinite(milli)) return milli / MILLIDEGREES_PER_C;
  return Number.isFinite(thermal?.cpuCelsius) ? thermal.cpuCelsius : null;
}

function isSafeThermalRefreshCandidate(entry) {
  if (EXCLUDED_HOSTS_SET.has(entry.host) || !nonEmptyText(entry.endpoint)) return false;
  const ctrlOk = entry.state === OBSERVE_STATE.READY || entry.state === NATIVE_STATE.COOLING;
  const workerOk = entry.workerState === OBSERVE_STATE.READY ||
    entry.workerState === NATIVE_STATE.COOLING;
  if (!ctrlOk || !workerOk || entry.target != null) return false;
  if (entry.state !== NATIVE_STATE.COOLING && entry.workerState !== NATIVE_STATE.COOLING) {
    return false;
  }
  if (entry.generationMatch !== true) return false;
  if (entry.executionPolicy?.mode !== OBSERVE_MODE.SENSOR_REQUIRED) return false;
  if (entry.thermal?.outcome !== OBSERVE_STATE.READY) return false;
  const cpuC = observedThermalCpuCelsius(entry.thermal);
  if (cpuC !== null && cpuC > THERMAL_REFRESH_MAX_CPU_C) return false;
  return entry.occupancy?.state !== OBSERVE_STATE.BUSY;
}

function normalizeObservedHost(entry, generation, options) {
  const normalized = {
    host: entry.host,
    worker: nonEmptyText(entry.worker) ? entry.worker : null,
    workerGeneration: nonEmptyText(entry.workerGeneration) ? entry.workerGeneration : null,
    generation: nonEmptyText(entry.generation) ? entry.generation : generation,
    endpoint: nonEmptyText(entry.endpoint) ? entry.endpoint : null,
    state: nonEmptyText(entry.state) ? entry.state : null,
    target: entry.target ?? null,
    workerState: nonEmptyText(entry.workerState) ? entry.workerState : null,
    generationMatch: optionalBool(entry.generationMatch),
    eligible: entry.eligible === true,
    capabilities: Array.isArray(entry.capabilities) ? [...entry.capabilities] : [],
    executionPolicy: entry.executionPolicy && typeof entry.executionPolicy === 'object' ?
      entry.executionPolicy : null,
    thermal: entry.thermal && typeof entry.thermal === 'object' ? entry.thermal : null,
    thermalReason: nonEmptyText(entry.thermalReason) ? entry.thermalReason : null,
    storedThermalReason: pickString(
      entry.storedThermalReason, entry.stored_thermal_reason,
      entry.thermal?.storedReason, entry.thermal?.stored_reason,
    ),
    occupancy: entry.occupancy && typeof entry.occupancy === 'object' ? entry.occupancy : null,
  };
  const explicitRefresh = optionalBool(
    entry.thermalRefreshNeeded ?? entry.thermal_refresh_needed,
  );
  const thermalRefreshNeeded = explicitRefresh === false ?
    false : isSafeThermalRefreshCandidate(normalized);
  const contractEligible = checkObservedContractEligibility(normalized, options.contract);
  const verdict = classifyObservedHostScope(normalized, {
    allowUnmeasurable: options.allowUnmeasurable, contractEligible,
  });
  return {
    ...normalized,
    thermalRefreshNeeded,
    eligible: normalized.eligible && contractEligible,
    scope: verdict.scope,
    exclusionReason: verdict.exclusionReason,
  };
}

async function observeNativeFleetContract({
  call, env = process.env, contract = null, failClosed = false,
}) {
  const resolvedContract = await resolveNativeContract({contract, failClosed});
  const reply = await call({op: OP_OCCUPANCY});
  if (!reply || typeof reply !== 'object' || !nonEmptyText(reply.generation) ||
      !Array.isArray(reply.hosts)) {
    throw new Error(BAD_OCCUPANCY);
  }
  const allowUnmeasurable = !isFleetOnlyMode(env) && allowUnmeasurableWorkers(env);
  const hosts = reply.hosts.map((entry) => normalizeObservedHost(entry, reply.generation, {
    allowUnmeasurable, contract: resolvedContract,
  }));
  return {generation: reply.generation, advisory: true, hosts};
}

function pickString(...values) {
  for (const value of values) {
    if (nonEmptyText(value)) return value;
  }
  return null;
}

function pickBoolean(...values) {
  for (const value of values) {
    if (typeof value === 'boolean') return value;
  }
  return null;
}

function isCancelledFailure({envelope, error, signal}) {
  return Boolean(
    signal?.aborted || envelope?.clientAborted === true ||
    envelope?.code === NATIVE_CODE.CANCELLED ||
    error?.clientAborted === true || error?.code === NATIVE_CODE.CANCELLED,
  );
}

function isDeadlineFailure({envelope, error, deadlineMs, nowMs}) {
  const pastDeadline = Number.isFinite(deadlineMs) && deadlineMs > 0 && nowMs >= deadlineMs;
  return Boolean(
    envelope?.deadlineExceeded === true || envelope?.code === NATIVE_CODE.DEADLINE ||
    error?.deadlineExceeded === true || error?.code === NATIVE_CODE.DEADLINE || pastDeadline,
  );
}

function isProvenBusyFailure({envelope, terminal, contract}) {
  if (!envelope || !terminal) return false;
  if (typeof contract?.verifyNativeBusyOutcome !== 'function') return false;
  return contract.verifyNativeBusyOutcome(envelope, terminal) === true;
}

function isCoolingFailure({envelope, terminal, error}) {
  return (
    envelope?.code === NATIVE_CODE.HOST_COOLING ||
    envelope?.state === NATIVE_STATE.COOLING ||
    terminal?.state === NATIVE_STATE.COOLING ||
    error?.code === NATIVE_CODE.HOST_COOLING ||
    error?.state === NATIVE_STATE.COOLING
  );
}

function buildClassification({
  kind, retryable, busyVerified, fallbackCode, envelope, terminal, error,
}) {
  return {
    kind, retryable, busyVerified,
    reason: pickString(terminal?.reason, envelope?.reason, error?.reason, error?.message),
    code: pickString(envelope?.code, error?.code, fallbackCode),
    requestId: pickString(
      terminal?.job_id, terminal?.requestId, envelope?.requestId, error?.requestId,
    ),
    executionScopeClosed: terminal?.execution_scope_closed === true,
    workloadStarted: pickBoolean(terminal?.workload_started, envelope?.workload_started),
    sourceExecutionStarted: pickBoolean(
      terminal?.source_execution_started, envelope?.source_execution_started,
    ),
    leaseAcquired: pickBoolean(terminal?.lease_acquired, envelope?.lease_acquired),
    leaseReleased: pickBoolean(terminal?.lease_released, envelope?.lease_released),
    terminalRetained: pickBoolean(envelope?.terminalRetained, error?.terminalRetained),
    terminal: terminal ?? null,
  };
}

function classifyNativeFailure({
  envelope = null, terminal = null, error = null, signal = null,
  deadlineMs = null, nowMs = Date.now(), contract = null,
} = {}) {
  const base = {envelope, terminal, error};
  if (isCancelledFailure({envelope, error, signal})) {
    return buildClassification({
      ...base, kind: NATIVE_FAILURE_CLASS.CANCELLED, retryable: false,
      busyVerified: false, fallbackCode: NATIVE_CODE.CANCELLED,
    });
  } else if (isDeadlineFailure({envelope, error, deadlineMs, nowMs})) {
    return buildClassification({
      ...base, kind: NATIVE_FAILURE_CLASS.DEADLINE, retryable: false,
      busyVerified: false, fallbackCode: NATIVE_CODE.DEADLINE,
    });
  } else if (isProvenBusyFailure({envelope, terminal, contract})) {
    return buildClassification({
      ...base, kind: NATIVE_FAILURE_CLASS.PROVEN_BUSY, retryable: true,
      busyVerified: true, fallbackCode: NATIVE_CODE.HOST_BUSY,
    });
  } else if (isCoolingFailure({envelope, terminal, error})) {
    return buildClassification({
      ...base, kind: NATIVE_FAILURE_CLASS.COOLING, retryable: false,
      busyVerified: false, fallbackCode: NATIVE_CODE.HOST_COOLING,
    });
  }
  return buildClassification({
    ...base, kind: NATIVE_FAILURE_CLASS.UNCERTAIN, retryable: false,
    busyVerified: false, fallbackCode: NATIVE_CODE.UNCERTAIN,
  });
}

async function reconcileAndClassifyNativeFailure({
  error, liveRequestId = null, call, failClosed = false,
  signal = null, deadlineMs = null, contract = null,
}) {
  const resolvedContract = await resolveNativeContract({contract, failClosed});
  const envelope = extractNativeErrorEnvelope(error, resolvedContract);
  const reqId = liveRequestId || envelope?.requestId || extractRequestIdFromError(error);
  let reconciliation = null;
  if (reqId) {
    try {
      const raw = await call({op: OP_STATUS, id: reqId});
      const terminal = normalizeNativeStatusRecord(raw, reqId);
      reconciliation = {
        reconciled: true, requestId: reqId, host: terminal.host,
        generation: terminal.generation, state: terminal.state, reason: terminal.reason,
        executionScopeClosed: terminal.execution_scope_closed === true,
        terminal, raw: terminal,
      };
    } catch (statusError) {
      reconciliation = {
        reconciled: false, requestId: reqId, executionScopeClosed: false,
        state: NATIVE_FAILURE_CLASS.UNCERTAIN,
        reason: statusError?.message || null, terminal: null,
      };
    }
  }
  const classified = classifyNativeFailure({
    envelope, terminal: reconciliation?.terminal ?? null, error, signal,
    deadlineMs, contract: resolvedContract,
  });
  return {requestId: reqId, envelope, reconciliation, classified};
}

async function withPhysicalHostSlot(host, optionsOrFn = {}, maybeFn = null) {
  const isDirectFn = typeof optionsOrFn === 'function';
  const fn = isDirectFn ? optionsOrFn : maybeFn;
  const opts = isDirectFn ? {} : (optionsOrFn || {});
  if (typeof fn !== 'function') throw new TypeError(SLOT_FN_REQUIRED_ERROR);
  const cadenceMs = Number.isFinite(opts.cadenceMs) && opts.cadenceMs > 0 ? opts.cadenceMs : 0;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : defaultSleepMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const hostKey = String(host || DEFAULT_SLOT_HOST);
  const previous = hostSlotTails.get(hostKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current, () => current);
  hostSlotTails.set(hostKey, tail);
  await previous.catch(() => {});
  try {
    if (cadenceMs > 0 && hostLastSettledAtMs.has(hostKey)) {
      const remaining = cadenceMs - (nowFn() - hostLastSettledAtMs.get(hostKey));
      if (remaining > 0) await sleepFn(remaining);
    }
    return await fn();
  } finally {
    hostLastSettledAtMs.set(hostKey, nowFn());
    release();
    if (hostSlotTails.get(hostKey) === tail) hostSlotTails.delete(hostKey);
  }
}

function resetHostSlotsForTest() {
  hostSlotTails.clear();
  hostLastSettledAtMs.clear();
}

// Canonical lockfile dependency graph digest — identical to probe.js lockfileGraphDigest.
function lockfileGraphDigest(text, digestOf) {
  const JSON_ENTRY_SEPARATOR = ',';
  const UNSAFE_JSON_NUMBER_ERROR = 'a number JSON.parse may round';
  const isRecord = (value) => value !== null && typeof value === 'object' &&
    !Array.isArray(value);
  const canonical = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(JSON_ENTRY_SEPARATOR)}]`;
    if (isRecord(value)) {
      return `{${Object.keys(value).sort().map((key) =>
        `${JSON.stringify(key)}:${canonical(value[key])}`).join(JSON_ENTRY_SEPARATOR)}}`;
    }
    if (typeof value === 'number' && !(Number.isSafeInteger(value) && !Object.is(value, -0))) {
      throw new RangeError(UNSAFE_JSON_NUMBER_ERROR);
    }
    return JSON.stringify(value);
  };
  try {
    const lock = JSON.parse(text);
    if (!isRecord(lock) || !isRecord(lock.packages) || !Object.hasOwn(lock.packages, '') ||
      !Object.values(lock.packages).every(isRecord)) {
      return null;
    }
    delete lock.version;
    delete lock.packages[''].version;
    return digestOf(canonical(lock));
  } catch {
    return null;
  }
}

function lockEntryMismatch(key, expected, installed) {
  if (!installed) {
    return expected.optional ? null : `${VERIFY_REASON.MISSING_PREFIX}${key}`;
  }
  if (installed.version !== expected.version) {
    return `${VERIFY_REASON.VERSION_PREFIX}${key}`;
  }
  if (expected.link === true) return null;
  if (!expected.integrity || !installed.integrity) {
    return `${VERIFY_REASON.INTEGRITY_MISSING_PREFIX}${key}`;
  }
  if (installed.integrity !== expected.integrity) {
    return `${VERIFY_REASON.INTEGRITY_MISMATCH_PREFIX}${key}`;
  }
  return null;
}

function checkLockEntries(want, have) {
  const mismatches = [];
  let checked = 0;
  for (const key of Object.keys(want)) {
    if (!key) continue;
    const mismatch = lockEntryMismatch(key, want[key], have[key]);
    if (mismatch) mismatches.push(mismatch);
    else if (have[key]) checked += 1;
  }
  for (const key of Object.keys(have)) {
    if (key && !Object.hasOwn(want, key)) {
      mismatches.push(`${VERIFY_REASON.EXTRA_PREFIX}${key}`);
    }
  }
  return {checked, mismatches};
}

function checkCriticalDiskPackages(want, depsDir) {
  const mismatches = [];
  for (const pkg of CRITICAL_DISK_PACKAGES) {
    const expected = want[`${DEPS_TEXT.NODE_MODULES_PREFIX}${pkg}`];
    if (!expected || expected.optional) continue;
    try {
      const manifestPath = path.join(depsDir, pkg, DEPS_TEXT.PKG_JSON);
      const parsed = JSON.parse(fs.readFileSync(manifestPath, DEPS_TEXT.UTF8));
      if (parsed?.version !== expected.version) {
        mismatches.push(`${VERIFY_REASON.DISK_MANIFEST_PREFIX}${pkg}`);
      }
    } catch {
      mismatches.push(`${VERIFY_REASON.DISK_MANIFEST_PREFIX}${pkg}`);
    }
  }
  return mismatches;
}

function probeNativeSqliteAddon(depsDir, loadAddon) {
  const target = path.join(depsDir, DEPS_TEXT.SQLITE_PKG);
  if (typeof loadAddon === 'function') {
    try {
      const Database = loadAddon(target);
      const db = new Database(DEPS_TEXT.SQLITE_MEMORY);
      const row = db.prepare(DEPS_TEXT.SQLITE_PROBE).get();
      db.close();
      return row && row.ok === 1 ?
        {ok: true, detail: null} : {ok: false, detail: DEPS_TEXT.SQLITE_BAD_ROW};
    } catch (error) {
      return {ok: false, detail: error?.message || String(error)};
    }
  }
  const res = spawnSync(
    process.execPath, [CONTRACT_EXEC.EVAL_FLAG, SQLITE_PROBE_SCRIPT, target],
    {encoding: DEPS_TEXT.UTF8, timeout: CONTRACT_SUBPROCESS_TIMEOUT_MS},
  );
  if (!res.error && res.status === 0) return {ok: true, detail: null};
  return {
    ok: false,
    detail: res.error?.message || String(res.stderr || '').trim() || `exit ${res.status}`,
  };
}

function checkDepsRuntimeCompatibility({nodeVersion, nodeRange, expectedAbi, currentAbi}) {
  const parsedRange = nodeRange ? parseNodeEngineRange(nodeRange) : null;
  if (expectedAbi && String(currentAbi) !== String(expectedAbi)) {
    return {
      ok: false, reason: VERIFY_REASON.NODE_ABI,
      expectedAbi: String(expectedAbi), actualAbi: String(currentAbi),
    };
  } else if (parsedRange?.valid && !nodeSatisfiesEngineRange(nodeVersion, parsedRange.range)) {
    return {ok: false, reason: VERIFY_REASON.NODE_RANGE, nodeVersion, nodeRange};
  }
  return null;
}

function readLockPackagesPair(wantLockPath, installedLockPath) {
  if (!fs.existsSync(installedLockPath)) {
    return {ok: false, reason: VERIFY_REASON.MISSING_LOCK};
  }
  try {
    const want = JSON.parse(fs.readFileSync(wantLockPath, DEPS_TEXT.UTF8)).packages || {};
    const have = JSON.parse(
      fs.readFileSync(installedLockPath, DEPS_TEXT.UTF8),
    ).packages || {};
    return {ok: true, want, have};
  } catch (error) {
    return {ok: false, reason: VERIFY_REASON.INVALID_LOCK, detail: error.message};
  }
}

function checkInstalledLockAndAddon(want, have, depsDir, checkNativeAddon, loadAddon) {
  const pkgCheck = checkLockEntries(want, have);
  const allMismatches = [
    ...pkgCheck.mismatches, ...checkCriticalDiskPackages(want, depsDir),
  ];
  const addon = allMismatches.length === 0 && checkNativeAddon ?
    probeNativeSqliteAddon(depsDir, loadAddon) : {ok: true};
  if (allMismatches.length > 0) {
    return {
      ok: false, reason: VERIFY_REASON.PACKAGES_DIFFER,
      count: allMismatches.length, sample: allMismatches.slice(0, MISMATCH_SAMPLE_LIMIT),
    };
  } else if (!addon.ok) {
    return {ok: false, reason: VERIFY_REASON.ADDON_INCOMPATIBLE, detail: addon.detail};
  }
  return {ok: true, checked: pkgCheck.checked};
}

function verifyInstalledDeps({
  wantLockPath, depsDir, nodeVersion = process.version, nodeRange = null,
  expectedAbi = null, currentAbi = process.versions.modules,
  checkNativeAddon = true, loadAddon = null,
}) {
  const runtimeFailure = checkDepsRuntimeCompatibility({
    nodeVersion, nodeRange, expectedAbi, currentAbi,
  });
  if (runtimeFailure) return runtimeFailure;
  const installedLockPath = path.join(depsDir, DEPS_TEXT.INSTALLED_LOCK_NAME);
  const locks = readLockPackagesPair(wantLockPath, installedLockPath);
  if (!locks.ok) return locks;
  const result = checkInstalledLockAndAddon(
    locks.want, locks.have, depsDir, checkNativeAddon, loadAddon,
  );
  if (!result.ok) return result;
  return {ok: true, checked: result.checked, abi: String(currentAbi), node: nodeVersion};
}

export {
  CRITICAL_DISK_PACKAGES,
  MAX_BUSY_QUEUE_WAIT_MS,
  MAX_BUSY_RETRIES_PER_TASK,
  NATIVE_FAILURE_CLASS,
  OBSERVE_SCOPE,
  classifyNativeFailure,
  extractNativeErrorEnvelope,
  loadNativeWorkContract,
  lockfileGraphDigest,
  normalizeNativeStatusRecord,
  observeNativeFleetContract,
  reconcileAndClassifyNativeFailure,
  resetHostSlotsForTest,
  verifyInstalledDeps,
  withPhysicalHostSlot,
};

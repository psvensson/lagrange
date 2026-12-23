// Centralized PROVEN_BUSY non-start verification, fresh FREE peer re-observation,
// bounded BUSY rerouting, pre-dispatch publication plan validation, and durable
// accounting retention outside /tmp and test-output/.

import {Buffer} from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';

import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {
  MAX_BUSY_QUEUE_WAIT_MS,
  MAX_BUSY_RETRIES_PER_TASK,
  NATIVE_FAILURE_CLASS,
} from './fleet-native-contract.js';
import {
  FLEET_REFUSAL_CODE,
  FleetOnlyRefusalError,
} from './fleet-policy.js';
import {
  OBSERVE_SCOPE,
  observeNativeFleet,
} from './harnessd.js';
import {selectPreferredWorker} from './placement-batches.js';

const CFG = Object.freeze({
  BUSY_STATE: 'BUSY',
  READY_STATE: 'READY',
  OCC_FREE: 'FREE',
  UTF8: 'utf8',
  NL: '\n',
  COMMA_SEP: ', ',
  SEMI_SEP: '; ',
  FILE_MODE: 0o600,
  RECEIPTS_DIR: 'publish-receipts',
  LEDGER_EXT: '.fleet-accounting.ndjson',
  EXP_EXT: '.fleet-expectations.json',
  TMP_SFX: '.tmp',
  RETAINED_SCHEMA: 'lagrange-fleet-retained-accounting/v1',
  JSON_INDENT: 2,
  MILLIDEGREES_PER_C: 1000,
  WAVE_POST_TASK_REST_CPU_C: 60,
});

const ROUTING_KEY = Object.freeze({
  DUPLICATION: 'duplication',
  MOVIELENS: 'movielens-3node',
  MANIFEST_PFX: 'manifest:',
});

const MSG = Object.freeze({
  PLAN_REFUSED: 'refused',
  OFFICIAL_PLAN_REFUSED: 'official plan refused: ',
  CAP_REFUSED: 'capability-refused',
  FLEET_CAP_REFUSED: 'fleet plan has deterministic capability refusal(s): ',
  ROUTING_MISSING: 'fleet plan missing eligible host routing for owed command(s): ',
  NO_ROUTED_HOST: 'no eligible worker in fleetPlan.commandRouting',
  COMMON_DIR_FAILED: 'cannot resolve git common dir for durable accounting retention',
});

const GIT_COMMON_DIR_ARGS = Object.freeze(['rev-parse', '--git-common-dir']);
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const ATOMIC_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT |
  fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;

const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const workerHostOf = (worker) => worker?.host || worker?.name || worker?.worker?.host || null;
const workerTargetOf = (worker) => worker?.target || worker?.worker?.target || null;

function hasLiveRetryWindow({signal, deadlineMs, nowMs}) {
  if (signal?.aborted) return false;
  if (deadlineMs === null || deadlineMs === undefined) return true;
  return Number.isFinite(deadlineMs) && Number.isFinite(nowMs) && nowMs < deadlineMs;
}

function hasBusyCoreFlags(outcome) {
  if (!isObj(outcome) || outcome.ok === true) return false;
  if (outcome.failureClass !== NATIVE_FAILURE_CLASS.PROVEN_BUSY) return false;
  return outcome.busyVerified === true && outcome.retryable === true &&
    outcome.executionScopeClosed === true && outcome.confirmedClosed !== false;
}

function hasBusyScopeFlags(outcome) {
  if (outcome.terminalRetained === false) return false;
  if (outcome.envelope && outcome.envelope.terminalRetained !== true) return false;
  if (outcome.reconciliation?.reconciled === false ||
      outcome.reconciliation?.executionScopeClosed === false) {
    return false;
  }
  return outcome.workloadStarted !== true && outcome.leaseAcquired !== true &&
    outcome.leaseReleased !== false;
}

function hasProvenBusyTerminalFlags(terminal) {
  if (!isObj(terminal)) return false;
  if (terminal.state !== CFG.BUSY_STATE || terminal.retryable !== true) return false;
  if (terminal.execution_scope_closed !== true || terminal.cancelRequested === true) return false;
  if (terminal.exit_code !== null && terminal.exit_code !== undefined) return false;
  return terminal.workload_started === false &&
    terminal.source_execution_started === false &&
    terminal.lease_acquired === false &&
    terminal.lease_released === true;
}

function matchesBusyRequestId(outcome, terminal) {
  const reqId = outcome.requestId;
  if (!isText(reqId) || !UUID_RE.test(reqId) || terminal.job_id !== reqId) return false;
  if (terminal.requestId !== undefined && terminal.requestId !== reqId) return false;
  return outcome.envelope?.requestId === undefined || outcome.envelope.requestId === reqId;
}

function matchesBusyHost(outcome, terminal, worker) {
  const expectedHost = workerHostOf(worker);
  if (!isText(expectedHost) || outcome.host !== expectedHost || terminal.host !== expectedHost) {
    return false;
  }
  return outcome.envelope?.host === undefined || outcome.envelope.host === expectedHost;
}

function matchesBusyGeneration(outcome, terminal, worker) {
  const target = workerTargetOf(worker);
  const expectedWorkerGen = target?.worker || (isText(worker?.worker) ? worker.worker : null);
  if (!isText(expectedWorkerGen) || terminal.generation !== expectedWorkerGen) return false;
  if (outcome.envelope?.worker !== undefined && outcome.envelope.worker !== expectedWorkerGen) {
    return false;
  }
  return !target?.generation || !outcome.envelope?.generation ||
    outcome.envelope.generation === target.generation;
}

function isVerifiedProvenBusyNonStart(
  outcome,
  {worker = null, signal = null, deadlineMs = null, nowMs = Date.now()} = {},
) {
  if (!hasLiveRetryWindow({signal, deadlineMs, nowMs})) return false;
  if (!hasBusyCoreFlags(outcome) || !hasBusyScopeFlags(outcome)) return false;
  if (!hasProvenBusyTerminalFlags(outcome.terminal)) return false;
  return matchesBusyRequestId(outcome, outcome.terminal) &&
    matchesBusyHost(outcome, outcome.terminal, worker) &&
    matchesBusyGeneration(outcome, outcome.terminal, worker);
}

function isObservedFreeMeasuredPeer(candidate, observed) {
  if (!isObj(observed)) return false;
  if (observed.scope !== OBSERVE_SCOPE.MEASURED || observed.eligible !== true) return false;
  if (observed.occupancy?.state !== CFG.OCC_FREE) return false;
  if (!isText(observed.worker) || !isText(observed.generation)) return false;
  const target = workerTargetOf(candidate);
  if (target?.worker && observed.worker !== target.worker) return false;
  if (target?.generation && observed.generation !== target.generation) return false;
  return true;
}

async function reobserveFreeEligiblePeer({
  candidates = [],
  tried = new Set(),
  observe = observeNativeFleet,
  selectWorker = selectPreferredWorker,
  preferHighHeadroom = false,
  scarceHosts = undefined,
  call = undefined,
  env = process.env,
  contract = null,
} = {}) {
  const untried = candidates.filter((worker) => {
    const host = workerHostOf(worker);
    return isText(host) && !tried.has(host);
  });
  if (untried.length === 0) return null;
  let live;
  try {
    live = await observe({call, env, contract});
  } catch {
    return null;
  }
  const liveByHost = new Map((live?.hosts || []).map((entry) => [entry.host, entry]));
  const freeMeasured = untried
    .filter((worker) => isObservedFreeMeasuredPeer(worker, liveByHost.get(workerHostOf(worker))))
    .map((worker) => {
      const obs = liveByHost.get(workerHostOf(worker));
      return obs?.thermal ? {...worker, thermal: obs.thermal} : worker;
    });
  if (freeMeasured.length === 0) return null;
  return selectWorker(freeMeasured, {preferHighHeadroom, scarceHosts});
}

async function runFleetJobWithBusyReroute({
  initialWorker,
  candidates = [],
  runJob,
  buildJobOptions,
  maxRetries = MAX_BUSY_RETRIES_PER_TASK,
  maxWaitMs = MAX_BUSY_QUEUE_WAIT_MS,
  preferHighHeadroom = false,
  scarceHosts = undefined,
  selectWorker = selectPreferredWorker,
  observe = observeNativeFleet,
  call = undefined,
  env = process.env,
  contract = null,
  signal = null,
  deadlineMs = null,
  now = Date.now,
  startAttemptNumber = 1,
  initialTried = null,
  onAttempt = null,
}) {
  const startedAtMs = now();
  const tried = new Set(initialTried || []);
  const checkDeadlineMs = Number.isFinite(deadlineMs) ? deadlineMs : startedAtMs + maxWaitMs;
  const attemptOn = async (worker, attemptNumber, busyRetries) => {
    const host = workerHostOf(worker);
    if (isText(host)) tried.add(host);
    const jobOptions = buildJobOptions(worker, attemptNumber);
    const outcome = await runJob({...jobOptions, attemptNumber});
    if (typeof onAttempt === 'function') onAttempt({worker, attemptNumber, outcome});
    const nowMs = now();
    const provenBusy = isVerifiedProvenBusyNonStart(outcome, {
      worker, signal, deadlineMs: checkDeadlineMs, nowMs,
    });
    const underCap = busyRetries < maxRetries && (nowMs - startedAtMs) < maxWaitMs;
    if (!provenBusy || !underCap) {
      return {
        ...outcome, finalWorker: worker, attemptNumber, busyRetries, exhaustedBusy: provenBusy,
      };
    }
    const nextWorker = await reobserveFreeEligiblePeer({
      candidates, tried, observe, selectWorker, preferHighHeadroom, scarceHosts,
      call, env, contract,
    });
    if (!nextWorker) {
      return {...outcome, finalWorker: worker, attemptNumber, busyRetries, exhaustedBusy: true};
    }
    return attemptOn(nextWorker, attemptNumber + 1, busyRetries + 1);
  };
  return attemptOn(initialWorker, startAttemptNumber, 0);
}

function collectMissingOwedCommandRouting(plan) {
  const routing = plan.fleetPlan?.commandRouting;
  if (!isObj(routing)) return [];
  const missing = [];
  if (plan.staticObligations?.duplicationRequired === true && !isText(routing.duplication)) {
    missing.push({id: ROUTING_KEY.DUPLICATION, reason: MSG.NO_ROUTED_HOST});
  }
  const liveChecks = Array.isArray(plan.liveChecks) ? plan.liveChecks : [];
  if (liveChecks.includes(ROUTING_KEY.MOVIELENS) && !isText(routing[ROUTING_KEY.MOVIELENS])) {
    missing.push({id: ROUTING_KEY.MOVIELENS, reason: MSG.NO_ROUTED_HOST});
  }
  const manifestIds = Array.isArray(plan.staticObligations?.manifestCommandIds) ?
    plan.staticObligations.manifestCommandIds : [];
  const manifestRouting = isObj(routing.manifestCommands) ? routing.manifestCommands : {};
  for (const cmdId of manifestIds) {
    if (!isText(manifestRouting[cmdId])) {
      missing.push({id: `${ROUTING_KEY.MANIFEST_PFX}${cmdId}`, reason: MSG.NO_ROUTED_HOST});
    }
  }
  return missing;
}

function assertPlanOk(plan) {
  if (isObj(plan) && plan.ok === true) return;
  const detail = Array.isArray(plan?.refusals) && plan.refusals.length > 0 ?
    plan.refusals.join(CFG.SEMI_SEP) : MSG.PLAN_REFUSED;
  const code = plan?.refusalCode === FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE ?
    FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE :
    FLEET_REFUSAL_CODE.ACCOUNTING_INVALID;
  throw new FleetOnlyRefusalError(code, `${MSG.OFFICIAL_PLAN_REFUSED}${detail}`);
}

function assertNoFleetCapabilityRefusals(fleetPlan) {
  const capRefusals = Array.isArray(fleetPlan.capabilityRefusals) ?
    fleetPlan.capabilityRefusals : [];
  if (capRefusals.length === 0) return;
  const outstanding = capRefusals.flatMap((entry) =>
    (Array.isArray(entry.files) ? entry.files : []).map((file) => ({
      file, reason: entry.reason || entry.capability || MSG.CAP_REFUSED,
    })));
  const detail = capRefusals
    .map((e) => `${e.capability || MSG.CAP_REFUSED}: ${(e.files || []).join(CFG.COMMA_SEP)}`)
    .join(CFG.SEMI_SEP);
  throw new FleetOnlyRefusalError(
    FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE,
    `${MSG.FLEET_CAP_REFUSED}${detail}`,
    {outstanding},
  );
}

function validateFleetPublicationPlanForDispatch(plan) {
  assertPlanOk(plan);
  if (!isObj(plan.fleetPlan)) return plan;
  assertNoFleetCapabilityRefusals(plan.fleetPlan);
  const missingRouting = collectMissingOwedCommandRouting(plan);
  if (missingRouting.length > 0) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.TOOL_MISSING,
      `${MSG.ROUTING_MISSING}${missingRouting.map((m) => m.id).join(CFG.COMMA_SEP)}`,
      {outstanding: missingRouting},
    );
  }
  return plan;
}

function resolveGitCommonDir(root) {
  const res = spawnGit([...GIT_COMMON_DIR_ARGS], {
    cwd: root, env: gitProcessEnvironment(), encoding: CFG.UTF8,
  });
  if (res.error || res.status !== 0 || !isText(res.stdout)) {
    throw new Error(MSG.COMMON_DIR_FAILED);
  }
  return path.resolve(root, res.stdout.trim());
}

function writeAtomicPrivateFile(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}${CFG.TMP_SFX}`;
  const fd = fs.openSync(tmpPath, ATOMIC_WRITE_FLAGS, CFG.FILE_MODE);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmpPath, CFG.FILE_MODE);
  fs.renameSync(tmpPath, targetPath);
}

function buildRetainedSummary({head, base, attemptId, planDigest, report, summary}) {
  if (isObj(summary)) return summary;
  if (!isObj(report)) return null;
  return {
    mode: report.mode ?? null, head, base: base ?? report.base ?? null,
    attemptId, planDigest, ok: true,
    invocationCount: report.accounting?.invocationCount ?? 0,
    reconciliationCount: report.accounting?.reconciliationCount ?? 0,
    workerCpuMs: report.workerCpuMs ?? 0,
    controllerCpuMs: report.controllerCpuMs ?? null,
    wallMs: report.wallMs ?? 0,
  };
}

function persistRetainedFleetAccounting({
  root, head, base = null, attemptId, planDigest, ledgerPath, expectationsPath,
  report = null, summary = null,
}) {
  const commonDir = resolveGitCommonDir(root);
  const receiptsDir = path.join(commonDir, CFG.RECEIPTS_DIR);
  fs.mkdirSync(receiptsDir, {recursive: true});
  const retainedLedgerPath = path.join(receiptsDir, `${head}${CFG.LEDGER_EXT}`);
  const retainedExpectationsPath = path.join(receiptsDir, `${head}${CFG.EXP_EXT}`);
  const resolvedSummary = buildRetainedSummary({
    head, base, attemptId, planDigest, report, summary,
  });
  const ledgerBytes = fs.readFileSync(ledgerPath);
  const expDoc = JSON.parse(fs.readFileSync(expectationsPath, CFG.UTF8));
  const retainedExp = {
    ...expDoc,
    retainedAccounting: {
      schema: CFG.RETAINED_SCHEMA,
      head, attemptId, planDigest,
      retainedAt: new Date().toISOString(),
      ledgerPath: retainedLedgerPath,
      expectationsPath: retainedExpectationsPath,
      summary: resolvedSummary,
    },
  };
  writeAtomicPrivateFile(retainedLedgerPath, ledgerBytes);
  writeAtomicPrivateFile(
    retainedExpectationsPath,
    Buffer.from(`${JSON.stringify(retainedExp, null, CFG.JSON_INDENT)}${CFG.NL}`, CFG.UTF8),
  );
  return {
    dir: receiptsDir,
    ledgerPath: retainedLedgerPath,
    expectationsPath: retainedExpectationsPath,
    summary: resolvedSummary,
  };
}

function observedCpuCelsius(thermal) {
  const milli = thermal?.observations?.cpu?.millidegrees;
  if (Number.isFinite(milli)) return milli / CFG.MILLIDEGREES_PER_C;
  return Number.isFinite(thermal?.cpuCelsius) ? thermal.cpuCelsius : null;
}

function peersCoverRemainingTasks(worker, activeWorkers, remainingTasks, workerMatches) {
  const peers = [...activeWorkers].filter((other) => other !== worker);
  if (peers.length === 0) return false;
  return remainingTasks.every((task) =>
    !workerMatches(worker, task) || peers.some((peer) => workerMatches(peer, task)));
}

async function shouldRestWaveWorkerAfterTask({
  worker,
  activeWorkers,
  remainingTasks,
  workerMatches,
  observe = observeNativeFleet,
  call = undefined,
  env = process.env,
  contract = null,
}) {
  if (!remainingTasks || remainingTasks.length === 0) return false;
  if (!peersCoverRemainingTasks(worker, activeWorkers, remainingTasks, workerMatches)) {
    return false;
  }
  const host = workerHostOf(worker);
  if (!isText(host)) return false;
  let live;
  try {
    live = await observe({call, env, contract, refreshThermal: false});
  } catch {
    return false;
  }
  const entry = (live?.hosts || []).find((item) => item?.host === host);
  if (!entry) return false;
  if (entry.thermal) worker.thermal = entry.thermal;
  const liveHot = entry.state !== CFG.READY_STATE ||
    entry.thermal?.outcome !== CFG.READY_STATE ||
    (observedCpuCelsius(entry.thermal) ?? -1) >= CFG.WAVE_POST_TASK_REST_CPU_C;
  if (!liveHot) return false;
  if (!peersCoverRemainingTasks(worker, activeWorkers, remainingTasks, workerMatches)) {
    return false;
  }
  if (activeWorkers instanceof Set) activeWorkers.delete(worker);
  return true;
}

export {
  isVerifiedProvenBusyNonStart,
  persistRetainedFleetAccounting,
  reobserveFreeEligiblePeer,
  runFleetJobWithBusyReroute,
  shouldRestWaveWorkerAfterTask,
  validateFleetPublicationPlanForDispatch,
};

/**
 * Fail-closed readiness polling for the comparative-benchmark deployers. A
 * component is ready only when its probe - which reads the product's own
 * documented contract - says so; a probe that throws is a not-ready attempt
 * whose error is the diagnostic. Exhaustion throws `readiness_exhausted`
 * carrying the LAST diagnostic, so measurement never starts on a component
 * nobody saw ready.
 */
import {
  DateConstructor,
  dateNow,
  dateToISOString,
  numberIsFinite,
  numberIsInteger,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE,
  READINESS_STATE,
  attachRemoteCommandAttribution,
  deploymentFailure,
  isDeploymentFailure,
} from './real-product-deployment-contract.js';
import {classifyRemoteCommandError, errorText} from './real-product-remote-shell.js';

function isIncompleteProbeOutcome(outcome) {
  if (!outcome || outcome.probeFailed === true) return true;
  const diagnostic = outcome.diagnostic;
  if (!diagnostic || typeof diagnostic !== 'object') return false;
  return Boolean(
    diagnostic.aborted === true ||
    diagnostic.deadlineExpired === true ||
    diagnostic.transportError === true ||
    diagnostic.observerInfrastructure === true ||
    Boolean(diagnostic.parseError) ||
    (diagnostic.status === null && Boolean(diagnostic.error)),
  );
}

function assertValidNextPollDelayMs(component, value) {
  if (value === undefined || value === null) return;
  if (!numberIsFinite(value) || value < 0) {
    throw new Error(
      `readiness probe of ${component} returned invalid nextPollDelayMs (${String(value)})`,
    );
  }
}

// One readiness attempt: the probe's verdict {ready, diagnostic}, or, when the
// probe throws, a not-ready attempt whose diagnostic preserves classification.
// An answer outside that contract is a harness defect and is raised.
async function probeOnce(component, probe, probeContext) {
  let outcome;
  try {
    outcome = await probe(probeContext);
  } catch (error) {
    if (error?.terminal === true) throw error;
    const classified = classifyRemoteCommandError(error);
    return {
      ready: false,
      probeFailed: true,
      diagnostic: {
        error: classified.message,
        exitCode: classified.exitCode,
        aborted: classified.aborted,
        deadlineExpired: classified.deadlineExpired,
        timedOut: classified.timedOut,
        ...(classified.httpTimedOut ? {httpTimedOut: true} : {}),
        transportError: classified.transportError,
        observerInfrastructure: classified.observerInfrastructure,
        ...(error?.parseError ? {
          parseError: error.parseError === true ? classified.message : String(error.parseError),
        } : {}),
      },
    };
  }
  if (!outcome || typeof outcome.ready !== 'boolean' || !('diagnostic' in outcome)) {
    throw new Error(`readiness probe of ${component} answered outside {ready, diagnostic}`);
  }
  assertValidNextPollDelayMs(component, outcome.nextPollDelayMs);
  return outcome;
}

function resolveClock(now, nowFn) {
  if (typeof nowFn === 'function') return nowFn;
  if (typeof now === 'function') return now;
  return dateNow;
}

function isAborted(signal) {
  return Boolean(signal?.aborted);
}

function deadlineRemainingMs({nowFn, deadlineAtMs}) {
  if (!numberIsFinite(deadlineAtMs)) return null;
  return deadlineAtMs - nowFn();
}

function sleepUntilOrAbort(sleep, sleepMs, signal) {
  if (!signal) return sleep(sleepMs);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    signal.addEventListener('abort', onAbort, {once: true});
    Promise.resolve(sleep(sleepMs, signal)).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function computeWallClockObserverReachability({
  everHadNegativeProduct,
  hasReadySinceNegativeProduct,
  startedAt,
  firstReadyAtMs,
  deadlineAtMs,
  stablePolls,
  intervalMs,
}) {
  if (!numberIsFinite(deadlineAtMs)) {
    return !everHadNegativeProduct || hasReadySinceNegativeProduct;
  }
  const requiredQuietMs = Math.max(0, stablePolls - 1) * Math.max(0, intervalMs);
  if (!everHadNegativeProduct) {
    return (deadlineAtMs - startedAt) > requiredQuietMs;
  }
  if (!hasReadySinceNegativeProduct || !numberIsFinite(firstReadyAtMs)) return false;
  return (deadlineAtMs - firstReadyAtMs) > requiredQuietMs;
}

function computeAttemptObserverReachability({
  everHadNegativeProduct,
  hasReadySinceNegativeProduct,
  firstReadyAttemptSinceNegativeProduct,
  maxAttempts,
  stablePolls,
}) {
  if (maxAttempts === null) return true;
  if (!everHadNegativeProduct) return maxAttempts >= stablePolls;
  return Boolean(
    hasReadySinceNegativeProduct &&
    firstReadyAttemptSinceNegativeProduct !== null &&
    (maxAttempts - firstReadyAttemptSinceNegativeProduct + 1) >= stablePolls,
  );
}

function computeObserverInfrastructureAttribution({
  aborted,
  maxAttempts,
  stablePolls,
  intervalMs,
  startedAt,
  deadlineAtMs,
  everHadNegativeProduct,
  hasReadySinceNegativeProduct,
  firstReadyAttemptSinceNegativeProduct,
  firstReadyAtMsSinceNegativeProduct,
  observerInfraSinceNegativeProduct,
}) {
  if (aborted || observerInfraSinceNegativeProduct <= 0) {
    return false;
  }
  const attemptReachable = computeAttemptObserverReachability({
    everHadNegativeProduct,
    hasReadySinceNegativeProduct,
    firstReadyAttemptSinceNegativeProduct,
    maxAttempts,
    stablePolls,
  });
  if (!attemptReachable) return false;
  return computeWallClockObserverReachability({
    everHadNegativeProduct,
    hasReadySinceNegativeProduct,
    startedAt,
    firstReadyAtMs: firstReadyAtMsSinceNegativeProduct,
    deadlineAtMs,
    stablePolls,
    intervalMs,
  });
}

function buildReadinessExhaustedFailure({
  component,
  attempt,
  completedAttempts,
  readyAttempts,
  deniedAttempts,
  productProbeFailureAttempts,
  observerInfraAttempts,
  maxAttempts,
  stablePolls,
  intervalMs,
  startedAt,
  elapsedMs,
  formationElapsedMs,
  formationDeadlineMs,
  formationRemainingMs,
  deadlineMs,
  deadlineAtMs,
  aborted,
  deadlineExpired,
  lastCompletedReady,
  lastDeniedObservation,
  lastCompletedObservation,
  lastProbeError,
  lastObserverInfraError,
  everHadNegativeProduct,
  hasReadySinceNegativeProduct,
  firstReadyAttemptSinceNegativeProduct,
  firstReadyAtMsSinceNegativeProduct,
  observerInfraSinceNegativeProduct,
}) {
  const preferProbeError = lastCompletedReady === true && lastProbeError !== null;
  const effectiveLast = preferProbeError ?
    lastProbeError :
    (lastCompletedObservation !== null ? lastCompletedObservation : lastProbeError);
  const observerInfrastructure = computeObserverInfrastructureAttribution({
    aborted,
    maxAttempts,
    stablePolls,
    intervalMs,
    startedAt,
    deadlineAtMs,
    everHadNegativeProduct,
    hasReadySinceNegativeProduct,
    firstReadyAttemptSinceNegativeProduct,
    firstReadyAtMsSinceNegativeProduct,
    observerInfraSinceNegativeProduct,
  });
  let reasonText = `after ${attempt} attempts`;
  if (aborted) {
    reasonText = `aborted after ${attempt} attempts`;
  } else if (deadlineExpired) {
    reasonText = `before ${deadlineMs}ms formation deadline after ${attempt} attempts`;
  }
  const diagnostic = {
    component,
    attempts: attempt,
    attempt,
    completedAttempts,
    readyAttempts,
    deniedAttempts,
    productProbeFailureAttempts,
    observerInfraAttempts,
    maxAttempts,
    stablePolls,
    elapsedMs,
    stageElapsedMs: elapsedMs,
    formationElapsedMs,
    formationDeadlineMs,
    formationRemainingMs,
    deadlineMs,
    deadlineAtMs,
    aborted: Boolean(aborted),
    deadlineExpired: Boolean(deadlineExpired),
    observerInfrastructure,
    lastCompletedReady,
    lastDeniedObservation,
    last: effectiveLast,
    lastObservation: effectiveLast,
    lastCompletedObservation,
    lastProbeError,
    lastObserverInfraError,
  };
  const failure = deploymentFailure(
    DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
    `${component} did not report ready ${reasonText}`,
    diagnostic,
  );
  failure.attempt = attempt;
  failure.attempts = attempt;
  failure.completedAttempts = completedAttempts;
  failure.readyAttempts = readyAttempts;
  failure.deniedAttempts = deniedAttempts;
  failure.productProbeFailureAttempts = productProbeFailureAttempts;
  failure.observerInfraAttempts = observerInfraAttempts;
  failure.elapsedMs = elapsedMs;
  failure.stageElapsedMs = elapsedMs;
  failure.formationElapsedMs = formationElapsedMs;
  failure.formationDeadlineMs = formationDeadlineMs;
  failure.formationRemainingMs = formationRemainingMs;
  failure.deadlineMs = deadlineMs;
  failure.aborted = Boolean(aborted);
  failure.deadlineExpired = Boolean(deadlineExpired);
  failure.observerInfrastructure = observerInfrastructure;
  failure.lastCompletedReady = lastCompletedReady;
  failure.lastDeniedObservation = lastDeniedObservation;
  failure.lastObservation = effectiveLast;
  failure.lastCompletedObservation = lastCompletedObservation;
  failure.lastProbeError = lastProbeError;
  failure.lastObserverInfraError = lastObserverInfraError;
  return failure;
}

function createPollAttributionState() {
  return {
    lastCompletedObservation: null,
    lastCompletedReady: null,
    lastDeniedObservation: null,
    lastProbeError: null,
    lastObserverInfraError: null,
    consecutive: 0,
    attemptedPolls: 0,
    completedAttempts: 0,
    readyAttempts: 0,
    deniedAttempts: 0,
    productProbeFailureAttempts: 0,
    observerInfraAttempts: 0,
    everHadNegativeProduct: false,
    hasReadySinceNegativeProduct: false,
    firstReadyAttemptSinceNegativeProduct: null,
    firstReadyAtMsSinceNegativeProduct: null,
    observerInfraSinceNegativeProduct: 0,
  };
}

function recordNegativeProductSignal(state) {
  state.everHadNegativeProduct = true;
  state.hasReadySinceNegativeProduct = false;
  state.firstReadyAttemptSinceNegativeProduct = null;
  state.firstReadyAtMsSinceNegativeProduct = null;
  state.observerInfraSinceNegativeProduct = 0;
}

function recordIncompleteProbeAttempt(state, outcome, attempt) {
  const diag = outcome.diagnostic && typeof outcome.diagnostic === 'object' ?
    outcome.diagnostic : {error: errorText(outcome.diagnostic)};
  state.lastProbeError = {...diag, attempt};
  state.consecutive = 0;
  if (diag.aborted === true || diag.deadlineExpired === true) return;
  if (diag.observerInfrastructure === true) {
    state.observerInfraAttempts += 1;
    state.observerInfraSinceNegativeProduct += 1;
    state.lastObserverInfraError = state.lastProbeError;
    return;
  }
  state.productProbeFailureAttempts += 1;
  recordNegativeProductSignal(state);
}

function recordCompletedProbeAttempt(state, outcome, attempt, observedAtMs) {
  state.completedAttempts += 1;
  state.lastCompletedObservation = outcome.diagnostic;
  if (outcome.ready) {
    state.readyAttempts += 1;
    state.lastCompletedReady = true;
    state.consecutive += 1;
    if (!state.hasReadySinceNegativeProduct) {
      state.hasReadySinceNegativeProduct = true;
      state.firstReadyAttemptSinceNegativeProduct = attempt;
      state.firstReadyAtMsSinceNegativeProduct = observedAtMs;
    }
    return;
  }
  state.deniedAttempts += 1;
  state.lastCompletedReady = false;
  state.lastDeniedObservation = outcome.diagnostic;
  state.consecutive = 0;
  recordNegativeProductSignal(state);
}

function checkPollCutoff({signal, clock, finiteDeadlineAtMs, throwExhausted}) {
  if (isAborted(signal)) throwExhausted({aborted: true});
  const remainingMs = deadlineRemainingMs({nowFn: clock, deadlineAtMs: finiteDeadlineAtMs});
  if (remainingMs !== null && remainingMs <= 0) {
    throwExhausted({deadlineExpired: true});
  }
  return remainingMs;
}

function resolveFiniteDeadlineAtMs(deadlineAtMs, deadlineMs, startedAt) {
  if (numberIsFinite(deadlineAtMs)) return deadlineAtMs;
  if (numberIsFinite(deadlineMs) && deadlineMs >= 0) return startedAt + deadlineMs;
  return null;
}

function resolveEffectiveDeadlineMs(deadlineMs, finiteDeadlineAtMs, startedAt) {
  if (numberIsFinite(deadlineMs)) return deadlineMs;
  if (finiteDeadlineAtMs !== null) return Math.max(0, finiteDeadlineAtMs - startedAt);
  return null;
}

function applyProbeOutcomeToState(state, outcome, attempt, observedAtMs) {
  state.attemptedPolls = attempt;
  if (isIncompleteProbeOutcome(outcome)) {
    recordIncompleteProbeAttempt(state, outcome, attempt);
  } else {
    recordCompletedProbeAttempt(state, outcome, attempt, observedAtMs);
  }
}

function resolveAttemptBound(component, attempts, finiteDeadlineAtMs) {
  if (attempts === null || attempts === undefined) {
    if (finiteDeadlineAtMs === null) {
      throw new Error(
        `readiness for ${component} needs a finite deadline or a positive attempt budget`,
      );
    }
    return null;
  }
  if (!numberIsInteger(attempts) || attempts < 1) {
    throw new Error(`readiness for ${component} needs a positive attempt budget`);
  }
  return attempts;
}

function resolveTimingSnapshot({
  nowMs,
  startedAt,
  formationStartedAtMs,
  formationDeadlineMs,
  effectiveDeadlineMs,
  finiteDeadlineAtMs,
}) {
  const stageElapsedMs = Math.max(0, nowMs - startedAt);
  const formationElapsedMs = numberIsFinite(formationStartedAtMs) ?
    Math.max(0, nowMs - formationStartedAtMs) :
    stageElapsedMs;
  const effectiveFormationDeadlineMs = numberIsFinite(formationDeadlineMs) ?
    formationDeadlineMs :
    effectiveDeadlineMs;
  const formationRemainingMs = finiteDeadlineAtMs !== null ?
    Math.max(0, finiteDeadlineAtMs - nowMs) :
    null;
  return {
    stageElapsedMs,
    formationElapsedMs,
    formationDeadlineMs: effectiveFormationDeadlineMs,
    formationRemainingMs,
  };
}

function resolveNextSleepDelayMs(component, outcome, intervalMs) {
  assertValidNextPollDelayMs(component, outcome?.nextPollDelayMs);
  if (outcome?.nextPollDelayMs !== undefined && outcome?.nextPollDelayMs !== null) {
    return outcome.nextPollDelayMs;
  }
  return intervalMs;
}

function resolveIntervalMs(component, intervalMs) {
  if (!numberIsFinite(intervalMs) || intervalMs < 0) {
    throw new Error(`readiness for ${component} needs a finite non-negative intervalMs`);
  }
  return intervalMs;
}

function resolveStablePolls(component, stablePolls) {
  if (stablePolls === undefined) return 1;
  if (!numberIsInteger(stablePolls) || stablePolls < 1) {
    throw new Error(`readiness for ${component} needs a positive integer stablePolls`);
  }
  return stablePolls;
}

function resolvePollReadinessConfig(input) {
  const clock = resolveClock(input.now ?? dateNow, input.nowFn);
  const startedAt = clock();
  const finiteDeadlineAtMs = resolveFiniteDeadlineAtMs(
    input.deadlineAtMs ?? null,
    input.deadlineMs ?? null,
    startedAt,
  );
  const maxAttempts = resolveAttemptBound(
    input.component,
    input.attempts ?? null,
    finiteDeadlineAtMs,
  );
  const intervalMs = resolveIntervalMs(input.component, input.intervalMs);
  const stablePolls = resolveStablePolls(input.component, input.stablePolls);
  const effectiveDeadlineMs = resolveEffectiveDeadlineMs(
    input.deadlineMs ?? null,
    finiteDeadlineAtMs,
    startedAt,
  );
  return {
    component: input.component,
    probe: input.probe,
    intervalMs,
    sleep: input.sleep,
    stablePolls,
    signal: input.signal ?? null,
    formationStartedAtMs: input.formationStartedAtMs ?? null,
    formationDeadlineMs: input.formationDeadlineMs ?? null,
    clock,
    startedAt,
    finiteDeadlineAtMs,
    maxAttempts,
    effectiveDeadlineMs,
  };
}

function buildReadyPollOutcome(cfg, state, attempt, readyAt) {
  const timing = resolveTimingSnapshot({
    nowMs: readyAt,
    startedAt: cfg.startedAt,
    formationStartedAtMs: cfg.formationStartedAtMs,
    formationDeadlineMs: cfg.formationDeadlineMs,
    effectiveDeadlineMs: cfg.effectiveDeadlineMs,
    finiteDeadlineAtMs: cfg.finiteDeadlineAtMs,
  });
  return {
    state: READINESS_STATE.READY,
    component: cfg.component,
    attempts: attempt,
    completedAttempts: state.completedAttempts,
    readyAttempts: state.readyAttempts,
    deniedAttempts: state.deniedAttempts,
    stablePolls: cfg.stablePolls,
    observedAt: dateToISOString(new DateConstructor(readyAt)),
    timeToReadyMs: timing.stageElapsedMs,
    stageElapsedMs: timing.stageElapsedMs,
    formationElapsedMs: timing.formationElapsedMs,
    formationDeadlineMs: timing.formationDeadlineMs,
    formationRemainingMs: timing.formationRemainingMs,
    evidence: state.lastCompletedObservation,
  };
}

/**
 * @param {{component: string, probe: Function, attempts?: number|null,
 *   intervalMs: number, sleep: Function, now?: Function, nowFn?: Function,
 *   stablePolls?: number, deadlineAtMs?: number|null, deadlineMs?: number|null,
 *   formationStartedAtMs?: number|null, formationDeadlineMs?: number|null,
 *   signal?: AbortSignal|null}} input
 *   probe answers {ready: boolean, diagnostic, nextPollDelayMs?: number}
 * @return {Promise<{state: string, component: string, attempts: number,
 *   observedAt: string, evidence: *}>}
 */
async function pollReadiness(input) {
  const cfg = resolvePollReadinessConfig(input);
  const state = createPollAttributionState();
  const throwExhausted = ({aborted = false, deadlineExpired = false} = {}) => {
    const timing = resolveTimingSnapshot({
      nowMs: cfg.clock(),
      startedAt: cfg.startedAt,
      formationStartedAtMs: cfg.formationStartedAtMs,
      formationDeadlineMs: cfg.formationDeadlineMs,
      effectiveDeadlineMs: cfg.effectiveDeadlineMs,
      finiteDeadlineAtMs: cfg.finiteDeadlineAtMs,
    });
    throw buildReadinessExhaustedFailure({
      ...state,
      component: cfg.component,
      attempt: state.attemptedPolls,
      maxAttempts: cfg.maxAttempts,
      stablePolls: cfg.stablePolls,
      intervalMs: cfg.intervalMs,
      startedAt: cfg.startedAt,
      elapsedMs: timing.stageElapsedMs,
      formationElapsedMs: timing.formationElapsedMs,
      formationDeadlineMs: timing.formationDeadlineMs,
      formationRemainingMs: timing.formationRemainingMs,
      deadlineMs: cfg.effectiveDeadlineMs,
      deadlineAtMs: cfg.finiteDeadlineAtMs,
      aborted,
      deadlineExpired,
    });
  };
  for (let attempt = 1; cfg.maxAttempts === null || attempt <= cfg.maxAttempts; attempt += 1) {
    const preProbeRemainingMs = checkPollCutoff({
      signal: cfg.signal, clock: cfg.clock, finiteDeadlineAtMs: cfg.finiteDeadlineAtMs,
      throwExhausted,
    });
    const outcome = await probeOnce(cfg.component, cfg.probe, {
      attempt, signal: cfg.signal, remainingMs: preProbeRemainingMs,
      deadlineAtMs: cfg.finiteDeadlineAtMs,
    });
    applyProbeOutcomeToState(state, outcome, attempt, cfg.clock());
    const postProbeRemainingMs = checkPollCutoff({
      signal: cfg.signal, clock: cfg.clock, finiteDeadlineAtMs: cfg.finiteDeadlineAtMs,
      throwExhausted,
    });
    if (state.consecutive >= cfg.stablePolls) {
      return buildReadyPollOutcome(cfg, state, attempt, cfg.clock());
    }
    if (cfg.maxAttempts === null || attempt < cfg.maxAttempts) {
      const delayMs = resolveNextSleepDelayMs(cfg.component, outcome, cfg.intervalMs);
      const remainingMs = postProbeRemainingMs ?? delayMs;
      await sleepUntilOrAbort(cfg.sleep, Math.max(0, Math.min(delayMs, remainingMs)), cfg.signal);
      checkPollCutoff({
        signal: cfg.signal, clock: cfg.clock, finiteDeadlineAtMs: cfg.finiteDeadlineAtMs,
        throwExhausted,
      });
    }
  }
  return throwExhausted();
}

function resolveTypedObserverInfrastructure(error, classified, aborted, deadlineExpired) {
  if (aborted) return false;
  if (typeof error?.observerInfrastructure === 'boolean') {
    return error.observerInfrastructure;
  }
  if (error?.hadProductDenial === true) return false;
  return Boolean(!deadlineExpired && classified.observerInfrastructure);
}

function buildTypedProbeError(error, classified, {aborted, deadlineExpired,
  timedOut, observerInfrastructure}) {
  return {
    error: classified.message,
    exitCode: classified.exitCode,
    aborted,
    deadlineExpired,
    timedOut,
    transportError: Boolean(error?.transportError || classified.transportError),
    observerInfrastructure,
    ...(error?.lastResult !== undefined ? {lastResult: error.lastResult} : {}),
    ...(error?.lastError !== undefined ? {lastError: error.lastError} : {}),
  };
}

function resolveTypedFailureFlags(error, classified) {
  const errObj = error ?? {};
  const aborted = Boolean(errObj.aborted || classified.aborted);
  const deadlineExpired = Boolean(errObj.deadlineExpired || classified.deadlineExpired);
  const timedOut = !aborted && Boolean(errObj.timedOut || classified.timedOut);
  const observerInfrastructure = resolveTypedObserverInfrastructure(
    error, classified, aborted, deadlineExpired,
  );
  return {aborted, deadlineExpired, timedOut, observerInfrastructure};
}

function extractTypedTimingAndCounts(error) {
  const fields = {};
  const keys = [
    'attempts', 'completedAttempts', 'readyAttempts', 'deniedAttempts', 'stablePolls',
    'elapsedMs', 'stageElapsedMs', 'formationElapsedMs', 'formationDeadlineMs',
    'formationRemainingMs', 'deadlineMs', 'deadlineAtMs',
  ];
  for (const key of keys) {
    if (error && (numberIsFinite(error[key]) || error[key] === null)) {
      fields[key] = error[key];
    }
  }
  return fields;
}

function buildTypedReadinessFailure(component, error) {
  const classified = classifyRemoteCommandError(error);
  const flags = resolveTypedFailureFlags(error, classified);
  const timingAndCounts = extractTypedTimingAndCounts(error);
  const lastCompletedObservation = error?.lastEvaluation ?? null;
  const lastProbeError = buildTypedProbeError(error, classified, flags);
  const effectiveLast = lastCompletedObservation ?? lastProbeError;
  const failure = deploymentFailure(DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
    `${component} readiness failed: ${classified.message}`,
    {component, ...flags, ...timingAndCounts,
      last: effectiveLast, lastObservation: effectiveLast,
      lastCompletedObservation, lastProbeError});
  attachRemoteCommandAttribution(failure, classified, error);
  return Object.assign(failure, {
    ...flags,
    ...timingAndCounts,
    lastObservation: effectiveLast,
    lastCompletedObservation,
    lastProbeError,
  });
}

/**
 * Wrap a readiness owner that throws a plain Error on timeout (the TiDB
 * lifecycle and placement owners) into the typed exhaustion.
 */
async function typedReadiness(component, run) {
  try {
    return await run();
  } catch (error) {
    if (isDeploymentFailure(error)) throw error;
    throw buildTypedReadinessFailure(component, error);
  }
}

export {pollReadiness, typedReadiness};

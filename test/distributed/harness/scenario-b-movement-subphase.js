import {performance} from 'node:perf_hooks';

import {
  toScenarioBProductRequestPayload,
} from './scenario-b-risk-dataset.js';
import {
  evaluateScenarioBRequestOracle,
  verifyScenarioBDecisionResult,
} from './scenario-b-risk-oracle.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySort = Function.call.bind(Array.prototype.sort);

function computePercentile(sortedNums, p) {
  if (!sortedNums || sortedNums.length === 0) return 0;
  const rank = p > 1 ? p / 100 : p;
  const index = Math.min(
    sortedNums.length - 1,
    Math.max(0, Math.floor(rank * sortedNums.length)),
  );
  return sortedNums[index];
}

export const SCENARIO_B_MOVEMENT_PHASE = Object.freeze({
  PRE_MOVE_STEADY: 'pre-move-steady',
  DURING_MOVE: 'during-move',
  POST_MOVE_CONVERGED: 'post-move-converged',
});

const DEFAULT_MOVEMENT_PLAN_OPTIONS = Object.freeze({
  partitionKey: 'partition-risk-07',
  sourceNodeId: 'node-1',
  sourceGroup: 'island-a',
  targetNodeId: 'node-3',
  targetGroup: 'island-b',
  replicaBytesToMove: 4194304,
  preMoveRequests: 24,
  duringMoveRequests: 24,
  postMoveRequests: 24,
  serviceIdentity: 'svc://risk-decision/partition-risk-07',
});

function resolveMovementPlanOptions(options = {}) {
  return {
    ...DEFAULT_MOVEMENT_PLAN_OPTIONS,
    ...options,
  };
}

function validateMovementPlanOptions(plan) {
  if (plan.sourceNodeId === plan.targetNodeId) {
    throw new RangeError(`sourceNodeId and targetNodeId must differ: got "${plan.sourceNodeId}"`);
  }
  if (typeof plan.replicaBytesToMove !== 'number' || plan.replicaBytesToMove <= 0) {
    throw new RangeError(
      `replicaBytesToMove must be a positive number: got ${plan.replicaBytesToMove}`,
    );
  }
}

function appendPhaseSamples(samples, count, phase, partitionKey, serviceIdentity) {
  for (let i = 0; i < count; i += 1) {
    arrayPush(samples, Object.freeze({
      requestIndex: samples.length,
      phase,
      partitionKey,
      expectedServiceIdentity: serviceIdentity,
    }));
  }
}

function buildMovementPlanSamples(plan) {
  const samples = [];
  appendPhaseSamples(
    samples,
    plan.preMoveRequests,
    SCENARIO_B_MOVEMENT_PHASE.PRE_MOVE_STEADY,
    plan.partitionKey,
    plan.serviceIdentity,
  );
  appendPhaseSamples(
    samples,
    plan.duringMoveRequests,
    SCENARIO_B_MOVEMENT_PHASE.DURING_MOVE,
    plan.partitionKey,
    plan.serviceIdentity,
  );
  appendPhaseSamples(
    samples,
    plan.postMoveRequests,
    SCENARIO_B_MOVEMENT_PHASE.POST_MOVE_CONVERGED,
    plan.partitionKey,
    plan.serviceIdentity,
  );
  return Object.freeze(samples);
}

export function createScenarioBMovementPlan(options = {}) {
  const plan = resolveMovementPlanOptions(options);
  validateMovementPlanOptions(plan);
  const samples = buildMovementPlanSamples(plan);

  return Object.freeze({
    partitionKey: plan.partitionKey,
    sourceNodeId: plan.sourceNodeId,
    sourceGroup: plan.sourceGroup,
    targetNodeId: plan.targetNodeId,
    targetGroup: plan.targetGroup,
    crossIslandMove: plan.sourceGroup !== plan.targetGroup,
    replicaBytesToMove: plan.replicaBytesToMove,
    serviceIdentity: plan.serviceIdentity,
    preMoveRequests: plan.preMoveRequests,
    duringMoveRequests: plan.duringMoveRequests,
    postMoveRequests: plan.postMoveRequests,
    totalRequests: plan.preMoveRequests + plan.duringMoveRequests + plan.postMoveRequests,
    samples,
  });
}

function resolveEffectiveSamples(options) {
  const movementPlan = options.movementPlan;
  if (!movementPlan || typeof movementPlan !== 'object') {
    throw new TypeError('movementPlan must be an object');
  }

  const effectiveSamples = options.samples !== undefined ? options.samples : movementPlan.samples;
  if (!Array.isArray(effectiveSamples) || effectiveSamples.length === 0) {
    throw new RangeError('samples must be a non-empty array');
  }
  return effectiveSamples;
}

function recordSamplePhaseLatency(latencies, s) {
  const latency = typeof s.latencyMs === 'number' ? s.latencyMs : Number(s.latencyMs ?? 0);
  if (s.phase === SCENARIO_B_MOVEMENT_PHASE.PRE_MOVE_STEADY) {
    arrayPush(latencies.preMove, latency);
  } else if (s.phase === SCENARIO_B_MOVEMENT_PHASE.DURING_MOVE) {
    arrayPush(latencies.duringMove, latency);
  } else if (s.phase === SCENARIO_B_MOVEMENT_PHASE.POST_MOVE_CONVERGED) {
    arrayPush(latencies.postMove, latency);
  }
}

function sampleOverlappedMoveWindow(sample, moveStartedAtMs, moveCompletedAtMs) {
  if (typeof sample.overlappedMovementWindow === 'boolean') {
    return sample.overlappedMovementWindow;
  }
  if (Number.isFinite(sample.startedAtMs) &&
      Number.isFinite(sample.completedAtMs) &&
      Number.isFinite(moveStartedAtMs) &&
      Number.isFinite(moveCompletedAtMs)) {
    return sample.startedAtMs <= moveCompletedAtMs && sample.completedAtMs >= moveStartedAtMs;
  }
  return false;
}

function processSamples(samples, moveStartedAtMs = null, moveCompletedAtMs = null) {
  const latencies = {preMove: [], duringMove: [], postMove: []};
  let failedRequestCount = 0;
  let staleRouteRedirectCount = 0;
  let oracleMismatchCount = 0;
  let serviceIdentityBreakCount = 0;
  let overlappingDuringMoveRequestCount = 0;

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    recordSamplePhaseLatency(latencies, s);
    if (s.ok !== true) failedRequestCount += 1;
    staleRouteRedirectCount += Number(s.staleRouteRedirectCount ?? 0);
    if (s.oracleMatch !== true) oracleMismatchCount += 1;
    if (s.serviceIdentityPreserved !== true) serviceIdentityBreakCount += 1;
    if (s.phase === SCENARIO_B_MOVEMENT_PHASE.DURING_MOVE &&
        sampleOverlappedMoveWindow(s, moveStartedAtMs, moveCompletedAtMs)) {
      overlappingDuringMoveRequestCount += 1;
    }
  }

  return {
    latencies,
    failedRequestCount,
    staleRouteRedirectCount,
    oracleMismatchCount,
    serviceIdentityBreakCount,
    overlappingDuringMoveRequestCount,
  };
}

function computePhasePercentiles(latencies) {
  arraySort(latencies.preMove, (a, b) => a - b);
  arraySort(latencies.duringMove, (a, b) => a - b);
  arraySort(latencies.postMove, (a, b) => a - b);

  const preMoveP99Ms = computePercentile(latencies.preMove, 99);
  const duringMoveP99Ms = computePercentile(latencies.duringMove, 99);
  const postMoveP99Ms = computePercentile(latencies.postMove, 99);
  const p99SpikeRatio = preMoveP99Ms > 0 ? duringMoveP99Ms / preMoveP99Ms : 1;
  const p99SpikeDeltaMs = Math.max(0, duringMoveP99Ms - preMoveP99Ms);

  return {
    preMoveP99Ms,
    duringMoveP99Ms,
    postMoveP99Ms,
    p99SpikeRatio,
    p99SpikeDeltaMs,
  };
}

function resolveComparability({
  timingSource,
  oracleAndIdentityPreserved,
  overlappingDuringMoveRequestCount,
  hasMeasuredBytes,
  hasMeasuredConvergence,
}) {
  if (timingSource !== 'observed') {
    return {comparable: false, nonComparableReason: 'non-live movement subphase contract model'};
  }
  if (!oracleAndIdentityPreserved) {
    return {
      comparable: false,
      nonComparableReason: 'oracle or service identity violation during movement',
    };
  }
  if (overlappingDuringMoveRequestCount <= 0) {
    return {
      comparable: false,
      nonComparableReason: 'no during-move requests overlapped live partition movement window',
    };
  }
  if (!hasMeasuredBytes || !hasMeasuredConvergence) {
    return {
      comparable: false,
      nonComparableReason:
        'missing measured dataPlacementBytesMoved or routingConvergenceMs (planned fallback forbidden)',
    };
  }
  return {comparable: true, nonComparableReason: ''};
}

function isPositiveFiniteMetric(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function evaluateScenarioBMovementSubphase(options = {}) {
  const {
    system,
    movementPlan,
    dataPlacementBytesMoved,
    routingConvergenceMs,
    automaticServiceColocationConverged,
    externalCoordinatorReconfigRequired,
    moveStartedAtMs = null,
    moveCompletedAtMs = null,
    timingSource = 'deterministic-contract-model',
  } = options;

  const effectiveSamples = resolveEffectiveSamples(options);
  const {
    latencies,
    failedRequestCount,
    staleRouteRedirectCount,
    oracleMismatchCount,
    serviceIdentityBreakCount,
    overlappingDuringMoveRequestCount,
  } = processSamples(effectiveSamples, moveStartedAtMs, moveCompletedAtMs);

  const {
    preMoveP99Ms,
    duringMoveP99Ms,
    postMoveP99Ms,
    p99SpikeRatio,
    p99SpikeDeltaMs,
  } = computePhasePercentiles(latencies);

  const oracleAndIdentityPreserved =
    failedRequestCount === 0 && oracleMismatchCount === 0 && serviceIdentityBreakCount === 0;
  const hasMeasuredBytes = isPositiveFiniteMetric(dataPlacementBytesMoved);
  const hasMeasuredConvergence = isPositiveFiniteMetric(routingConvergenceMs);

  const {comparable, nonComparableReason} = resolveComparability({
    timingSource,
    oracleAndIdentityPreserved,
    overlappingDuringMoveRequestCount,
    hasMeasuredBytes,
    hasMeasuredConvergence,
  });

  return Object.freeze({
    system,
    timingSource,
    comparable,
    nonComparableReason,
    partitionKey: movementPlan.partitionKey,
    preMoveP99Ms,
    duringMoveP99Ms,
    postMoveP99Ms,
    p99SpikeRatio,
    p99SpikeDeltaMs,
    failedRequestCount,
    staleRouteRedirectCount,
    overlappingDuringMoveRequestCount,
    routingConvergenceMs: hasMeasuredConvergence ? routingConvergenceMs : null,
    dataPlacementBytesMoved: hasMeasuredBytes ? dataPlacementBytesMoved : null,
    automaticServiceColocationConverged: Boolean(automaticServiceColocationConverged),
    externalCoordinatorReconfigRequired: Boolean(externalCoordinatorReconfigRequired),
    oracleMismatchCount,
    serviceIdentityBreakCount,
    oracleAndIdentityPreserved,
  });
}

function validateComparisonReports(lagrangeReport, tidbReport) {
  if (!lagrangeReport || typeof lagrangeReport !== 'object') {
    throw new TypeError('lagrangeReport must be an object');
  }
  if (!tidbReport || typeof tidbReport !== 'object') {
    throw new TypeError('tidbReport must be an object');
  }
}

function evaluateComparisonComparability(lagrangeReport, tidbReport) {
  const bothPreservedOracleAndIdentity = Boolean(
    lagrangeReport.oracleAndIdentityPreserved && tidbReport.oracleAndIdentityPreserved,
  );
  const comparable = Boolean(
    lagrangeReport.comparable && tidbReport.comparable && bothPreservedOracleAndIdentity,
  );
  const nonComparableReason = comparable ?
    '' :
    (lagrangeReport.nonComparableReason ||
       tidbReport.nonComparableReason ||
       'movement subphase not comparable');

  return {bothPreservedOracleAndIdentity, comparable, nonComparableReason};
}

function computeResilienceRatios(lagrangeReport, tidbReport) {
  const duringMoveP99ReductionRatio =
    lagrangeReport.duringMoveP99Ms > 0 ?
      tidbReport.duringMoveP99Ms / lagrangeReport.duringMoveP99Ms :
      0;

  const convergenceTimeSpeedupRatio =
    typeof lagrangeReport.routingConvergenceMs === 'number' &&
    lagrangeReport.routingConvergenceMs > 0 &&
    typeof tidbReport.routingConvergenceMs === 'number' ?
      tidbReport.routingConvergenceMs / lagrangeReport.routingConvergenceMs :
      0;

  return {duringMoveP99ReductionRatio, convergenceTimeSpeedupRatio};
}

export function compareScenarioBMovementResilience(options = {}) {
  const {lagrangeReport, tidbReport} = options;
  validateComparisonReports(lagrangeReport, tidbReport);

  const {
    bothPreservedOracleAndIdentity,
    comparable,
    nonComparableReason,
  } = evaluateComparisonComparability(lagrangeReport, tidbReport);

  const {
    duringMoveP99ReductionRatio,
    convergenceTimeSpeedupRatio,
  } = computeResilienceRatios(lagrangeReport, tidbReport);

  const staleRedirectDelta =
    tidbReport.staleRouteRedirectCount - lagrangeReport.staleRouteRedirectCount;

  const colocationAdvantage =
    lagrangeReport.automaticServiceColocationConverged === true &&
    tidbReport.externalCoordinatorReconfigRequired === true;

  return Object.freeze({
    comparable,
    nonComparableReason,
    bothPreservedOracleAndIdentity,
    duringMoveP99ReductionRatio,
    convergenceTimeSpeedupRatio,
    staleRedirectDelta,
    colocationAdvantage,
    lagrange: lagrangeReport,
    tidb: tidbReport,
  });
}

async function runSingleMovementSample({
  sample,
  baseRequest,
  dataset,
  executeDecision,
}) {
  const reqPayload = toScenarioBProductRequestPayload({
    ...baseRequest,
    requestId: `move-req-${sample.requestIndex + 1}`,
    invocationId: `move-inv-${sample.requestIndex + 1}`,
    idempotencyKey: `move-idem-${sample.requestIndex + 1}`,
    sequenceIndex: sample.requestIndex,
  });
  const startedAtMs = performance.now();
  const startNs = process.hrtime.bigint();
  let ok = false;
  let oracleMatch = false;
  let serviceIdentityPreserved = false;
  let staleRouteRedirectCount = 0;
  try {
    const response = await executeDecision(reqPayload);
    const oracle = evaluateScenarioBRequestOracle(dataset, reqPayload);
    verifyScenarioBDecisionResult(oracle, response);
    ok = true;
    oracleMatch = true;
    const observedIdentity = typeof response?.serviceIdentity === 'string' ?
      response.serviceIdentity : null;
    serviceIdentityPreserved =
      observedIdentity !== null && observedIdentity === sample.expectedServiceIdentity;
    staleRouteRedirectCount = Number(response.staleRouteRedirectCount ?? 0);
  } catch {
    ok = false;
    oracleMatch = false;
    serviceIdentityPreserved = false;
  }
  const completedAtMs = performance.now();
  const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  return Object.freeze({
    ...sample,
    startedAtMs,
    completedAtMs,
    latencyMs,
    ok,
    staleRouteRedirectCount,
    oracleMatch,
    serviceIdentityPreserved,
  });
}

function requireLiveMovementInputs(dataset, executeDecision, triggerPartitionMove) {
  if (!dataset || typeof dataset !== 'object') {
    throw new TypeError('dataset is required for live movement subphase');
  }
  if (typeof executeDecision !== 'function') {
    throw new TypeError('executeDecision function is required for live movement subphase');
  }
  if (typeof triggerPartitionMove !== 'function') {
    throw new TypeError('triggerPartitionMove function is required for live movement subphase');
  }
}

async function observeOptionalPlacement(observePlacement) {
  return typeof observePlacement === 'function' ? observePlacement() : null;
}

async function runPhaseSamplesSequential(phaseSamples, baseRequest, dataset, executeDecision) {
  const results = [];
  for (let i = 0; i < phaseSamples.length; i += 1) {
    arrayPush(
      results,
      await runSingleMovementSample({
        sample: phaseSamples[i],
        baseRequest,
        dataset,
        executeDecision,
      }),
    );
  }
  return results;
}

async function executeConcurrentMoveAndDuringSamples({
  duringSamples,
  baseRequest,
  dataset,
  executeDecision,
  triggerPartitionMove,
  movementPlan,
}) {
  const moveTask = (async () => {
    const moveStartedAtMs = performance.now();
    const moveStartNs = process.hrtime.bigint();
    const moveOutcome = await triggerPartitionMove({
      partitionKey: movementPlan.partitionKey,
      sourceNodeId: movementPlan.sourceNodeId,
      targetNodeId: movementPlan.targetNodeId,
    });
    await Promise.resolve();
    const moveCompletedAtMs = performance.now();
    const elapsedMs = Number(process.hrtime.bigint() - moveStartNs) / 1e6;
    const hasExplicitConvergence =
      typeof moveOutcome?.routingConvergenceMs === 'number' &&
      Number.isFinite(moveOutcome.routingConvergenceMs) &&
      moveOutcome.routingConvergenceMs > 0;
    const routingConvergenceMs = hasExplicitConvergence ?
      moveOutcome.routingConvergenceMs :
      Math.max(0.001, elapsedMs);
    const hasMeasuredBytes =
      typeof moveOutcome?.bytesMoved === 'number' &&
      Number.isFinite(moveOutcome.bytesMoved) &&
      moveOutcome.bytesMoved > 0;
    const dataPlacementBytesMoved = hasMeasuredBytes ? moveOutcome.bytesMoved : null;
    return {
      moveOutcome,
      moveStartedAtMs,
      moveCompletedAtMs,
      routingConvergenceMs,
      dataPlacementBytesMoved,
    };
  })();

  const duringTask = runPhaseSamplesSequential(
    duringSamples,
    baseRequest,
    dataset,
    executeDecision,
  );
  const [triggered, rawDuring] = await Promise.all([moveTask, duringTask]);
  const annotatedDuring = arrayMap(rawDuring, (s) => Object.freeze({
    ...s,
    overlappedMovementWindow:
      s.startedAtMs <= triggered.moveCompletedAtMs &&
      s.completedAtMs >= triggered.moveStartedAtMs,
  }));
  return {...triggered, recordedDuringSamples: annotatedDuring};
}

export async function executeLiveScenarioBMovementSubphase(options = {}) {
  const {
    system,
    dataset,
    movementPlan = createScenarioBMovementPlan(),
    baseRequest = {
      accountId: 'acc-1',
      merchantId: 'mer-1',
      deviceId: 'dev-1',
      relatedAccountId: 'rel-1',
      amountCents: 2000,
    },
    executeDecision,
    triggerPartitionMove,
    observePlacement = null,
  } = options;
  requireLiveMovementInputs(dataset, executeDecision, triggerPartitionMove);

  const beforePlacement = await observeOptionalPlacement(observePlacement);
  const preSamples = arrayFilter(
    movementPlan.samples,
    (s) => s.phase === SCENARIO_B_MOVEMENT_PHASE.PRE_MOVE_STEADY,
  );
  const duringSamples = arrayFilter(
    movementPlan.samples,
    (s) => s.phase === SCENARIO_B_MOVEMENT_PHASE.DURING_MOVE,
  );
  const postSamples = arrayFilter(
    movementPlan.samples,
    (s) => s.phase === SCENARIO_B_MOVEMENT_PHASE.POST_MOVE_CONVERGED,
  );

  const recordedPre = await runPhaseSamplesSequential(
    preSamples,
    baseRequest,
    dataset,
    executeDecision,
  );
  const {
    moveOutcome,
    moveStartedAtMs,
    moveCompletedAtMs,
    routingConvergenceMs,
    dataPlacementBytesMoved,
    recordedDuringSamples,
  } = await executeConcurrentMoveAndDuringSamples({
    duringSamples,
    baseRequest,
    dataset,
    executeDecision,
    triggerPartitionMove,
    movementPlan,
  });
  const recordedPost = await runPhaseSamplesSequential(
    postSamples,
    baseRequest,
    dataset,
    executeDecision,
  );
  const observedSamples = [...recordedPre, ...recordedDuringSamples, ...recordedPost];
  const afterPlacement = await observeOptionalPlacement(observePlacement);

  const report = evaluateScenarioBMovementSubphase({
    system,
    movementPlan,
    samples: observedSamples,
    dataPlacementBytesMoved,
    routingConvergenceMs,
    moveStartedAtMs,
    moveCompletedAtMs,
    automaticServiceColocationConverged:
      Boolean(moveOutcome?.automaticServiceColocationConverged === true),
    externalCoordinatorReconfigRequired:
      Boolean(moveOutcome?.externalCoordinatorReconfigRequired === true),
    timingSource: 'observed',
  });

  return Object.freeze({
    ...report,
    moveStartedAtMs,
    moveCompletedAtMs,
    samples: Object.freeze(observedSamples),
    placementTransition: Object.freeze({
      partitionKey: movementPlan.partitionKey,
      sourceNodeId: movementPlan.sourceNodeId,
      targetNodeId: movementPlan.targetNodeId,
      beforePlacement,
      afterPlacement,
      moveStartedAtMs,
      moveCompletedAtMs,
      bytesMoved: dataPlacementBytesMoved,
      routingConvergenceMs,
    }),
  });
}

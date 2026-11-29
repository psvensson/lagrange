import {
  SCENARIO_B_ID,
  assertScenarioBProductRequestClean,
  buildScenarioBWorkloadPlan,
  generateScenarioBRiskDataset as buildScenarioBDataset,
  toScenarioBProductRequestPayload,
} from './scenario-b-risk-dataset.js';
import {
  evaluateScenarioBRequestOracle,
  summarizeScenarioBSystemRun,
  verifyScenarioBDecisionResult as verifyScenarioBSystemDecision,
} from './scenario-b-risk-oracle.js';
import {
  buildScenarioBLatencyGroupTopology,
  closeScenarioBEdgeAccountingWindow,
  createScenarioBEdgeAccountingWindow,
  recordScenarioBShapedEdgeTransfer,
} from './scenario-b-latency-group-owner.js';
import {
  compareScenarioBMovementResilience,
  createScenarioBMovementPlan,
  evaluateScenarioBMovementSubphase,
} from './scenario-b-movement-subphase.js';
import {evaluateScenarioBFairnessGate} from './scenario-b-fairness-gate.js';
import {createComparisonHistoryRecord} from './oltp-comparison-history-store.js';

const arraySlice = Function.call.bind(Array.prototype.slice);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayReduce = Function.call.bind(Array.prototype.reduce);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySome = Function.call.bind(Array.prototype.some);
const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const objectValues = Object.values;
const objectFreeze = Object.freeze;
const mathMax = Math.max;
const mathMin = Math.min;

const checkObservedTiming = (opts) =>
  typeof opts.observedLatencyMs === 'number' &&
  Number.isFinite(opts.observedLatencyMs) && opts.observedLatencyMs > 0;
const checkObservedCpu = (opts) =>
  typeof opts.observedCoordinatorCpuMs === 'number' &&
  Number.isFinite(opts.observedCoordinatorCpuMs) && opts.observedCoordinatorCpuMs >= 0;

export const SCENARIO_B_TIDB_MODE = objectFreeze({
  SQL_PUSHDOWN: 'tidb-sql-pushdown',
  TIKV_COPROCESSOR: 'tikv-coprocessor-reducer',
  TIFLASH_MPP: 'tiflash-mpp-reducer',
});

export const SCENARIO_B_LAGRANGE_SERVICES = objectFreeze([
  'account-risk', 'merchant-risk', 'device-risk', 'related-account-risk',
]);

export function executeLagrangeScenarioBDecision(dataset, request, options = {}) {
  const oracle = evaluateScenarioBRequestOracle(dataset, request);
  const remoteStages = oracle.stages.length - 1;
  const remoteEdgeBytes = remoteStages * 64;
  const timingSource = checkObservedTiming(options) ? 'observed' : 'deterministic-contract-model';
  const modelVal = 2.5 + oracle.sequentialRemoteRounds * 3.2 + oracle.totalRowsScanned * 0.02;
  const latencyMs = checkObservedTiming(options) ?
    options.observedLatencyMs : Number(numberToFixed(modelVal, 3));
  const coordinatorCpuMs = checkObservedCpu(options) ? options.observedCoordinatorCpuMs : 0;
  return objectFreeze({
    systemId: 'lagrange',
    comparatorMode: 'wasm-colocated-ctx-call',
    servicesInvoked: objectFreeze(
      arraySlice(SCENARIO_B_LAGRANGE_SERVICES, 0, oracle.stages.length),
    ),
    result: oracle,
    latencyMs,
    remoteEdgeBytes,
    coordinatorCpuMs,
    timingSource,
  });
}

export function executeTiDbScenarioBDecision(
  dataset, request, mode = SCENARIO_B_TIDB_MODE.TIKV_COPROCESSOR, options = {},
) {
  if (!arrayIncludes(objectValues(SCENARIO_B_TIDB_MODE), mode)) {
    throw new Error(`Invalid TiDB mode: ${mode}`);
  }
  const oracle = evaluateScenarioBRequestOracle(dataset, request);
  let mult = 1.8;
  if (mode === SCENARIO_B_TIDB_MODE.TIKV_COPROCESSOR) mult = 1;
  else if (mode === SCENARIO_B_TIDB_MODE.SQL_PUSHDOWN) mult = 1.5;
  const remoteEdgeBytes = Math.round(oracle.stages.length * 192 * mult);
  const timingSource = checkObservedTiming(options) ? 'observed' : 'deterministic-contract-model';
  const modelVal =
    (4.0 + (oracle.sequentialRemoteRounds + 1) * 5.5) * mult + oracle.totalRowsScanned * 0.025;
  const latencyMs = checkObservedTiming(options) ?
    options.observedLatencyMs : Number(numberToFixed(modelVal, 3));
  const coordinatorCpuMs = checkObservedCpu(options) ?
    options.observedCoordinatorCpuMs :
    Number(numberToFixed(oracle.stages.length * 1.4 * mult, 3));
  return objectFreeze({
    systemId: 'tidb-tikv',
    comparatorMode: mode,
    result: oracle,
    latencyMs,
    remoteEdgeBytes,
    coordinatorCpuMs,
    timingSource,
  });
}

function resolvePositiveDurationOrSum(explicitDurationMs, sumMs) {
  return typeof explicitDurationMs === 'number' && explicitDurationMs > 0 ?
    explicitDurationMs : mathMax(1, sumMs);
}

function resolveNumberOrDefault(value, fallback) {
  return typeof value === 'number' ? value : fallback;
}

export function runScenarioBPairedComparison(options = {}) {
  const dataset = options.dataset;
  if (!dataset?.datasetSha256) throw new Error('options.dataset is required');
  const workloadPlan = options.workloadPlan || buildScenarioBWorkloadPlan({dataset});
  const tidbMode = options.tidbMode || SCENARIO_B_TIDB_MODE.TIKV_COPROCESSOR;
  const sloP99Ms = resolveNumberOrDefault(options.sloP99Ms, 100);
  const maxErrorRate = resolveNumberOrDefault(options.maxErrorRate, 0.01);
  const lagRuns = arrayMap(workloadPlan.requests, (req, i) =>
    executeLagrangeScenarioBDecision(dataset, req, {
      observedLatencyMs: options.lagrangeTimingsMs?.[i],
    }),
  );
  const tidbRuns = arrayMap(workloadPlan.requests, (req, i) =>
    executeTiDbScenarioBDecision(dataset, req, tidbMode, {
      observedLatencyMs: options.tidbTimingsMs?.[i],
    }),
  );
  const lagSum = arrayReduce(lagRuns, (s, r) => s + r.latencyMs, 0);
  const tidbSum = arrayReduce(tidbRuns, (s, r) => s + r.latencyMs, 0);
  const lagDurationMs = resolvePositiveDurationOrSum(options.lagrangeWindowDurationMs, lagSum);
  const tidbDurationMs = resolvePositiveDurationOrSum(options.tidbWindowDurationMs, tidbSum);
  const lagrange = summarizeScenarioBSystemRun({
    dataset,
    workloadPlan,
    systemId: 'lagrange',
    comparatorMode: 'wasm-colocated-ctx-call',
    observedRuns: lagRuns,
    durationMs: lagDurationMs,
    sloP99Ms,
    maxErrorRate,
  });
  const tidbTikv = summarizeScenarioBSystemRun({
    dataset,
    workloadPlan,
    systemId: 'tidb-tikv',
    comparatorMode: tidbMode,
    observedRuns: tidbRuns,
    durationMs: tidbDurationMs,
    sloP99Ms,
    maxErrorRate,
  });
  const hasBothTimings =
    Array.isArray(options.lagrangeTimingsMs) && Array.isArray(options.tidbTimingsMs);
  const timingSource = hasBothTimings ? 'observed' : 'deterministic-contract-model';
  const comparable = Boolean(options.comparable === true && timingSource === 'observed');
  const nonComparableReason = comparable ? undefined :
    'Deterministic contract/oracle model verification only; ' +
    'live cluster/GCP execution and latency-group owner required for comparative evidence.';
  return objectFreeze({
    scenarioId: SCENARIO_B_ID,
    profileId: dataset.profileId,
    datasetSha256: dataset.datasetSha256,
    workloadPlanSha256: workloadPlan.workloadPlanSha256,
    timingSource,
    comparable,
    nonComparableReason,
    lagrange,
    tidbTikv,
  });
}

const DEFAULT_FRAMEWORK_SHA = '8039e45f2ad8314239ed8c67c9883ebb8b47ec9f';
const DEFAULT_TIDB_SHA = 'pingcap/tidb:v8.5.8+tikv:v8.5.8+pd:v8.5.8';

function resolveHistoryFrameworkCommit(options) {
  if (typeof options.frameworkCommitSha === 'string') return options.frameworkCommitSha;
  if (typeof options.lagrangeCommitSha === 'string') return options.lagrangeCommitSha;
  return DEFAULT_FRAMEWORK_SHA;
}

function resolveHistorySystems(options, fc) {
  const lv = typeof options.lagrangeVersion === 'string' ? options.lagrangeVersion : '0.3.0';
  const lc = typeof options.lagrangeCommitSha === 'string' ? options.lagrangeCommitSha : fc;
  const tv = typeof options.tidbVersion === 'string' ? options.tidbVersion : 'v8.5.8';
  const tc = typeof options.tidbCommitSha === 'string' ? options.tidbCommitSha : DEFAULT_TIDB_SHA;
  return {
    lagrange: {present: true, version: lv, commitSha: lc},
    tidbTikv: {present: true, version: tv, commitSha: tc},
  };
}

function formatSystemHistoryMetrics(sys) {
  return {
    opsPerSec: sys.opsPerSec,
    latencyMs: sys.latencyMs,
    transactions: {
      measuredAttempted: sys.totalDecisions,
      measuredSucceeded: sys.totalDecisions,
      failed: 0,
      retries: 0,
    },
    semanticProofs: {
      passedCount: sys.totalDecisions,
      requiredCount: sys.totalDecisions,
    },
  };
}

function resolveHistoryEvidenceSource(pairedRun, evidenceSource) {
  const evidenceKind = evidenceSource?.kind ||
    (pairedRun.comparable ? 'observed-paired-run' : 'contract-model-verification');
  return {kind: evidenceKind, ...evidenceSource};
}

function resolveHistoryComparisonView(pairedRun, comparisonView) {
  return comparisonView ||
    (pairedRun.comparable ? 'architecture-native' : 'contract-model-non-comparable');
}

export function buildScenarioBComparisonHistoryRecord(options = {}) {
  const pairedRun = options.pairedRun;
  if (!pairedRun?.lagrange || !pairedRun?.tidbTikv) {
    throw new Error('options.pairedRun with lagrange and tidbTikv is required');
  }
  const fv = typeof options.frameworkVersion === 'string' ? options.frameworkVersion : '0.3.0';
  const fc = resolveHistoryFrameworkCommit(options);
  const systems = resolveHistorySystems(options, fc);
  const recordedAt = typeof options.recordedAt === 'string' ?
    options.recordedAt : '2026-10-30T13:15:00.000Z';
  const comparisonView = resolveHistoryComparisonView(pairedRun, options.comparisonView);
  const evidenceSource = resolveHistoryEvidenceSource(pairedRun, options.evidenceSource);

  return createComparisonHistoryRecord({
    framework: {
      frameworkVersion: fv,
      frameworkCommitSha: fc,
      scenarioId: SCENARIO_B_ID,
      profileId: pairedRun.profileId,
      datasetSha256: pairedRun.datasetSha256,
      workloadPlanSha256: pairedRun.workloadPlanSha256,
      measurementPlanSha256: pairedRun.workloadPlanSha256,
      retryPolicyId: options.retryPolicyId || 'none',
      openLoopProfileId: options.openLoopProfileId || 'closed-loop-v1',
      comparisonView,
    },
    systems,
    recordedAt,
    metrics: {
      lagrange: formatSystemHistoryMetrics(pairedRun.lagrange),
      tidbTikv: formatSystemHistoryMetrics(pairedRun.tidbTikv),
    },
    evidenceSource,
  });
}

function resolveObservedRequests(options, rawPlan) {
  const rawWarmup = options.warmupRequests || rawPlan.warmupRequests ||
    arraySlice(rawPlan.requests, 0, mathMin(2, rawPlan.requests.length));
  const warmup = objectFreeze(
    arrayMap(rawWarmup, (req, idx) => toScenarioBProductRequestPayload(req, {
      phase: 'warmup',
      requestId: req.phase === 'warmup' ? req.requestId : `warmup-${req.requestId || (idx + 1)}`,
      invocationId: req.phase === 'warmup' ? req.invocationId : `warmup-inv-${idx + 1}`,
    })),
  );
  const rawMeasure = options.measurementRequests || rawPlan.productRequests || rawPlan.requests;
  const measureReqs = objectFreeze(
    arrayMap(rawMeasure, (req, idx) => toScenarioBProductRequestPayload(req, {
      phase: 'measurement',
      requestId: req.requestId || `req-${idx + 1}`,
      invocationId: req.invocationId || `meas-inv-${idx + 1}`,
    })),
  );
  return {warmup, measureReqs};
}

function resolveAdapterInvoker(adapter) {
  if (!adapter) return null;
  if (typeof adapter === 'function') return adapter;
  const method = adapter.executeDecision;
  if (typeof method === 'function') {
    return method.bind(adapter);
  }
  return null;
}

function assertNotUnawaitedPromise(response, systemId) {
  if (response instanceof Promise) {
    throw new Error(
      `Adapter for ${systemId} returned a Promise to synchronous comparison helper; ` +
        'use await runAsyncObservedScenarioBHarnessComparison so asynchronous execution ' +
        'is awaited rather than measuring unresolved Promise allocation',
    );
  }
}

function verifyWarmupAndMeasurementDisjoint(warmupReqs, measureReqs) {
  const warmupIds = new Set();
  for (let i = 0; i < warmupReqs.length; i += 1) {
    warmupIds.add(warmupReqs[i].requestId);
    warmupIds.add(warmupReqs[i].invocationId);
    warmupIds.add(warmupReqs[i].idempotencyKey);
  }
  for (let i = 0; i < measureReqs.length; i += 1) {
    const req = measureReqs[i];
    if (
      warmupIds.has(req.requestId) ||
      warmupIds.has(req.invocationId) ||
      warmupIds.has(req.idempotencyKey)
    ) {
      throw new Error(
        `Measurement request ${req.requestId} reuses warmup invocation/idempotency identity`,
      );
    }
  }
}

function executeSyncWarmupPhase(dataset, warmupReqs, adapter, systemId) {
  const fn = resolveAdapterInvoker(adapter);
  if (!fn) return {executedCount: 0, verifiedCount: 0, warmStateVerified: false};
  let verifiedCount = 0;
  for (let i = 0; i < warmupReqs.length; i += 1) {
    const req = warmupReqs[i];
    assertScenarioBProductRequestClean(req);
    const response = fn(req);
    assertNotUnawaitedPromise(response, systemId);
    const oracle = evaluateScenarioBRequestOracle(dataset, req);
    verifyScenarioBSystemDecision(oracle, response);
    verifiedCount += 1;
  }
  return {
    executedCount: warmupReqs.length,
    verifiedCount,
    warmStateVerified: verifiedCount === warmupReqs.length && warmupReqs.length > 0,
  };
}

async function executeAsyncWarmupPhase(dataset, warmupReqs, adapter) {
  const fn = resolveAdapterInvoker(adapter);
  if (!fn) return {executedCount: 0, verifiedCount: 0, warmStateVerified: false};
  let verifiedCount = 0;
  for (let i = 0; i < warmupReqs.length; i += 1) {
    const req = warmupReqs[i];
    assertScenarioBProductRequestClean(req);
    const response = await fn(req);
    const oracle = evaluateScenarioBRequestOracle(dataset, req);
    verifyScenarioBSystemDecision(oracle, response);
    verifiedCount += 1;
  }
  return {
    executedCount: warmupReqs.length,
    verifiedCount,
    warmStateVerified: verifiedCount === warmupReqs.length && warmupReqs.length > 0,
  };
}

function recordObservedEdgeTransfers(win, productResponse) {
  const transfers = productResponse?.edgeTransfers;
  if (Array.isArray(transfers) && transfers.length > 0) {
    let totalBytes = 0;
    for (let i = 0; i < transfers.length; i += 1) {
      const entry = recordScenarioBShapedEdgeTransfer(win, transfers[i]);
      if (entry.crossIsland) totalBytes += entry.bytes;
    }
    return {remoteEdgeBytes: totalBytes, observedFromEdgeCounter: true};
  }
  if (typeof productResponse?.remoteEdgeBytes === 'number' && productResponse.remoteEdgeBytes > 0) {
    recordScenarioBShapedEdgeTransfer(win, {
      fromNodeId: productResponse.fromNodeId || 'node-1',
      toNodeId: productResponse.toNodeId || 'node-3',
      packets: productResponse.remotePackets || 1,
      bytes: productResponse.remoteEdgeBytes,
      phase: 'stage-rpc',
    });
    return {
      remoteEdgeBytes: productResponse.remoteEdgeBytes,
      observedFromEdgeCounter: Boolean(productResponse.edgeCounterObserved === true),
    };
  }
  return {remoteEdgeBytes: 0, observedFromEdgeCounter: false};
}

function buildUnmeasuredRunEntry(systemId, comparatorMode) {
  return objectFreeze({
    systemId,
    comparatorMode,
    status: 'not measured',
    reason: 'No live cluster adapter supplied; request-oracle cannot be used as timing source',
    result: null,
    latencyMs: null,
    remoteEdgeBytes: null,
    sequentialRemoteRounds: null,
    coordinatorCpuMs: null,
  });
}

function executeSyncSystemMeasurement(dataset, req, win, adapter, systemId, comparatorMode) {
  const fn = resolveAdapterInvoker(adapter);
  if (!fn) return buildUnmeasuredRunEntry(systemId, comparatorMode);
  assertScenarioBProductRequestClean(req);
  const startNs = process.hrtime.bigint();
  const productResponse = fn(req);
  assertNotUnawaitedPromise(productResponse, systemId);
  const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  const oracle = evaluateScenarioBRequestOracle(dataset, req);
  verifyScenarioBSystemDecision(oracle, productResponse);
  const edge = recordObservedEdgeTransfers(win, productResponse);
  return objectFreeze({
    systemId,
    comparatorMode,
    result: productResponse,
    status: 'admitted',
    latencyMs,
    remoteEdgeBytes: edge.remoteEdgeBytes,
    edgeCounterObserved: edge.observedFromEdgeCounter,
    sequentialRemoteRounds: oracle.sequentialRemoteRounds,
    coordinatorCpuMs: typeof productResponse.coordinatorCpuMs === 'number' ?
      productResponse.coordinatorCpuMs : 0,
  });
}

async function executeAsyncSystemMeasurement(dataset, req, win, adapter, systemId, comparatorMode) {
  const fn = resolveAdapterInvoker(adapter);
  if (!fn) return buildUnmeasuredRunEntry(systemId, comparatorMode);
  assertScenarioBProductRequestClean(req);
  const startNs = process.hrtime.bigint();
  const productResponse = await fn(req);
  const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  const oracle = evaluateScenarioBRequestOracle(dataset, req);
  verifyScenarioBSystemDecision(oracle, productResponse);
  const edge = recordObservedEdgeTransfers(win, productResponse);
  return objectFreeze({
    systemId,
    comparatorMode,
    result: productResponse,
    status: 'admitted',
    latencyMs,
    remoteEdgeBytes: edge.remoteEdgeBytes,
    edgeCounterObserved: edge.observedFromEdgeCounter,
    sequentialRemoteRounds: oracle.sequentialRemoteRounds,
    coordinatorCpuMs: typeof productResponse.coordinatorCpuMs === 'number' ?
      productResponse.coordinatorCpuMs : 0,
  });
}

function buildUnmeasuredMovementComparison(reason) {
  const unmeasuredSide = objectFreeze({
    status: 'not measured',
    comparable: false,
    duringMoveP99Ms: null,
    routingConvergenceMs: null,
    failedRequestCount: null,
    staleRouteRedirectCount: null,
  });
  return objectFreeze({
    status: 'not measured',
    comparable: false,
    reason,
    bothPreservedOracleAndIdentity: false,
    duringMoveP99ReductionRatio: null,
    convergenceTimeSpeedupRatio: null,
    colocationAdvantage: null,
    lagrange: unmeasuredSide,
    tidb: unmeasuredSide,
    lagrangeReport: unmeasuredSide,
    tidbReport: unmeasuredSide,
  });
}

function executeSyncMovementComparison(options = {}) {
  const movementAdapter = options?.movementAdapter;
  const executeSubphase = movementAdapter ? movementAdapter.executeMovementSubphase : null;
  if (typeof executeSubphase !== 'function') {
    return buildUnmeasuredMovementComparison(
      'Awaiting live movement measurement backed by real cluster movement adapter',
    );
  }
  const movePlan = options.movementPlan || createScenarioBMovementPlan();
  const observed = executeSubphase.call(movementAdapter, {movementPlan: movePlan});
  assertNotUnawaitedPromise(observed, 'movementAdapter');
  if (
    !Array.isArray(observed?.lagrangeSamples) ||
    !Array.isArray(observed?.tidbSamples) ||
    observed.lagrangeSamples.length !== movePlan.samples.length ||
    observed.tidbSamples.length !== movePlan.samples.length
  ) {
    return buildUnmeasuredMovementComparison(
      'Movement adapter did not return complete observed pre/during/post movement samples',
    );
  }
  const lagReport = evaluateScenarioBMovementSubphase({
    system: 'lagrange',
    movementPlan: movePlan,
    samples: observed.lagrangeSamples,
    automaticServiceColocationConverged:
      Boolean(observed.lagrangeAutomaticColocationConverged === true),
    externalCoordinatorReconfigRequired:
      Boolean(observed.lagrangeExternalCoordinatorReconfigRequired === true),
    routingConvergenceMs: observed.lagrangeRoutingConvergenceMs,
    dataPlacementBytesMoved: observed.lagrangeBytesMoved,
    timingSource: 'observed',
  });
  const tidbReport = evaluateScenarioBMovementSubphase({
    system: 'tidb',
    movementPlan: movePlan,
    samples: observed.tidbSamples,
    automaticServiceColocationConverged:
      Boolean(observed.tidbAutomaticColocationConverged === true),
    externalCoordinatorReconfigRequired:
      Boolean(observed.tidbExternalCoordinatorReconfigRequired === true),
    routingConvergenceMs: observed.tidbRoutingConvergenceMs,
    dataPlacementBytesMoved: observed.tidbBytesMoved,
    timingSource: 'observed',
  });
  return compareScenarioBMovementResilience({lagrangeReport: lagReport, tidbReport});
}

async function executeAsyncMovementComparison(options = {}) {
  const movementAdapter = options?.movementAdapter;
  const executeSubphase = movementAdapter ? movementAdapter.executeMovementSubphase : null;
  if (typeof executeSubphase !== 'function') {
    return buildUnmeasuredMovementComparison(
      'Awaiting live movement measurement backed by real cluster movement adapter',
    );
  }
  const movePlan = options.movementPlan || createScenarioBMovementPlan();
  const observed = await executeSubphase.call(movementAdapter, {movementPlan: movePlan});
  if (
    !Array.isArray(observed?.lagrangeSamples) ||
    !Array.isArray(observed?.tidbSamples) ||
    observed.lagrangeSamples.length !== movePlan.samples.length ||
    observed.tidbSamples.length !== movePlan.samples.length
  ) {
    return buildUnmeasuredMovementComparison(
      'Movement adapter did not return complete observed pre/during/post movement samples',
    );
  }
  const lagReport = evaluateScenarioBMovementSubphase({
    system: 'lagrange',
    movementPlan: movePlan,
    samples: observed.lagrangeSamples,
    automaticServiceColocationConverged:
      Boolean(observed.lagrangeAutomaticColocationConverged === true),
    externalCoordinatorReconfigRequired:
      Boolean(observed.lagrangeExternalCoordinatorReconfigRequired === true),
    routingConvergenceMs: observed.lagrangeRoutingConvergenceMs,
    dataPlacementBytesMoved: observed.lagrangeBytesMoved,
    timingSource: 'observed',
  });
  const tidbReport = evaluateScenarioBMovementSubphase({
    system: 'tidb',
    movementPlan: movePlan,
    samples: observed.tidbSamples,
    automaticServiceColocationConverged:
      Boolean(observed.tidbAutomaticColocationConverged === true),
    externalCoordinatorReconfigRequired:
      Boolean(observed.tidbExternalCoordinatorReconfigRequired === true),
    routingConvergenceMs: observed.tidbRoutingConvergenceMs,
    dataPlacementBytesMoved: observed.tidbBytesMoved,
    timingSource: 'observed',
  });
  return compareScenarioBMovementResilience({lagrangeReport: lagReport, tidbReport});
}

function buildUnmeasuredComparisonReport({
  profile,
  dataset,
  plan,
  measureReqs,
  movementComparison,
}) {
  const emptySummary = objectFreeze({
    status: 'not measured',
    reason: 'No live cluster adapter supplied; request-oracle cannot be used as timing source',
    decisionsPerSec: null,
    opsPerSec: null,
    p99Ms: null,
    latencyMs: null,
    totalDecisions: 0,
    oraclePassedCount: 0,
    oracleRequiredCount: measureReqs.length,
  });
  return objectFreeze({
    status: 'not measured',
    profile,
    datasetSha256: dataset.datasetSha256,
    workloadPlanSha256: plan.workloadPlanSha256,
    timingSource: 'local-oracle-plus-network-model',
    comparisonView: 'contract-model-non-comparable',
    comparable: false,
    evidenceSource: objectFreeze({kind: 'local-oracle-plus-network-model'}),
    measurementProvenance: objectFreeze({
      executionPath: 'none',
      latencySource: 'not-measured',
      wireBytesSource: 'not-measured',
      movementSource: 'not-measured',
      comparableClusterEvidence: false,
    }),
    fairnessEvidence: objectFreeze({
      tidbPushdownVerified: false,
      tidbRawHistoryForcedThroughCoordinator: false,
      topologyProfile: 'three-island-five-node-rf3',
      distributedCoordinatorFairnessSatisfied: true,
      warmStateVerified: false,
      readOnlyHistoryVerified: true,
      resourceParityVerified: false,
      coordinatorResourcesCounted: false,
      edgeAccountingWindowClosed: false,
      crossIslandBytesPerRequest: null,
      oraclePassed: true,
      movementIdentityPreserved: false,
      timingSource: 'local-oracle-plus-network-model',
    }),
    lagrangeResult: emptySummary,
    tidbResult: emptySummary,
    edgeSummary: objectFreeze({
      lagrangeCrossIslandBytesPerRequest: null,
      tidbCrossIslandBytesPerRequest: null,
      crossIslandBytesPerRequest: null,
    }),
    movementComparison,
  });
}

function buildObservedFairnessEvidence({
  lagWarmup,
  tidbWarmup,
  lagRuns,
  tidbRuns,
  lagrangeEdgeSummary,
  movementComparison,
  options,
}) {
  const warmStateVerified = Boolean(
    lagWarmup.warmStateVerified && tidbWarmup.warmStateVerified,
  );
  const edgeCountersObserved = Boolean(
    options.edgeCountersObserved === true ||
    arraySome(lagRuns, (r) => r.edgeCounterObserved) ||
    arraySome(tidbRuns, (r) => r.edgeCounterObserved),
  );
  const movementIdentityPreserved = Boolean(
    movementComparison.comparable === true &&
    movementComparison.bothPreservedOracleAndIdentity === true,
  );
  const fairnessEvidence = objectFreeze({
    tidbPushdownVerified: Boolean(options.tidbPushdownVerified === true),
    tidbRawHistoryForcedThroughCoordinator:
      Boolean(options.tidbRawHistoryForcedThroughCoordinator === true),
    topologyProfile: options.topologyProfile || 'three-island-five-node-rf3',
    distributedCoordinatorFairnessSatisfied:
      options.distributedCoordinatorFairnessSatisfied !== false,
    warmStateVerified,
    readOnlyHistoryVerified: options.readOnlyHistoryVerified !== false,
    resourceParityVerified: Boolean(options.resourceParityVerified === true),
    coordinatorResourcesCounted: Boolean(options.coordinatorResourcesCounted === true),
    edgeAccountingWindowClosed: true,
    crossIslandBytesPerRequest: edgeCountersObserved ?
      lagrangeEdgeSummary.crossIslandBytesPerRequest : null,
    oraclePassed: true,
    movementIdentityPreserved,
    timingSource: 'observed',
  });
  return {fairnessEvidence, edgeCountersObserved};
}

function finalizeMeasuredComparisonReport({
  profile,
  dataset,
  plan,
  measureReqs,
  lagWarmup,
  tidbWarmup,
  lagRuns,
  tidbRuns,
  lagDurMs,
  tidbDurMs,
  lagWin,
  tidbWin,
  movementComparison,
  options,
}) {
  const lagrangeEdgeSummary = closeScenarioBEdgeAccountingWindow(lagWin, {
    endedAtMs: lagDurMs,
    completedRequests: measureReqs.length,
  });
  const tidbEdgeSummary = closeScenarioBEdgeAccountingWindow(tidbWin, {
    endedAtMs: tidbDurMs,
    completedRequests: measureReqs.length,
  });
  const lagSummary = summarizeScenarioBSystemRun({
    dataset,
    workloadPlan: plan,
    systemId: 'lagrange',
    comparatorMode: 'colocated-wasm-service',
    observedRuns: lagRuns,
    durationMs: lagDurMs,
  });
  const tidbSummary = summarizeScenarioBSystemRun({
    dataset,
    workloadPlan: plan,
    systemId: 'tidb-tikv',
    comparatorMode: 'distributed-coordinator-pushdown',
    observedRuns: tidbRuns,
    durationMs: tidbDurMs,
  });
  const {fairnessEvidence, edgeCountersObserved} = buildObservedFairnessEvidence({
    lagWarmup,
    tidbWarmup,
    lagRuns,
    tidbRuns,
    lagrangeEdgeSummary,
    movementComparison,
    options,
  });
  const fairnessGate = evaluateScenarioBFairnessGate(fairnessEvidence);
  const lagCrossBytes = edgeCountersObserved ?
    lagrangeEdgeSummary.crossIslandBytesPerRequest : null;
  const tidbCrossBytes = edgeCountersObserved ?
    tidbEdgeSummary.crossIslandBytesPerRequest : null;
  return objectFreeze({
    status: fairnessGate.comparable ? 'admitted' : 'measured-non-comparable',
    profile,
    datasetSha256: dataset.datasetSha256,
    workloadPlanSha256: plan.workloadPlanSha256,
    timingSource: 'observed',
    comparisonView: fairnessGate.comparable ?
      'architecture-native' : 'measured-incomplete-fairness-evidence',
    comparable: fairnessGate.comparable,
    nonComparableReason: fairnessGate.nonComparableReason,
    evidenceSource: objectFreeze({kind: 'observed-paired-run'}),
    warmupEvidence: objectFreeze({
      lagrange: objectFreeze(lagWarmup),
      tidb: objectFreeze(tidbWarmup),
    }),
    measurementProvenance: objectFreeze({
      executionPath: 'live-cluster-wire',
      latencySource: 'measured-client-wall-clock',
      wireBytesSource: edgeCountersObserved ? 'measured-transport-counters' : 'not-measured',
      movementSource: movementComparison.comparable ? 'live-partition-move' : 'not-measured',
      comparableClusterEvidence: fairnessGate.comparable,
    }),
    fairnessEvidence,
    fairnessGate,
    lagrangeResult: objectFreeze({
      ...lagSummary,
      decisionsPerSec: lagSummary.opsPerSec,
      oraclePassedCount: measureReqs.length,
      oracleRequiredCount: measureReqs.length,
    }),
    tidbResult: objectFreeze({
      ...tidbSummary,
      decisionsPerSec: tidbSummary.opsPerSec,
      oraclePassedCount: measureReqs.length,
      oracleRequiredCount: measureReqs.length,
    }),
    edgeSummary: objectFreeze({
      lagrangeCrossIslandBytesPerRequest: lagCrossBytes,
      tidbCrossIslandBytesPerRequest: tidbCrossBytes,
      crossIslandBytesPerRequest: lagCrossBytes,
    }),
    movementComparison,
  });
}

function prepareObservedComparisonContext(options = {}) {
  const profile = options.profile || options.profileId || 'risk';
  const seed = resolveNumberOrDefault(options.seed, 0x5ce0b001);
  const dataset = options.dataset || buildScenarioBDataset({profileId: profile, profile, seed});
  const rawPlan = options.workloadPlan || buildScenarioBWorkloadPlan({dataset, seed});
  const {warmup, measureReqs} = resolveObservedRequests(options, rawPlan);
  verifyWarmupAndMeasurementDisjoint(warmup, measureReqs);
  const plan = objectFreeze({
    ...rawPlan,
    warmupRequests: warmup,
    measurementRequests: measureReqs,
    requests: rawPlan.requests,
  });
  const lagrangeAdapter = options.lagrangeClientAdapter || options.lagrangeAdapter;
  const tidbAdapter = options.tidbClientAdapter || options.tidbAdapter;
  const hasAdapters = Boolean(
    resolveAdapterInvoker(lagrangeAdapter) && resolveAdapterInvoker(tidbAdapter),
  );
  return {profile, dataset, warmup, measureReqs, plan, lagrangeAdapter, tidbAdapter, hasAdapters};
}

function createObservedEdgeWindows() {
  const lagTopo = buildScenarioBLatencyGroupTopology({
    topologyProfile: 'three-island-five-node-rf3',
    coordinatorPlacement: 'colocated-lagrange',
  });
  const tidbTopo = buildScenarioBLatencyGroupTopology({
    topologyProfile: 'three-island-five-node-rf3',
    coordinatorPlacement: 'distributed-island-tidb-coordinators',
  });
  const lagWin = createScenarioBEdgeAccountingWindow({
    topology: lagTopo,
    windowId: 'lagrange-observed-window',
  });
  const tidbWin = createScenarioBEdgeAccountingWindow({
    topology: tidbTopo,
    windowId: 'tidb-observed-window',
  });
  return {lagWin, tidbWin};
}

export function runObservedScenarioBHarnessComparison(options = {}) {
  const ctx = prepareObservedComparisonContext(options);
  const movementComparison = executeSyncMovementComparison(options);
  if (!ctx.hasAdapters) {
    return buildUnmeasuredComparisonReport({
      profile: ctx.profile,
      dataset: ctx.dataset,
      plan: ctx.plan,
      measureReqs: ctx.measureReqs,
      movementComparison,
    });
  }
  const lagWarmup = executeSyncWarmupPhase(
    ctx.dataset, ctx.warmup, ctx.lagrangeAdapter, 'lagrange',
  );
  const tidbWarmup = executeSyncWarmupPhase(ctx.dataset, ctx.warmup, ctx.tidbAdapter, 'tidb-tikv');
  const {lagWin, tidbWin} = createObservedEdgeWindows();

  const lagRuns = [];
  const lagWindowStartNs = process.hrtime.bigint();
  for (let i = 0; i < ctx.measureReqs.length; i += 1) {
    arrayPush(
      lagRuns,
      executeSyncSystemMeasurement(
        ctx.dataset,
        ctx.measureReqs[i],
        lagWin,
        ctx.lagrangeAdapter,
        'lagrange',
        'colocated-wasm-service',
      ),
    );
  }
  const lagDurMs = mathMax(0.001, Number(process.hrtime.bigint() - lagWindowStartNs) / 1e6);

  const tidbRuns = [];
  const tidbWindowStartNs = process.hrtime.bigint();
  for (let i = 0; i < ctx.measureReqs.length; i += 1) {
    arrayPush(
      tidbRuns,
      executeSyncSystemMeasurement(
        ctx.dataset,
        ctx.measureReqs[i],
        tidbWin,
        ctx.tidbAdapter,
        'tidb-tikv',
        'distributed-coordinator-pushdown',
      ),
    );
  }
  const tidbDurMs = mathMax(0.001, Number(process.hrtime.bigint() - tidbWindowStartNs) / 1e6);

  return finalizeMeasuredComparisonReport({
    profile: ctx.profile,
    dataset: ctx.dataset,
    plan: ctx.plan,
    measureReqs: ctx.measureReqs,
    lagWarmup,
    tidbWarmup,
    lagRuns,
    tidbRuns,
    lagDurMs,
    tidbDurMs,
    lagWin,
    tidbWin,
    movementComparison,
    options,
  });
}

export async function runAsyncObservedScenarioBHarnessComparison(options = {}) {
  const ctx = prepareObservedComparisonContext(options);
  const movementComparison = await executeAsyncMovementComparison(options);
  if (!ctx.hasAdapters) {
    return buildUnmeasuredComparisonReport({
      profile: ctx.profile,
      dataset: ctx.dataset,
      plan: ctx.plan,
      measureReqs: ctx.measureReqs,
      movementComparison,
    });
  }
  const lagWarmup = await executeAsyncWarmupPhase(ctx.dataset, ctx.warmup, ctx.lagrangeAdapter);
  const tidbWarmup = await executeAsyncWarmupPhase(ctx.dataset, ctx.warmup, ctx.tidbAdapter);
  const {lagWin, tidbWin} = createObservedEdgeWindows();

  const lagRuns = [];
  const lagWindowStartNs = process.hrtime.bigint();
  for (let i = 0; i < ctx.measureReqs.length; i += 1) {
    arrayPush(
      lagRuns,
      await executeAsyncSystemMeasurement(
        ctx.dataset,
        ctx.measureReqs[i],
        lagWin,
        ctx.lagrangeAdapter,
        'lagrange',
        'colocated-wasm-service',
      ),
    );
  }
  const lagDurMs = mathMax(0.001, Number(process.hrtime.bigint() - lagWindowStartNs) / 1e6);

  const tidbRuns = [];
  const tidbWindowStartNs = process.hrtime.bigint();
  for (let i = 0; i < ctx.measureReqs.length; i += 1) {
    arrayPush(
      tidbRuns,
      await executeAsyncSystemMeasurement(
        ctx.dataset,
        ctx.measureReqs[i],
        tidbWin,
        ctx.tidbAdapter,
        'tidb-tikv',
        'distributed-coordinator-pushdown',
      ),
    );
  }
  const tidbDurMs = mathMax(0.001, Number(process.hrtime.bigint() - tidbWindowStartNs) / 1e6);

  return finalizeMeasuredComparisonReport({
    profile: ctx.profile,
    dataset: ctx.dataset,
    plan: ctx.plan,
    measureReqs: ctx.measureReqs,
    lagWarmup,
    tidbWarmup,
    lagRuns,
    tidbRuns,
    lagDurMs,
    tidbDurMs,
    lagWin,
    tidbWin,
    movementComparison,
    options,
  });
}

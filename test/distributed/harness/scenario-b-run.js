/**
 * Scenario B (`tidb-distributed-risk-decision`) run owner.
 */
import {loadMysql2Promise} from '../reference-client/native-clients.js';
import {createPgWireClient} from '../reference-client/pg-wire-client.js';
import {QUERY_DEFAULTS} from '../../../src/query/query-constants.js';
import {
  UNKNOWN_OUTCOME_REDELIVERY_MAX_DELAY_MS,
} from '../../../src/query/query-executor-unknown-outcome.js';
import {
  createBenchmarkConnectionRegistry,
  createBenchmarkOutcomeAdapter,
  createHttpServiceClient,
  createTrackedHttpServiceClientFactory,
  createTrackedMysqlConnectionFactory,
  createTrackedPgClientFactory,
  createTrackedValkeyClientFactory,
  createValkeyRespClient,
} from './benchmark-oltp-attempt-capture.js';
import {
  OPERATION_OUTCOME,
  benchmarkCanonicalDigest,
  classifyBenchmarkAttemptFailure,
  computeExecutedOperationsDigest,
  describePlannedOperationSlice,
} from './benchmark-operation-outcome.js';
import {
  OLTP_DATASET_VERIFICATION_STATUS,
  OLTP_RECONCILIATION_STATUS,
} from './benchmark-oltp-state-reconciliation.js';
import {BENCHMARK_RUN_STATUS} from './benchmark-scenario-a-run.js';
import {
  DEFAULT_SCENARIO_B_CAPACITY_WORKLOAD,
  DEFAULT_SCENARIO_B_SMOKE_WORKLOAD,
  BENCHMARK_PROFILE_CLASS,
} from './benchmark-workload-dispatch.js';
import {
  OLTP_OPEN_LOOP_PROFILE,
  buildUnissuedOpenLoopRecords,
  runOpenLoopOltpStep,
} from './oltp-open-loop-step-owner.js';
import {
  OLTP_PAIRED_RETRY_POLICY,
  resolvePairedOltpRetryDelayMs,
} from './oltp-paired-retry-owner.js';
import {
  arrayEvery,
  arrayFilter,
  arrayIncludes,
  arrayMap,
  arraySome,
  objectFreeze,
} from './real-product-captured-intrinsics.js';
import {
  SCENARIO_B_PROTOCOL_FAMILY,
  getScenarioBConfiguration,
  isKnownScenarioBTargetId,
} from './scenario-b-configuration-registry.js';
import {
  SCENARIO_B_GRAPH_SHAPE_LADDER,
  buildScenarioBWorkloadPlan,
  createStreamingScenarioBV3Dataset,
  generateScenarioBRiskDataset,
  isScenarioBV3ProfileId,
} from './scenario-b-risk-dataset.js';
import {
  SCENARIO_B_LAYOUT_SETTLE_STATUS,
  awaitSettledScenarioBPartitionLayout,
  captureScenarioBPostWindowTelemetry,
  captureScenarioBPreWindowTelemetry,
} from './scenario-b-call-cell-telemetry.js';
import {
  SCENARIO_B_MAX_DECISION_BYTES,
  evaluateScenarioBRequestOracle,
  verifyScenarioBDecisionResult,
} from './scenario-b-risk-oracle.js';
import {
  computeExpectedDatasetVerification,
  createScenarioBTargetAdapter,
} from './scenario-b-workload-adapters.js';

const THOUSAND = 1000;
const STATEMENTS_AWAITED_PER_ATTEMPT = 4;

const SCENARIO_B_SEMANTIC_PROFILE = objectFreeze({
  id: 'scenario-b-risk-decision-semantic-v1',
  scenarioId: 'tidb-distributed-risk-decision',
  readOnlyHistories: true,
  maxDecisionBytes: SCENARIO_B_MAX_DECISION_BYTES,
  retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id,
  openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id,
});

const SCENARIO_B_SEMANTIC_PROFILE_DIGEST =
  benchmarkCanonicalDigest(SCENARIO_B_SEMANTIC_PROFILE).slice(7);

let mysqlModule = null;
function defaultPgClient(options) {
  return createPgWireClient(options);
}

function defaultMysqlConnection(options) {
  return mysqlModule.createConnection(options);
}

async function ensureDefaultDrivers(drivers = {}, isMysql = false) {
  if (isMysql && !drivers.createMysqlConnection && !mysqlModule) {
    mysqlModule = await loadMysql2Promise();
  }
  return drivers;
}

function deriveRunWatchdog(scheduledMs) {
  const perAttemptMs = STATEMENTS_AWAITED_PER_ATTEMPT * QUERY_DEFAULTS.QUERY_TIMEOUT_MS +
    UNKNOWN_OUTCOME_REDELIVERY_MAX_DELAY_MS;
  const attempts = OLTP_PAIRED_RETRY_POLICY.maxRetries + 1;
  let retryBackoffMs = 0;
  for (let retry = 1; retry <= OLTP_PAIRED_RETRY_POLICY.maxRetries; retry += 1) {
    retryBackoffMs += resolvePairedOltpRetryDelayMs(retry);
  }
  const ladderMs = attempts * perAttemptMs + retryBackoffMs;
  return objectFreeze({
    boundMs: scheduledMs + ladderMs,
    derivation: objectFreeze({
      scheduledMs, engineQueryTimeoutMs: QUERY_DEFAULTS.QUERY_TIMEOUT_MS,
      unknownOutcomeRedeliveryMaxDelayMs: UNKNOWN_OUTCOME_REDELIVERY_MAX_DELAY_MS,
      statementsAwaitedPerAttempt: STATEMENTS_AWAITED_PER_ATTEMPT,
      attemptsPerRequest: attempts, retryBackoffMs, ladderMsAfterLastIntendedIssue: ladderMs,
      rule: 'bound = scheduledMs + attempts * (4 * queryTimeout + maxRedeliveryDelay) + ' +
        'sum(retry backoff)',
    }),
  });
}

function resolveScenarioBTargetShape(workload, subkind) {
  if (typeof workload?.targetGraphShape === 'string' && workload.targetGraphShape !== '') {
    if (arrayIncludes(SCENARIO_B_GRAPH_SHAPE_LADDER, subkind)) return subkind;
    return workload.targetGraphShape;
  }
  return arrayIncludes(SCENARIO_B_GRAPH_SHAPE_LADDER, subkind) ? subkind : 'aggregate-mix';
}

function resolveScenarioBProfileId(workload, subkind) {
  if (subkind === 'heavy-working-set') return 'heavy-working-set';
  if (typeof workload?.profileId === 'string' && workload.profileId !== '') {
    return workload.profileId;
  }
  return subkind === 'smoke' ? 'smoke' : 'risk';
}

function normalizeScenarioBWorkload(rawWorkload = {}, subkind = 'main') {
  const defaults = subkind === 'smoke' ?
    DEFAULT_SCENARIO_B_SMOKE_WORKLOAD : DEFAULT_SCENARIO_B_CAPACITY_WORKLOAD;
  const profileId = resolveScenarioBProfileId(rawWorkload, subkind);
  const seed = Number.isInteger(rawWorkload.seed) ? rawWorkload.seed : defaults.seed;
  const workers = Number.isInteger(rawWorkload.workers) && rawWorkload.workers >= 1 ?
    rawWorkload.workers : defaults.workers;
  const warmupOperationsPerWorker = Number.isInteger(rawWorkload.warmupOperationsPerWorker) &&
    rawWorkload.warmupOperationsPerWorker >= 0 ?
    rawWorkload.warmupOperationsPerWorker : defaults.warmupOperationsPerWorker;
  const measurementOperationsPerWorker =
    Number.isInteger(rawWorkload.measurementOperationsPerWorker) &&
    rawWorkload.measurementOperationsPerWorker >= 1 ?
      rawWorkload.measurementOperationsPerWorker : defaults.measurementOperationsPerWorker;
  const targetGraphShape = resolveScenarioBTargetShape(rawWorkload, subkind);
  return objectFreeze({
    profileId, seed, workers,
    warmupOperationsPerWorker, measurementOperationsPerWorker, targetGraphShape,
  });
}

function buildOpenLoopOperations(requests, phase, expectations) {
  const byWorkerSeq = new Map();
  return objectFreeze(arrayMap(requests, (req) => {
    const workerId = req.workerId || 1;
    const seq = (byWorkerSeq.get(workerId) || 0) + 1;
    byWorkerSeq.set(workerId, seq);
    const kind = expectations?.[req.requestId]?.expectedGraphShape || 'risk-decision';
    const v1Entities = req.merchantId !== undefined ? {
      merchantId: req.merchantId, deviceId: req.deviceId, relatedAccountId: req.relatedAccountId,
    } : {};
    const v2Meta = req.workloadVersion ? {
      profileId: req.profileId, workloadVersion: req.workloadVersion,
    } : {};
    return objectFreeze({
      phase, workerId, sequence: seq, kind,
      requestId: req.requestId, invocationId: req.invocationId,
      idempotencyKey: req.idempotencyKey, accountId: req.accountId,
      ...v1Entities, ...v2Meta, amountCents: req.amountCents,
    });
  }));
}

function describeScenarioBWorkloadIdentity(rawWorkload = {}, subkind = 'main') {
  const normalized = normalizeScenarioBWorkload(rawWorkload, subkind);
  const dataset = isScenarioBV3ProfileId(normalized.profileId) ?
    createStreamingScenarioBV3Dataset({
      profileId: normalized.profileId, seed: normalized.seed,
    }) :
    generateScenarioBRiskDataset({
      profileId: normalized.profileId, seed: normalized.seed,
    });
  const requestCount = normalized.workers * normalized.measurementOperationsPerWorker;
  const warmupCount = normalized.workers * normalized.warmupOperationsPerWorker;
  const workloadPlan = buildScenarioBWorkloadPlan({
    dataset, requestCount, warmupCount,
    workers: normalized.workers, targetGraphShape: normalized.targetGraphShape,
  });
  const measurementOperations = buildOpenLoopOperations(
    workloadPlan.productRequests, 'measurement', workloadPlan.harnessExpectations,
  );
  const warmupOperations = buildOpenLoopOperations(
    workloadPlan.warmupRequests, 'warmup', workloadPlan.warmupExpectations,
  );
  const slice = describePlannedOperationSlice(measurementOperations);
  const warmup = warmupOperations.length === 0 ? {operations: 0, digest: null} : {
    operations: warmupOperations.length,
    digest: describePlannedOperationSlice(warmupOperations).operationSliceDigest,
  };
  return objectFreeze({
    workload: normalized, dataset, workloadPlan,
    measurementOperations, warmupOperations,
    datasetDigest: dataset.datasetSha256,
    workloadPlanDigest: workloadPlan.workloadPlanSha256,
    measurementPlanDigest: workloadPlan.workloadPlanSha256,
    operationSliceDigest: slice.operationSliceDigest,
    plannedOperationCounts: slice.plannedOperationCounts,
    warmup: objectFreeze(warmup),
    semanticProfileId: SCENARIO_B_SEMANTIC_PROFILE.id,
    semanticProfileDigest: SCENARIO_B_SEMANTIC_PROFILE_DIGEST,
  });
}

function buildScenarioBPlanRecord(profile, planInput, identity, offeredRatePerSec) {
  return objectFreeze({
    workloadProfileId: profile.id, publication: profile.publication,
    profileClass: profile.profileClass, workload: identity.workload,
    operationSliceDigest: identity.operationSliceDigest,
    plannedOperationCounts: identity.plannedOperationCounts, warmup: identity.warmup,
    semanticProfileId: identity.semanticProfileId,
    semanticProfileDigest: identity.semanticProfileDigest,
    retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id, openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id,
    datasetDigest: identity.datasetDigest, workloadPlanDigest: identity.workloadPlanDigest,
    measurementPlanDigest: identity.measurementPlanDigest, offeredRatePerSec,
    repetition: planInput.repetition ?? 1, orderIndex: planInput.orderIndex ?? 0,
    sweepPlanDigest: planInput.sweepPlanSha256 ?? null,
  });
}

function resolveTargetIdForAdapter(targetId, system) {
  if (isKnownScenarioBTargetId(targetId)) return targetId;
  if (isKnownScenarioBTargetId(system)) return system;
  throw new Error(
    `Unknown Scenario B targetId "${String(targetId)}" (system "${String(system)}")`,
  );
}

function requireOfferedRate(plan) {
  const rate = plan?.offeredRatePerSec;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('Scenario B run requires plan.offeredRatePerSec > 0');
  }
  return rate;
}

function optionalSetupDetail(source) {
  return typeof source?.detail === 'string' && source.detail.length > 0 ?
    {detail: source.detail} : {};
}
function requireSetupFailure(setupFailure) {
  if (!setupFailure || typeof setupFailure !== 'object' ||
      typeof setupFailure.failureClass !== 'string' ||
      typeof setupFailure.code !== 'string' ||
      typeof setupFailure.message !== 'string') {
    throw new Error('benchmark unopened run requires typed setupFailure');
  }
  return objectFreeze({
    failureClass: setupFailure.failureClass,
    sqlState: setupFailure.sqlState ?? null,
    code: setupFailure.code,
    message: setupFailure.message,
    ...optionalSetupDetail(setupFailure),
  });
}

function buildStoppedScenarioBRun({
  adapterId, planRecord, endpoint, datasetVerification, resetMethod,
  measurementOperations, offeredRatePerSec, runStatus,
  setup = null, warmup = null, registry = null,
}) {
  const unissued = buildUnissuedOpenLoopRecords(measurementOperations, offeredRatePerSec);
  const scheduledMs = (measurementOperations.length * THOUSAND) / offeredRatePerSec;
  const nowIso = new Date().toISOString();
  const emulatedProduct = Boolean(registry?.emulatedProduct === true);
  const driverProvenance = registry?.driverProvenance ?? null;
  return objectFreeze({
    adapterId,
    plan: planRecord,
    deployment: objectFreeze({
      endpoint,
      dataset: objectFreeze({resetMethod, verification: datasetVerification}),
    }),
    measurementProvenance: objectFreeze({
      executionPath: emulatedProduct ? 'emulated-product-fixture' : 'live-product-wire',
      emulatedProduct,
      driverProvenance,
      wireBytesSource: 'not-measured',
      movementSource: 'not-measured',
    }),
    observations: objectFreeze({
      runStatus,
      ...(setup ? {setup} : {}),
      warmup,
      plannedOffered: measurementOperations.length,
      requests: unissued.records,
      accounting: unissued.accounting,
      executedOperationsDigest: computeExecutedOperationsDigest(unissued.records),
      window: objectFreeze({
        scheduledMs, drainMs: 0, drainOverrunMs: 0,
        accountingWindowMs: scheduledMs, startedAt: nowIso, endedAt: nowIso,
      }),
      errorRate: null,
      latency: objectFreeze({count: 0, p50: null, p95: null, p99: null}),
      attemptLatency: objectFreeze({count: 0, p50: null, p95: null, p99: null}),
      maxLatencyMs: null,
    }),
    correctness: objectFreeze({
      semanticGate: null,
      finalState: null,
      finalStateObservation: objectFreeze({status: 'not-observed', reason: runStatus}),
    }),
    cleanup: objectFreeze({closed: true}),
  });
}

function optionalCompiledServiceFields(prov) {
  return {
    ...(prov.preloadMode ? {preloadMode: prov.preloadMode} : {}),
    ...(prov.compiledServiceArtifactDigest ?
      {compiledServiceArtifactDigest: prov.compiledServiceArtifactDigest} : {}),
    ...(prov.compiledServiceManifestDigest ?
      {compiledServiceManifestDigest: prov.compiledServiceManifestDigest} : {}),
    ...(prov.compiledServicePackageId ?
      {compiledServicePackageId: prov.compiledServicePackageId} : {}),
    ...(Array.isArray(prov.servicesInvoked) ?
      {servicesInvoked: prov.servicesInvoked} : {}),
    ...(typeof prov.fanOutMaxInFlight === 'number' ?
      {fanOutMaxInFlight: prov.fanOutMaxInFlight} : {}),
    ...(typeof prov.overlappingExecutionProven === 'boolean' ?
      {overlappingExecutionProven: prov.overlappingExecutionProven} : {}),
  };
}

function resolveEffectDriverProvenance(registry, prov) {
  const emulatedProduct = Boolean(
    registry.emulatedProduct === true || prov.emulatedProduct === true,
  );
  const driverProvenance = registry.driverProvenance ?? prov.driverProvenance ?? null;
  return {
    ...(emulatedProduct ? {emulatedProduct: true} : {}),
    ...(driverProvenance ? {driverProvenance} : {}),
  };
}

function resolveEffectIdentityFields(operation, prov, adapter) {
  return {
    invocationId: prov.invocationId || operation.invocationId,
    idempotencyKey: prov.idempotencyKey || operation.idempotencyKey,
    targetId: prov.targetId ?? adapter.targetId ?? null,
    adapterId: prov.adapterId ?? adapter.adapterId ?? null,
    executionMode: prov.executionMode ?? null,
  };
}

function buildScenarioBEffectSummary(operation, response, adapter, registry) {
  const prov = response.executionProvenance || {};
  const nestedTrace = response.executionMetadata?.nestedTrace ?? null;
  const serializedResponseBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
  return objectFreeze({
    requestId: response.requestId,
    ...resolveEffectIdentityFields(operation, prov, adapter),
    actualGraphShape: response.actualGraphShape,
    decision: response.decision,
    totalScoreBps: response.totalScoreBps,
    stageDigests: response.stageDigests,
    oracleDigest: response.oracleDigest,
    decisionBytes: response.decisionBytes,
    serializedResponseBytes,
    executedProductStatementsCount: Number(prov.executedProductStatementsCount ?? 0),
    concurrencyMode: prov.concurrencyMode || 'unknown',
    fanOutConcurrent: Boolean(prov.fanOutConcurrent === true),
    stageSpans: Array.isArray(prov.stageSpans) ? prov.stageSpans : [],
    preloadVerified: Boolean(prov.preloadVerified === true),
    ...(nestedTrace ? {nestedTrace} : {}),
    ...optionalCompiledServiceFields(prov),
    ...resolveEffectDriverProvenance(registry, prov),
  });
}

function buildOutcomeExecutor(adapter, dataset, registry) {
  return createBenchmarkOutcomeAdapter({
    async executeTransaction(operation) {
      const response = await adapter.executeDecision(operation);
      const oracle = evaluateScenarioBRequestOracle(dataset, operation);
      verifyScenarioBDecisionResult(oracle, response);
      return buildScenarioBEffectSummary(operation, response, adapter, registry);
    },
  }, registry);
}

function resolveRawWorkload(profile, plan) {
  if (profile.ownsWorkload) return profile.workload;
  return plan.workload || profile.workload || DEFAULT_SCENARIO_B_CAPACITY_WORKLOAD;
}

function resolveServiceInvoker(drivers, connection) {
  if (typeof drivers.serviceInvoker === 'function') return drivers.serviceInvoker;
  if (typeof drivers.invokeLagrangeRiskService === 'function') {
    return drivers.invokeLagrangeRiskService;
  }
  if (typeof connection?.serviceInvoker === 'function') return connection.serviceInvoker;
  if (typeof drivers.compiledServiceHarness?.executeDecision === 'function') {
    return (req, callOpts) => drivers.compiledServiceHarness.executeDecision(req, callOpts);
  }
  return null;
}

async function attachLeaderlessPartitionDiagnostics(adapter, settled) {
  const leaderlessIds = settled.placement?.leaderlessPartitionIds;
  if (typeof adapter.observeLeaderlessPartitionDiagnostics !== 'function' ||
      !Array.isArray(leaderlessIds) || leaderlessIds.length === 0) {
    return settled;
  }
  try {
    const leaderlessPartitionDiagnostics =
      await adapter.observeLeaderlessPartitionDiagnostics(leaderlessIds);
    return objectFreeze({...settled, leaderlessPartitionDiagnostics});
  } catch (diagErr) {
    return objectFreeze({
      ...settled,
      leaderlessPartitionDiagnosticsError: String(diagErr?.message || diagErr),
    });
  }
}

async function settlePreMeasurementPartitionLayout({
  adapter, config, identity, resolvedTelemetryNodes, runtime,
  adapterId, planRecord, endpoint, expectedVer, offeredRatePerSec, registry,
}) {
  const partitionPolicies = identity.dataset?.partitionPolicies ||
    identity.dataset?.profileConfig?.partitionPolicies || null;
  if (config.engineFamily !== 'lagrange' || !partitionPolicies ||
      !Array.isArray(resolvedTelemetryNodes) || resolvedTelemetryNodes.length === 0) {
    return {stoppedRun: null, preMeasurementPartitionLayout: null};
  }
  const observeTableTransitions = typeof adapter.observePartitionTransitions === 'function' ?
    () => adapter.observePartitionTransitions() : null;
  const settled = await awaitSettledScenarioBPartitionLayout(resolvedTelemetryNodes, {
    partitionPolicies,
    observeTableTransitions,
    runtime,
  });
  if (settled.status === SCENARIO_B_LAYOUT_SETTLE_STATUS.SETTLED) {
    return {stoppedRun: null, preMeasurementPartitionLayout: settled};
  }
  const detail = await attachLeaderlessPartitionDiagnostics(adapter, settled);
  const setup = objectFreeze({
    failureClass: 'setup_error',
    sqlState: null,
    code: 'SCENARIO_B_PARTITION_LAYOUT_UNSETTLED',
    message: `Scenario B partition layout failed to settle before measurement (${settled.reason})`,
    detail,
  });
  return {
    stoppedRun: buildStoppedScenarioBRun({
      adapterId, planRecord, endpoint, resetMethod: 'created-and-loaded',
      datasetVerification: buildSetupFailedDatasetVerification(expectedVer, setup),
      measurementOperations: identity.measurementOperations,
      offeredRatePerSec, runStatus: BENCHMARK_RUN_STATUS.SETUP_FAILED,
      setup, registry,
    }),
    preMeasurementPartitionLayout: settled,
  };
}

function buildDatasetPrepareFailure(err, expectedVer, params) {
  const classified = classifyBenchmarkAttemptFailure(err, {});
  const setup = objectFreeze({
    failureClass: classified.failureClass,
    sqlState: classified.sqlState ?? null,
    code: err?.code ?? classified.code ?? 'setup_error',
    message: classified.message || String(err?.message || err),
    ...optionalSetupDetail(err),
  });
  return {
    stoppedRun: buildStoppedScenarioBRun({
      adapterId: params.adapterId,
      planRecord: params.planRecord,
      endpoint: params.endpoint,
      resetMethod: 'created-and-loaded',
      datasetVerification: buildSetupFailedDatasetVerification(expectedVer, setup),
      measurementOperations: params.identity.measurementOperations,
      offeredRatePerSec: params.offeredRatePerSec,
      runStatus: BENCHMARK_RUN_STATUS.SETUP_FAILED,
      setup,
      registry: params.registry,
    }),
    verification: null,
    preMeasurementPartitionLayout: null,
  };
}

async function prepareAndVerifyScenarioBDataset({
  adapter, adapterId, config, planRecord, endpoint, expectedVer, identity,
  offeredRatePerSec, registry, resolvedTelemetryNodes, runtime,
}) {
  try {
    await adapter.prepareDataset();
  } catch (err) {
    return buildDatasetPrepareFailure(err, expectedVer, {
      adapterId, planRecord, endpoint, identity, offeredRatePerSec, registry,
    });
  }
  const layout = await settlePreMeasurementPartitionLayout({
    adapter, config, identity, resolvedTelemetryNodes, runtime,
    adapterId, planRecord, endpoint, expectedVer, offeredRatePerSec, registry,
  });
  if (layout.stoppedRun) {
    return {
      stoppedRun: layout.stoppedRun,
      verification: null,
      preMeasurementPartitionLayout: layout.preMeasurementPartitionLayout,
    };
  }
  const verification = await adapter.verifyDataset();
  if (verification.status !== OLTP_DATASET_VERIFICATION_STATUS.VERIFIED) {
    return {
      stoppedRun: buildStoppedScenarioBRun({
        adapterId, planRecord, endpoint, resetMethod: 'created-and-loaded',
        datasetVerification: verification,
        measurementOperations: identity.measurementOperations,
        offeredRatePerSec, runStatus: BENCHMARK_RUN_STATUS.SEED_UNVERIFIED,
        registry,
      }),
      verification: null,
      preMeasurementPartitionLayout: layout.preMeasurementPartitionLayout,
    };
  }
  return {
    stoppedRun: null,
    verification,
    preMeasurementPartitionLayout: layout.preMeasurementPartitionLayout,
  };
}

async function executeScenarioBWarmupPhase({
  outcomeAdapter, identity, offeredRatePerSec, evidenceDir, runtime,
  adapterId, planRecord, endpoint, verification, registry,
}) {
  if (identity.warmupOperations.length === 0) {
    return {stoppedRun: null, warmupObservation: null};
  }
  const warmupScheduledMs = (identity.warmupOperations.length * THOUSAND) / offeredRatePerSec;
  const warmupStep = await runOpenLoopOltpStep(
    outcomeAdapter,
    identity.warmupOperations,
    {
      offeredRatePerSec,
      watchdog: deriveRunWatchdog(warmupScheduledMs),
      evidence: {evidenceDir},
      ...runtime,
    },
  );
  if (warmupStep.watchdog.fired) outcomeAdapter.abortInFlight();
  const warmupObservation = objectFreeze({
    accounting: warmupStep.accounting,
    executedOperationsDigest: warmupStep.executedOperationsDigest,
    watchdog: warmupStep.watchdog,
    records: warmupStep.records,
    warmupInvocationIds: objectFreeze(
      arrayMap(identity.warmupOperations, (op) => op.invocationId),
    ),
  });
  if (warmupStep.accounting.committed !== identity.warmupOperations.length) {
    return {
      stoppedRun: buildStoppedScenarioBRun({
        adapterId, planRecord, endpoint, resetMethod: 'created-and-loaded',
        datasetVerification: verification,
        measurementOperations: identity.measurementOperations,
        offeredRatePerSec, runStatus: BENCHMARK_RUN_STATUS.WARMUP_FAILED,
        warmup: warmupObservation, registry,
      }),
      warmupObservation,
    };
  }
  return {stoppedRun: null, warmupObservation};
}

function isSingleSnapshotValid(snapshot, expectedVer, requiresValkey) {
  if (!snapshot || snapshot.checksumSource !== 'observed-storage-readback') return false;
  if (typeof snapshot.corruptedRowCount === 'number' && snapshot.corruptedRowCount > 0) {
    return false;
  }
  if (snapshot.logicalChecksum !== expectedVer.expectedLogicalChecksum) return false;
  return !requiresValkey ||
    snapshot.valkeyLogicalChecksum === expectedVer.expectedValkeyLogicalChecksum;
}

function evaluateSnapshotImmutability(beforeSnapshot, afterSnapshot, expectedVer, config) {
  const requiresValkey = Boolean(config.adapters.requiresCachePreloadVerification);
  if (!isSingleSnapshotValid(beforeSnapshot, expectedVer, requiresValkey)) return false;
  if (!isSingleSnapshotValid(afterSnapshot, expectedVer, requiresValkey)) return false;
  return (
    JSON.stringify(beforeSnapshot.tableRows) === JSON.stringify(afterSnapshot.tableRows) &&
    beforeSnapshot.logicalChecksum === afterSnapshot.logicalChecksum &&
    beforeSnapshot.valkeyLogicalChecksum === afterSnapshot.valkeyLogicalChecksum
  );
}

function addNonEmptyId(set, value) {
  if (typeof value === 'string' && value !== '') set.add(value);
}

function collectWarmupIdSet(warmupObservation) {
  const warmupIds = new Set();
  for (const id of warmupObservation?.warmupInvocationIds || []) addNonEmptyId(warmupIds, id);
  for (const rec of warmupObservation?.records || []) {
    addNonEmptyId(warmupIds, rec?.opId);
    const eff = rec?.effectSummary;
    addNonEmptyId(warmupIds, eff?.requestId);
    addNonEmptyId(warmupIds, eff?.invocationId);
    addNonEmptyId(warmupIds, eff?.idempotencyKey);
  }
  return warmupIds;
}

function isRequestDisjointFromWarmup(req, warmupIds) {
  const eff = req.effectSummary;
  if (typeof eff?.invocationId !== 'string' || eff.invocationId === '') return false;
  return (
    !warmupIds.has(req.opId) &&
    !warmupIds.has(eff.invocationId) &&
    !warmupIds.has(eff.requestId) &&
    !warmupIds.has(eff.idempotencyKey)
  );
}

function evaluateWarmupIsolation(identity, warmupObservation, committedRequests) {
  if (committedRequests.length === 0) return false;
  const warmupCount = identity.warmupOperations.length;
  const warmupIds = collectWarmupIdSet(warmupObservation);
  if (warmupCount > 0) {
    const invIds = warmupObservation?.warmupInvocationIds;
    if (!Array.isArray(invIds) || invIds.length !== warmupCount || warmupIds.size < warmupCount) {
      return false;
    }
  }
  return arrayEvery(committedRequests, (r) => isRequestDisjointFromWarmup(r, warmupIds));
}

function buildScenarioBMeasurementRates(profile, measStep) {
  if (profile.profileClass === BENCHMARK_PROFILE_CLASS.SMOKE) return {};
  return {
    committedPerSec: measStep.committedPerSec,
    completedPerSec: measStep.completedPerSec,
    terminalCompletedPerSec: measStep.terminalCompletedPerSec,
    conflictExhaustedPerSec: measStep.conflictExhaustedPerSec,
    conflictExhaustedRate: measStep.conflictExhaustedRate,
    rateDenominators: measStep.rateDenominators,
  };
}

function isRunPreloadVerified(verification, historiesImmutable, committedRequests) {
  if (verification?.status !== OLTP_DATASET_VERIFICATION_STATUS.VERIFIED) return false;
  if (!historiesImmutable || committedRequests.length === 0) return false;
  return arrayEvery(committedRequests, (r) => r.effectSummary?.preloadVerified === true);
}

function optionalTelemetryVerificationFields(windowAlignedTelemetry) {
  const fields = {};
  const cc = windowAlignedTelemetry?.callCellTelemetry;
  if (cc?.status) {
    fields.callCellTelemetryStatus = cc.status;
    fields.callCellTelemetryComplete = Boolean(cc.complete === true);
    if (Number.isInteger(cc.comparableNodeCount)) {
      fields.callCellTelemetryComparableNodes = cc.comparableNodeCount;
    }
    if (Number.isInteger(cc.totalNodeCount)) {
      fields.callCellTelemetryTotalNodes = cc.totalNodeCount;
    }
  }
  if (windowAlignedTelemetry?.partitionPlacement?.observedPartitionPlacement) {
    fields.observedPartitionPlacement =
      windowAlignedTelemetry.partitionPlacement.observedPartitionPlacement;
  }
  return fields;
}

function resolveCompletedDriverProvenance(registry, committedRequests) {
  const emulatedProduct = Boolean(
    registry.emulatedProduct === true ||
    arraySome(committedRequests, (r) => r.effectSummary?.emulatedProduct === true),
  );
  const driverProvenance = registry.driverProvenance ??
    committedRequests[0]?.effectSummary?.driverProvenance ?? null;
  return {emulatedProduct, driverProvenance};
}

function buildScenarioBCompletedCorrectness({
  historiesImmutable, beforeSnapshot, afterSnapshot, preloadVerified,
  emulatedProduct, resolvedTargetId, config, driverProvenance,
  warmupDistinctFromMeasurement, committedCount, windowAlignedTelemetry,
}) {
  return objectFreeze({
    semanticGate: null,
    finalState: objectFreeze({
      status: historiesImmutable ?
        OLTP_RECONCILIATION_STATUS.RECONCILED : OLTP_RECONCILIATION_STATUS.DRIFT_OBSERVED,
      before: beforeSnapshot, after: afterSnapshot,
    }),
    scenarioBVerification: objectFreeze({
      status: historiesImmutable && preloadVerified && !emulatedProduct ?
        'verified' : 'unverified',
      targetId: resolvedTargetId, executionMode: config.executionMode,
      emulatedProduct, driverProvenance, preloadVerified,
      readOnlyHistoryImmutable: historiesImmutable, warmupDistinctFromMeasurement,
      oracleVerifiedCount: committedCount,
      maxDecisionBytesBound: SCENARIO_B_MAX_DECISION_BYTES,
      remoteTrafficClaimed: false, edgeCountersObserved: false,
      movementClaimed: false, movementSamplesObserved: false,
      ...optionalTelemetryVerificationFields(windowAlignedTelemetry),
    }),
  });
}

function buildScenarioBCompletedResult({
  adapterId, planRecord, endpoint, verification, expectedVer, profile, identity,
  measStep, warmupObservation, registry, abortedInFlight,
  beforeSnapshot, afterSnapshot, resolvedTargetId, config, windowAlignedTelemetry = null,
}) {
  const historiesImmutable = evaluateSnapshotImmutability(
    beforeSnapshot, afterSnapshot, expectedVer, config,
  );
  const runStatus = measStep.watchdog.fired ?
    BENCHMARK_RUN_STATUS.WATCHDOG_STOPPED : BENCHMARK_RUN_STATUS.COMPLETED;

  const committedRequests = arrayFilter(
    measStep.records,
    (r) => r.outcome === OPERATION_OUTCOME.COMMITTED,
  );
  const warmupDistinctFromMeasurement = evaluateWarmupIsolation(
    identity, warmupObservation, committedRequests,
  );
  const preloadVerified = isRunPreloadVerified(
    verification, historiesImmutable, committedRequests,
  );
  const {emulatedProduct, driverProvenance} = resolveCompletedDriverProvenance(
    registry, committedRequests,
  );

  const observations = objectFreeze({
    runStatus, setup: null, warmup: warmupObservation,
    openLoopProfileId: measStep.profileId, clock: measStep.clock,
    plannedOffered: identity.measurementOperations.length,
    offered: measStep.accounting.offered,
    requests: measStep.records, accounting: measStep.accounting,
    executedOperationsDigest: measStep.executedOperationsDigest,
    window: measStep.window, watchdog: measStep.watchdog,
    statementCatalog: objectFreeze([...registry.statementCatalog]),
    ...buildScenarioBMeasurementRates(profile, measStep),
    quantileMethod: measStep.quantileMethod,
    latency: measStep.latency, attemptLatency: measStep.attemptLatency,
    unresolvedExcludedFromAttemptLatency: measStep.unresolvedExcludedFromAttemptLatency,
    maxLatencyMs: measStep.maxLatencyMs, errorRate: measStep.errorRate,
    connections: objectFreeze({
      destroyedAfterUnresolvedOrTransportFailure: registry.destroyed,
      destroyFailures: objectFreeze([...registry.destroyFailures]),
      abortedInFlightAtWatchdog: abortedInFlight,
    }),
  });

  return objectFreeze({
    adapterId, plan: planRecord,
    deployment: objectFreeze({
      endpoint,
      dataset: objectFreeze({resetMethod: 'created-and-loaded', verification}),
    }),
    measurementProvenance: objectFreeze({
      executionPath: emulatedProduct ? 'emulated-product-fixture' : 'live-product-wire',
      emulatedProduct, driverProvenance,
      wireBytesSource: 'not-measured', movementSource: 'not-measured',
    }),
    observations,
    ...(windowAlignedTelemetry ? {windowAlignedTelemetry} : {}),
    correctness: buildScenarioBCompletedCorrectness({
      historiesImmutable, beforeSnapshot, afterSnapshot, preloadVerified,
      emulatedProduct, resolvedTargetId, config, driverProvenance,
      warmupDistinctFromMeasurement, committedCount: committedRequests.length,
      windowAlignedTelemetry,
    }),
    cleanup: objectFreeze({closed: true}),
  });
}

function resolveValkeyEndpoint(connection) {
  return connection?.valkeyEndpoint || connection?.credentials?.valkeyEndpoint || null;
}

function resolveHttpEndpoint(connection) {
  if (connection?.httpEndpoint) return connection.httpEndpoint;
  if (Array.isArray(connection?.httpEndpoints) && connection.httpEndpoints.length > 0) {
    return connection.httpEndpoints[0];
  }
  if (Number.isInteger(connection?.httpPort)) {
    return {host: connection.endpoint.host, port: connection.httpPort};
  }
  return null;
}

function createTrackedValkeyForRun(config, drivers, connection, registry) {
  if (!config.adapters.requiresCachePreloadVerification) return null;
  const baseValkeyFactory = drivers.createValkeyClient ||
    (resolveValkeyEndpoint(connection) ? createValkeyRespClient : null);
  return typeof baseValkeyFactory === 'function' ?
    createTrackedValkeyClientFactory(baseValkeyFactory, registry) : null;
}

function createTrackedHttpForRun(config, drivers, connection, registry) {
  if (!config.adapters.requiresCompiledServiceInstall) return null;
  const baseHttpFactory = drivers.createHttpServiceClient ||
    (resolveHttpEndpoint(connection) ? createHttpServiceClient : null);
  return typeof baseHttpFactory === 'function' ?
    createTrackedHttpServiceClientFactory(baseHttpFactory, registry) : null;
}

async function createTrackedTargetAdapter({
  resolvedTargetId, config, identity, connection, drivers, endpoint, registry,
}) {
  const isMysql = config.protocolFamily === SCENARIO_B_PROTOCOL_FAMILY.MYSQL_WIRE;
  await ensureDefaultDrivers(drivers, isMysql);
  return createScenarioBTargetAdapter({
    targetId: resolvedTargetId,
    dataset: identity.dataset,
    createPgClient: createTrackedPgClientFactory(
      drivers.createPgClient || defaultPgClient, registry,
    ),
    createMysqlConnection: createTrackedMysqlConnectionFactory(
      drivers.createMysqlConnection || defaultMysqlConnection, registry,
    ),
    createValkeyClient: createTrackedValkeyForRun(config, drivers, connection, registry),
    createHttpServiceClient: createTrackedHttpForRun(config, drivers, connection, registry),
    endpoint,
    valkeyEndpoint: resolveValkeyEndpoint(connection),
    httpEndpoint: resolveHttpEndpoint(connection),
    httpEndpoints: connection?.httpEndpoints || null,
    credentials: connection.credentials,
    databaseName: connection.databaseName,
    serviceInvoker: resolveServiceInvoker(drivers, connection),
  });
}

function buildSetupFailedDatasetVerification(expectedVer, failure) {
  return objectFreeze({
    status: OLTP_DATASET_VERIFICATION_STATUS.FAILED,
    method: expectedVer.verificationMethod || 'scenario-b-table-row-and-checksum-readback',
    ...(expectedVer.streaming ? {streaming: true} : {}),
    expectedLogicalChecksum: expectedVer.expectedLogicalChecksum,
    failure,
  });
}

function attachPreMeasurementLayoutTelemetry(rawWindowTelemetry, preMeasurementPartitionLayout) {
  if (!rawWindowTelemetry || !preMeasurementPartitionLayout) {
    return rawWindowTelemetry;
  }
  return objectFreeze({
    ...rawWindowTelemetry,
    preMeasurementPartitionLayout,
  });
}

function resolveEffectiveExpectedVerification(adapter, expectedVer) {
  return typeof adapter.getExpectedDatasetVerification === 'function' ?
    adapter.getExpectedDatasetVerification() : expectedVer;
}

async function executeScenarioBRun({
  dispatch, connection, setupFailure, plan, drivers = {}, runtime = {}, evidenceDir,
  telemetryNodes = null, telemetryNodeAddresses = null,
}) {
  const resolvedTargetId = resolveTargetIdForAdapter(dispatch.targetId, dispatch.system);
  const config = getScenarioBConfiguration(resolvedTargetId);
  const adapterId = config.adapters.workloadAdapterId;
  const profile = dispatch.profile;
  const offeredRatePerSec = requireOfferedRate(plan);
  const rawWorkload = resolveRawWorkload(profile, plan);
  const identity = describeScenarioBWorkloadIdentity(rawWorkload, dispatch.subkind);
  const planRecord = buildScenarioBPlanRecord(profile, plan, identity, offeredRatePerSec);
  const expectedVer = computeExpectedDatasetVerification(identity.dataset);

  if (setupFailure !== undefined) {
    const typedSetup = requireSetupFailure(setupFailure);
    return buildStoppedScenarioBRun({
      adapterId, planRecord, endpoint: null, resetMethod: 'not-performed',
      datasetVerification: buildSetupFailedDatasetVerification(expectedVer, typedSetup),
      measurementOperations: identity.measurementOperations,
      offeredRatePerSec, runStatus: BENCHMARK_RUN_STATUS.SETUP_FAILED, setup: typedSetup,
    });
  }

  const endpoint = objectFreeze({
    host: connection.endpoint.host, port: connection.endpoint.port,
  });
  const registry = createBenchmarkConnectionRegistry();
  const adapter = await createTrackedTargetAdapter({
    resolvedTargetId, config, identity, connection, drivers, endpoint, registry,
  });

  try {
    const resolvedTelemetryNodes = telemetryNodes ?? telemetryNodeAddresses ?? null;
    const prep = await prepareAndVerifyScenarioBDataset({
      adapter, adapterId, config, planRecord, endpoint, expectedVer,
      identity, offeredRatePerSec, registry, resolvedTelemetryNodes, runtime,
    });
    if (prep.stoppedRun) return prep.stoppedRun;

    const outcomeAdapter = buildOutcomeExecutor(adapter, identity.dataset, registry);
    const warm = await executeScenarioBWarmupPhase({
      outcomeAdapter, identity, offeredRatePerSec, evidenceDir, runtime,
      adapterId, planRecord, endpoint, verification: prep.verification, registry,
    });
    if (warm.stoppedRun) return warm.stoppedRun;

    const beforeSnapshot = await adapter.observeDatasetSnapshot();
    const preTelemetry = await captureScenarioBPreWindowTelemetry(resolvedTelemetryNodes, runtime);
    const measScheduledMs = (identity.measurementOperations.length * THOUSAND) / offeredRatePerSec;
    const measStep = await runOpenLoopOltpStep(
      outcomeAdapter,
      identity.measurementOperations,
      {
        offeredRatePerSec,
        watchdog: deriveRunWatchdog(measScheduledMs),
        evidence: {evidenceDir},
        ...runtime,
      },
    );
    const rawWindowTelemetry = await captureScenarioBPostWindowTelemetry(preTelemetry, runtime);
    const windowAlignedTelemetry = attachPreMeasurementLayoutTelemetry(
      rawWindowTelemetry, prep.preMeasurementPartitionLayout,
    );
    const abortedInFlight = measStep.watchdog.fired ? outcomeAdapter.abortInFlight() : 0;
    const afterSnapshot = await adapter.observeDatasetSnapshot();
    const effectiveExpectedVer = resolveEffectiveExpectedVerification(adapter, expectedVer);

    return buildScenarioBCompletedResult({
      adapterId, planRecord, endpoint, verification: prep.verification,
      expectedVer: effectiveExpectedVer,
      profile, identity, measStep, warmupObservation: warm.warmupObservation,
      registry, abortedInFlight, beforeSnapshot, afterSnapshot, resolvedTargetId, config,
      windowAlignedTelemetry,
    });
  } finally {
    await adapter.close();
  }
}

export {
  SCENARIO_B_SEMANTIC_PROFILE,
  SCENARIO_B_SEMANTIC_PROFILE_DIGEST,
  describeScenarioBWorkloadIdentity,
  executeScenarioBRun,
};

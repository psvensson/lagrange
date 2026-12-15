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
} from './scenario-b-call-cell-telemetry.js';
import {
  captureScenarioBPostWindow, captureScenarioBPreWindow,
} from './scenario-b-window-aligned-node-diagnostics.js';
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
const DEFAULT_REPLICATION_FACTOR = 3;
const RESET_METHOD_CREATED = 'created-and-loaded';
const RESET_METHOD_VERIFIED_RETAINED = 'verified-retained-dataset';

const SCENARIO_B_SETUP_PHASE = objectFreeze({
  DATASET_LOADED_AND_VERIFIED: 'dataset_loaded_and_verified',
  PARTITION_LAYOUT_SETTLED: 'partition_layout_settled',
  SERVICE_DEFINITIONS_DEPLOYED: 'service_definitions_deployed',
  BINDING_CELLS_READY: 'binding_cells_ready',
  INGRESS_VERIFIED: 'ingress_verified',
  WARMUP_COMPLETED: 'warmup_completed',
  MEASUREMENT_STARTED: 'measurement_started',
});

const SCENARIO_B_SETUP_PHASE_ORDER = objectFreeze([
  SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED,
  SCENARIO_B_SETUP_PHASE.PARTITION_LAYOUT_SETTLED,
  SCENARIO_B_SETUP_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
  SCENARIO_B_SETUP_PHASE.BINDING_CELLS_READY,
  SCENARIO_B_SETUP_PHASE.INGRESS_VERIFIED,
  SCENARIO_B_SETUP_PHASE.WARMUP_COMPLETED,
  SCENARIO_B_SETUP_PHASE.MEASUREMENT_STARTED,
]);

const SCENARIO_B_SETUP_PHASE_STATUS = objectFreeze({
  COMPLETED: 'completed',
  FAILED: 'failed',
  NOT_APPLICABLE: 'not_applicable',
  NOT_REACHED: 'not_reached',
  PARTIAL: 'partial',
});

const SCENARIO_B_SETUP_ERROR_CODE = objectFreeze({
  DATASET_VERIFICATION_FAILED: 'SCENARIO_B_DATASET_VERIFICATION_FAILED',
  PARTITION_LAYOUT_TELEMETRY_UNAVAILABLE: 'SCENARIO_B_PARTITION_LAYOUT_TELEMETRY_UNAVAILABLE',
  PARTITION_LAYOUT_UNSETTLED: 'SCENARIO_B_PARTITION_LAYOUT_UNSETTLED',
  WARMUP_INCOMPLETE: 'SCENARIO_B_WARMUP_INCOMPLETE',
});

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
  if (typeof source?.detail === 'string' && source.detail.length > 0) {
    return {detail: source.detail};
  }
  if (source?.detail && typeof source.detail === 'object') {
    return {detail: source.detail};
  }
  return {};
}

function optionalSetupPhase(source) {
  return typeof source?.phase === 'string' && source.phase.length > 0 ?
    {phase: source.phase} : {};
}

function toCompactPhaseError(error) {
  if (!error) return null;
  return objectFreeze({
    code: typeof error.code === 'string' && error.code.length > 0 ? error.code : 'setup_error',
    message: typeof error.message === 'string' ? error.message : String(error),
    sqlState: error.sqlState ?? null,
  });
}

function createInitialPhaseEntry(phase) {
  return objectFreeze({
    phase, status: SCENARIO_B_SETUP_PHASE_STATUS.NOT_REACHED,
    startedAt: null, endedAt: null, elapsedMs: null, detail: null, error: null,
  });
}

function createSetupPhaseTracker(nowFn = Date.now) {
  const entries = new Map();
  for (const phase of SCENARIO_B_SETUP_PHASE_ORDER) {
    entries.set(phase, createInitialPhaseEntry(phase));
  }
  let failingPhase = null;
  const setEntry = (phase, fields) => {
    entries.set(phase, objectFreeze({
      phase, status: fields.status, startedAt: fields.startedAt ?? null,
      endedAt: fields.endedAt ?? null, elapsedMs: fields.elapsedMs ?? null,
      detail: fields.detail ?? null, error: fields.error ?? null,
    }));
  };
  return {
    begin(phase) {
      const startMs = nowFn();
      return {phase, startMs, startedAt: new Date(startMs).toISOString()};
    },
    complete(handle, detail = null) {
      const endMs = nowFn();
      setEntry(handle.phase, {
        status: SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED, startedAt: handle.startedAt,
        endedAt: new Date(endMs).toISOString(), elapsedMs: Math.max(0, endMs - handle.startMs),
        detail, error: null,
      });
    },
    completeWindow(phase, {startedAt, endedAt, elapsedMs, detail = null}) {
      setEntry(phase, {
        status: SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED, startedAt, endedAt,
        elapsedMs: Math.max(0, elapsedMs), detail, error: null,
      });
    },
    fail(handle, error, detail = null) {
      const endMs = nowFn();
      failingPhase = handle.phase;
      setEntry(handle.phase, {
        status: SCENARIO_B_SETUP_PHASE_STATUS.FAILED, startedAt: handle.startedAt,
        endedAt: new Date(endMs).toISOString(), elapsedMs: Math.max(0, endMs - handle.startMs),
        detail, error: toCompactPhaseError(error),
      });
    },
    failWindow(phase, {startedAt, endedAt, elapsedMs, error, detail = null}) {
      failingPhase = phase;
      setEntry(phase, {
        status: SCENARIO_B_SETUP_PHASE_STATUS.FAILED, startedAt, endedAt,
        elapsedMs: Math.max(0, elapsedMs), detail, error: toCompactPhaseError(error),
      });
    },
    markNotApplicable(phase, detail = null) {
      setEntry(phase, {
        status: SCENARIO_B_SETUP_PHASE_STATUS.NOT_APPLICABLE,
        startedAt: null, endedAt: null, elapsedMs: 0, detail, error: null,
      });
    },
    markPartial(phase, {startedAt, endedAt, elapsedMs, detail = null}) {
      setEntry(phase, {
        status: SCENARIO_B_SETUP_PHASE_STATUS.PARTIAL, startedAt, endedAt,
        elapsedMs: Math.max(0, elapsedMs), detail, error: null,
      });
    },
    snapshot(overrideFailingPhase = null) {
      const phases = arrayMap(SCENARIO_B_SETUP_PHASE_ORDER, (phase) => entries.get(phase));
      const byName = {};
      for (const entry of phases) byName[entry.phase] = entry;
      return objectFreeze({
        failingPhase: failingPhase ?? overrideFailingPhase ?? null,
        order: SCENARIO_B_SETUP_PHASE_ORDER,
        phases: objectFreeze(phases), byName: objectFreeze(byName),
      });
    },
  };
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
    ...optionalSetupPhase(setupFailure),
    ...optionalSetupDetail(setupFailure),
  });
}

function buildStoppedScenarioBRun({
  adapterId, planRecord, endpoint, datasetVerification, resetMethod,
  measurementOperations, offeredRatePerSec, runStatus,
  setup = null, setupPhases = null, warmup = null, registry = null,
}) {
  const unissued = buildUnissuedOpenLoopRecords(measurementOperations, offeredRatePerSec);
  const scheduledMs = (measurementOperations.length * THOUSAND) / offeredRatePerSec;
  const nowIso = new Date().toISOString();
  const emulatedProduct = Boolean(registry?.emulatedProduct === true);
  const driverProvenance = registry?.driverProvenance ?? null;
  return objectFreeze({
    adapterId, plan: planRecord,
    deployment: objectFreeze({
      endpoint, dataset: objectFreeze({resetMethod, verification: datasetVerification}),
    }),
    measurementProvenance: objectFreeze({
      executionPath: emulatedProduct ? 'emulated-product-fixture' : 'live-product-wire',
      emulatedProduct, driverProvenance,
      wireBytesSource: 'not-measured', movementSource: 'not-measured',
    }),
    observations: objectFreeze({
      runStatus, ...(setup ? {setup} : {}), ...(setupPhases ? {setupPhases} : {}), warmup,
      plannedOffered: measurementOperations.length,
      requests: unissued.records, accounting: unissued.accounting,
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
      semanticGate: null, finalState: null,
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
    ...(Array.isArray(prov.servicesInvoked) ? {servicesInvoked: prov.servicesInvoked} : {}),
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

function resolvePhaseFailureMeta(err, classified, fallbackCode) {
  const sqlState = err && err.sqlState !== undefined ? err.sqlState : (classified.sqlState ?? null);
  const code = err && err.code ? err.code : (classified.code || fallbackCode);
  const message = classified.message || (err && err.message ? String(err.message) : String(err));
  return {code, message, sqlState};
}

function buildTypedPhaseFailure(err, phase, fallbackCode = 'setup_error') {
  const classified = classifyBenchmarkAttemptFailure(err, {});
  const {code, message, sqlState} = resolvePhaseFailureMeta(err, classified, fallbackCode);
  return objectFreeze({
    failureClass: classified.failureClass,
    sqlState,
    code,
    phase: err?.phase || phase,
    message,
    ...optionalSetupDetail(err),
  });
}

function buildPhaseStoppedRun(params, setup, datasetVerification, phaseTracker) {
  return buildStoppedScenarioBRun({
    adapterId: params.adapterId, planRecord: params.planRecord, endpoint: params.endpoint,
    resetMethod: params.resetMethod ?? RESET_METHOD_CREATED, datasetVerification,
    measurementOperations: params.identity.measurementOperations,
    offeredRatePerSec: params.offeredRatePerSec, runStatus: BENCHMARK_RUN_STATUS.SETUP_FAILED,
    setup, setupPhases: phaseTracker.snapshot(), registry: params.registry,
  });
}

function resolveDeployedServiceNames(receipt) {
  if (Array.isArray(receipt.serviceNames)) return receipt.serviceNames;
  if (Array.isArray(receipt.services)) {
    return objectFreeze(arrayMap(receipt.services, (s) => s.serviceName));
  }
  return objectFreeze([]);
}

function summarizeServiceDeployReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  const bindings = Array.isArray(receipt.deployedBindings) ?
    objectFreeze(arrayMap(receipt.deployedBindings, (b) => objectFreeze({
      bindingId: b.bindingId, bindingName: b.bindingName,
      bindingVersionId: b.bindingVersionId, serviceId: b.serviceId,
      serviceName: b.serviceName ?? null, sourceKind: b.sourceKind,
    }))) : objectFreeze([]);
  const services = Array.isArray(receipt.services) ?
    objectFreeze(arrayMap(receipt.services, (s) => objectFreeze({
      serviceName: s.serviceName, packageId: s.packageId ?? null,
      artifactDigest: s.artifactDigest ?? receipt.artifactDigest ?? null,
      manifestDigest: s.manifestDigest ?? null,
    }))) : objectFreeze([]);
  return objectFreeze({
    artifactDigest: receipt.artifactDigest ?? null,
    manifestDigest: receipt.manifestDigest ?? null,
    packageId: receipt.packageId ?? null,
    bindingCount: bindings.length,
    serviceNames: resolveDeployedServiceNames(receipt),
    services, bindings,
    ...(receipt.reusedRetainedServices === true ? {reusedRetainedServices: true} : {}),
  });
}

function summarizeBindingPlacementReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  return objectFreeze({
    expectedReplicaCount: receipt.expectedReplicaCount ?? null,
    readyNodeIds: Array.isArray(receipt.readyNodeIds) ? receipt.readyNodeIds : [],
    servicesShowReady: Boolean(receipt.servicesShowReady === true),
    bindings: Array.isArray(receipt.bindings) ? receipt.bindings : [],
  });
}

function summarizeIngressReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  return objectFreeze({
    httpClientCount: receipt.httpClientCount ?? 0,
    oracleVerified: Boolean(receipt.oracleVerified === true),
    sampleAccountId: receipt.sampleAccountId ?? null,
    callBindingCount: Array.isArray(receipt.callBindings) ? receipt.callBindings.length : 0,
  });
}

function buildMissingTelemetryLayoutFailure(
  config, partitionPolicies, params, phaseTracker, handle,
) {
  const detail = objectFreeze({
    engineFamily: config.engineFamily,
    tablesWithPolicies: objectFreeze(Object.keys(partitionPolicies)),
  });
  const setup = objectFreeze({
    failureClass: 'setup_error', sqlState: null,
    code: SCENARIO_B_SETUP_ERROR_CODE.PARTITION_LAYOUT_TELEMETRY_UNAVAILABLE,
    phase: SCENARIO_B_SETUP_PHASE.PARTITION_LAYOUT_SETTLED,
    message: 'Scenario B partition layout settlement requires non-empty telemetryNodes for ' +
      'Lagrange partitioned profile',
    detail,
  });
  phaseTracker.fail(handle, setup, detail);
  return {
    stoppedRun: buildPhaseStoppedRun(
      params, setup, buildSetupFailedDatasetVerification(params.expectedVer, setup), phaseTracker,
    ),
    preMeasurementPartitionLayout: null,
  };
}

function resolvePartitionPolicies(identity) {
  const ds = identity.dataset;
  return ds?.partitionPolicies ?? ds?.profileConfig?.partitionPolicies ?? null;
}

function resolveExpectedReplicationFactor(identity) {
  const rf = identity.dataset?.profileConfig?.replicationFactor;
  return Number.isInteger(rf) ? rf : DEFAULT_REPLICATION_FACTOR;
}

function summarizeSettledLayout(settled) {
  return objectFreeze({
    polls: settled.polls, stableSamplesObserved: settled.stableSamplesObserved,
    totalScenarioBPartitions: settled.placement ? settled.placement.totalScenarioBPartitions : null,
    expectedReplicaCount: settled.expectedReplicaCount ?? null,
  });
}

async function buildUnsettledLayoutFailure(adapter, settled, params, phaseTracker, handle) {
  const detail = await attachLeaderlessPartitionDiagnostics(adapter, settled);
  const setup = objectFreeze({
    failureClass: 'setup_error', sqlState: null,
    code: SCENARIO_B_SETUP_ERROR_CODE.PARTITION_LAYOUT_UNSETTLED,
    phase: SCENARIO_B_SETUP_PHASE.PARTITION_LAYOUT_SETTLED,
    message: `Scenario B partition layout failed to settle before measurement (${settled.reason})`,
    detail,
  });
  phaseTracker.fail(handle, setup, detail);
  return {
    stoppedRun: buildPhaseStoppedRun(
      params, setup, buildSetupFailedDatasetVerification(params.expectedVer, setup), phaseTracker,
    ),
    preMeasurementPartitionLayout: settled,
  };
}

function resolveLayoutSettleRuntime(runtime, retained) {
  return retained && runtime?.partitionSettleStableSamples === undefined ?
    {...runtime, partitionSettleStableSamples: 1} : runtime;
}
async function settlePreMeasurementPartitionLayout({
  adapter, config, identity, resolvedTelemetryNodes, runtime, phaseTracker,
  adapterId, planRecord, endpoint, expectedVer, offeredRatePerSec, registry,
  resetMethod = RESET_METHOD_CREATED, retained = false,
}) {
  const partitionPolicies = resolvePartitionPolicies(identity);
  if (config.engineFamily !== 'lagrange' || !partitionPolicies) {
    phaseTracker.markNotApplicable(SCENARIO_B_SETUP_PHASE.PARTITION_LAYOUT_SETTLED, objectFreeze({
      reason: config.engineFamily !== 'lagrange' ? 'non_lagrange_engine' : 'no_partition_policies',
    }));
    return {stoppedRun: null, preMeasurementPartitionLayout: null};
  }
  const params = {
    adapterId, planRecord, endpoint, expectedVer, identity,
    offeredRatePerSec, registry, resetMethod,
  };
  const handle = phaseTracker.begin(SCENARIO_B_SETUP_PHASE.PARTITION_LAYOUT_SETTLED);
  if (!Array.isArray(resolvedTelemetryNodes) || resolvedTelemetryNodes.length === 0) {
    return buildMissingTelemetryLayoutFailure(
      config, partitionPolicies, params, phaseTracker, handle,
    );
  }
  const observeTableTransitions = adapter.observePartitionTransitions ?
    () => adapter.observePartitionTransitions() : null;
  const settled = await awaitSettledScenarioBPartitionLayout(resolvedTelemetryNodes, {
    partitionPolicies, observeTableTransitions,
    expectedReplicationFactor: resolveExpectedReplicationFactor(identity),
    runtime: resolveLayoutSettleRuntime(runtime, retained),
  });
  if (settled.status === SCENARIO_B_LAYOUT_SETTLE_STATUS.SETTLED) {
    const baseDetail = summarizeSettledLayout(settled);
    phaseTracker.complete(handle, retained ?
      objectFreeze({...baseDetail, reusedRetainedLayout: true}) : baseDetail);
    return {stoppedRun: null, preMeasurementPartitionLayout: settled};
  }
  return buildUnsettledLayoutFailure(adapter, settled, params, phaseTracker, handle);
}

async function runTrackedServicePhase({
  phase, execute, summarize, phaseTracker, params, verification,
}) {
  const handle = phaseTracker.begin(phase);
  try {
    const receipt = await execute();
    phaseTracker.complete(handle, summarize(receipt));
    return {stoppedRun: null, receipt};
  } catch (err) {
    const setup = buildTypedPhaseFailure(err, phase);
    phaseTracker.fail(handle, setup, err?.detail ?? null);
    return {
      stoppedRun: buildPhaseStoppedRun(params, setup, verification, phaseTracker),
      receipt: null,
    };
  }
}

async function executeLagrangeServiceSetupPhases({
  adapter, runtime, phaseTracker, verification, params, retainedDeployment = null,
}) {
  if (adapter.requiresServiceDeployment !== true) {
    const naDetail = objectFreeze({reason: 'service_deployment_not_required'});
    phaseTracker.markNotApplicable(SCENARIO_B_SETUP_PHASE.SERVICE_DEFINITIONS_DEPLOYED, naDetail);
    phaseTracker.markNotApplicable(SCENARIO_B_SETUP_PHASE.BINDING_CELLS_READY, naDetail);
    phaseTracker.markNotApplicable(SCENARIO_B_SETUP_PHASE.INGRESS_VERIFIED, naDetail);
    return {stoppedRun: null, serviceSetup: null};
  }
  const isRetained = retainedDeployment?.enabled === true;
  const deployed = await runTrackedServicePhase({
    phase: SCENARIO_B_SETUP_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
    execute: () => (isRetained ?
      adapter.verifyRetainedServices(runtime, retainedDeployment.expectedServiceManifest ?? null) :
      adapter.deployServices(runtime)),
    summarize: summarizeServiceDeployReceipt,
    phaseTracker, params, verification,
  });
  if (deployed.stoppedRun) return {stoppedRun: deployed.stoppedRun, serviceSetup: null};

  const placed = await runTrackedServicePhase({
    phase: SCENARIO_B_SETUP_PHASE.BINDING_CELLS_READY,
    execute: () => adapter.verifyBindingPlacement(runtime),
    summarize: summarizeBindingPlacementReceipt,
    phaseTracker, params, verification,
  });
  if (placed.stoppedRun) return {stoppedRun: placed.stoppedRun, serviceSetup: null};

  const ingress = await runTrackedServicePhase({
    phase: SCENARIO_B_SETUP_PHASE.INGRESS_VERIFIED,
    execute: () => adapter.verifyIngress(runtime),
    summarize: summarizeIngressReceipt,
    phaseTracker, params, verification,
  });
  if (ingress.stoppedRun) return {stoppedRun: ingress.stoppedRun, serviceSetup: null};

  return {
    stoppedRun: null,
    serviceSetup: objectFreeze({
      deployment: deployed.receipt, placement: placed.receipt, ingress: ingress.receipt,
    }),
  };
}

function buildDatasetPhaseDetail(loadReceipt, verifyReceipt, reusedRetainedDataset = false) {
  return objectFreeze({
    ...(reusedRetainedDataset ? {reusedRetainedDataset: true} : {}),
    datasetLoad: loadReceipt, datasetVerification: verifyReceipt,
  });
}

async function runDatasetLoadStep(adapter, phaseTracker, nowFn, params) {
  const loadStartMs = nowFn();
  const loadStartedAt = new Date(loadStartMs).toISOString();
  try {
    await adapter.prepareDataset();
    const loadEndMs = nowFn();
    return {
      stoppedRun: null,
      loadReceipt: objectFreeze({
        status: SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED, startedAt: loadStartedAt,
        endedAt: new Date(loadEndMs).toISOString(), elapsedMs: Math.max(0, loadEndMs - loadStartMs),
      }),
    };
  } catch (err) {
    const loadEndMs = nowFn();
    const setup = buildTypedPhaseFailure(err, SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED);
    const loadFailReceipt = objectFreeze({
      status: SCENARIO_B_SETUP_PHASE_STATUS.FAILED, startedAt: loadStartedAt,
      endedAt: new Date(loadEndMs).toISOString(), elapsedMs: Math.max(0, loadEndMs - loadStartMs),
    });
    const detail = buildDatasetPhaseDetail(
      loadFailReceipt, objectFreeze({status: SCENARIO_B_SETUP_PHASE_STATUS.NOT_REACHED}),
    );
    phaseTracker.failWindow(SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED, {
      startedAt: loadStartedAt, endedAt: loadFailReceipt.endedAt,
      elapsedMs: loadFailReceipt.elapsedMs, error: setup, detail,
    });
    return {
      stoppedRun: buildPhaseStoppedRun(
        params, setup, buildSetupFailedDatasetVerification(params.expectedVer, setup), phaseTracker,
      ),
      loadReceipt: null,
    };
  }
}

async function runDatasetVerifyStep(
  adapter, loadReceipt, phaseTracker, nowFn, params, {retained = false} = {},
) {
  const verifyStartMs = nowFn();
  const verifyStartedAt = new Date(verifyStartMs).toISOString();
  let verification;
  try {
    verification = retained ? await adapter.verifyDataset({retained: true}) :
      await adapter.verifyDataset();
  } catch (err) {
    const verifyEndMs = nowFn();
    const verifyElapsedMs = Math.max(0, verifyEndMs - verifyStartMs);
    const setup = buildTypedPhaseFailure(err, SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED);
    const detail = buildDatasetPhaseDetail(loadReceipt, objectFreeze({
      status: SCENARIO_B_SETUP_PHASE_STATUS.FAILED, startedAt: verifyStartedAt,
      endedAt: new Date(verifyEndMs).toISOString(), elapsedMs: verifyElapsedMs,
    }), retained);
    phaseTracker.failWindow(SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED, {
      startedAt: loadReceipt.startedAt, endedAt: new Date(verifyEndMs).toISOString(),
      elapsedMs: loadReceipt.elapsedMs + verifyElapsedMs, error: setup, detail,
    });
    return {
      stoppedRun: buildPhaseStoppedRun(
        params, setup, buildSetupFailedDatasetVerification(params.expectedVer, setup), phaseTracker,
      ),
      verification: null,
    };
  }
  const verifyEndMs = nowFn();
  const verifyEndedAt = new Date(verifyEndMs).toISOString();
  const verifyElapsedMs = Math.max(0, verifyEndMs - verifyStartMs);
  const verifyDetail = objectFreeze({
    status: verification.status, method: verification.method ?? null,
    startedAt: verifyStartedAt, endedAt: verifyEndedAt, elapsedMs: verifyElapsedMs,
  });
  const combinedDetail = buildDatasetPhaseDetail(loadReceipt, verifyDetail, retained);
  if (verification.status !== OLTP_DATASET_VERIFICATION_STATUS.VERIFIED) {
    phaseTracker.failWindow(SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED, {
      startedAt: loadReceipt.startedAt, endedAt: verifyEndedAt,
      elapsedMs: loadReceipt.elapsedMs + verifyElapsedMs,
      error: {
        code: SCENARIO_B_SETUP_ERROR_CODE.DATASET_VERIFICATION_FAILED,
        message: 'Scenario B dataset verification mismatch', sqlState: null,
      },
      detail: combinedDetail,
    });
    return {
      stoppedRun: buildStoppedScenarioBRun({
        adapterId: params.adapterId, planRecord: params.planRecord, endpoint: params.endpoint,
        resetMethod: params.resetMethod ?? RESET_METHOD_CREATED, datasetVerification: verification,
        measurementOperations: params.identity.measurementOperations,
        offeredRatePerSec: params.offeredRatePerSec,
        runStatus: BENCHMARK_RUN_STATUS.SEED_UNVERIFIED,
        setupPhases: phaseTracker.snapshot(), registry: params.registry,
      }),
      verification: null,
    };
  }
  phaseTracker.completeWindow(SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED, {
    startedAt: loadReceipt.startedAt, endedAt: verifyEndedAt,
    elapsedMs: loadReceipt.elapsedMs + verifyElapsedMs, detail: combinedDetail,
  });
  return {stoppedRun: null, verification};
}

async function verifyRetainedScenarioBDatasetAndLayout({
  adapter, config, identity, resolvedTelemetryNodes, runtime, phaseTracker,
  adapterId, planRecord, endpoint, expectedVer, offeredRatePerSec, registry,
  resetMethod, nowFn, params,
}) {
  const retainedNowIso = new Date(nowFn()).toISOString();
  const loadReceipt = objectFreeze({
    status: SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED, startedAt: retainedNowIso,
    endedAt: retainedNowIso, elapsedMs: 0, reusedRetainedDataset: true,
  });
  const verified = await runDatasetVerifyStep(
    adapter, loadReceipt, phaseTracker, nowFn, params, {retained: true},
  );
  if (verified.stoppedRun) {
    return {
      stoppedRun: verified.stoppedRun, verification: null, preMeasurementPartitionLayout: null,
    };
  }
  const layout = await settlePreMeasurementPartitionLayout({
    adapter, config, identity, resolvedTelemetryNodes, runtime, phaseTracker,
    adapterId, planRecord, endpoint, expectedVer, offeredRatePerSec, registry,
    resetMethod, retained: true,
  });
  return {
    stoppedRun: layout.stoppedRun, verification: verified.verification,
    preMeasurementPartitionLayout: layout.preMeasurementPartitionLayout,
  };
}
async function prepareAndVerifyScenarioBDataset({
  adapter, adapterId, config, planRecord, endpoint, expectedVer, identity,
  offeredRatePerSec, registry, resolvedTelemetryNodes, runtime, phaseTracker, nowFn,
  retainedDeployment = null, resetMethod = RESET_METHOD_CREATED,
}) {
  const isRetained = retainedDeployment?.enabled === true;
  const params = {
    adapterId, planRecord, endpoint, expectedVer, identity,
    offeredRatePerSec, registry, resetMethod,
  };
  let verified;
  let layout;
  if (isRetained) {
    const retainedOut = await verifyRetainedScenarioBDatasetAndLayout({
      adapter, config, identity, resolvedTelemetryNodes, runtime, phaseTracker,
      adapterId, planRecord, endpoint, expectedVer, offeredRatePerSec, registry,
      resetMethod, nowFn, params,
    });
    if (retainedOut.stoppedRun) return retainedOut;
    verified = {verification: retainedOut.verification};
    layout = {preMeasurementPartitionLayout: retainedOut.preMeasurementPartitionLayout};
  } else {
    const loaded = await runDatasetLoadStep(adapter, phaseTracker, nowFn, params);
    if (loaded.stoppedRun) {
      return {
        stoppedRun: loaded.stoppedRun, verification: null, preMeasurementPartitionLayout: null,
      };
    }
    phaseTracker.markPartial(SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED, {
      startedAt: loaded.loadReceipt.startedAt, endedAt: loaded.loadReceipt.endedAt,
      elapsedMs: loaded.loadReceipt.elapsedMs,
      detail: buildDatasetPhaseDetail(
        loaded.loadReceipt, objectFreeze({status: SCENARIO_B_SETUP_PHASE_STATUS.NOT_REACHED}),
      ),
    });
    layout = await settlePreMeasurementPartitionLayout({
      adapter, config, identity, resolvedTelemetryNodes, runtime, phaseTracker,
      adapterId, planRecord, endpoint, expectedVer, offeredRatePerSec, registry, resetMethod,
    });
    if (layout.stoppedRun) {
      return {
        stoppedRun: layout.stoppedRun, verification: null,
        preMeasurementPartitionLayout: layout.preMeasurementPartitionLayout,
      };
    }
    verified = await runDatasetVerifyStep(adapter, loaded.loadReceipt, phaseTracker, nowFn, params);
    if (verified.stoppedRun) {
      return {
        stoppedRun: verified.stoppedRun, verification: null,
        preMeasurementPartitionLayout: layout.preMeasurementPartitionLayout,
      };
    }
  }
  const services = await executeLagrangeServiceSetupPhases({
    adapter, runtime, phaseTracker, verification: verified.verification, params, retainedDeployment,
  });
  return {
    stoppedRun: services.stoppedRun, verification: verified.verification,
    preMeasurementPartitionLayout: layout.preMeasurementPartitionLayout,
  };
}

async function executeScenarioBWarmupPhase({
  outcomeAdapter, identity, offeredRatePerSec, evidenceDir, runtime, phaseTracker,
  adapterId, planRecord, endpoint, verification, registry, resetMethod = RESET_METHOD_CREATED,
}) {
  if (identity.warmupOperations.length === 0) {
    phaseTracker.markNotApplicable(
      SCENARIO_B_SETUP_PHASE.WARMUP_COMPLETED, objectFreeze({warmupOperations: 0}),
    );
    return {stoppedRun: null, warmupObservation: null};
  }
  const handle = phaseTracker.begin(SCENARIO_B_SETUP_PHASE.WARMUP_COMPLETED);
  await outcomeAdapter.retireIdleHttpConnections();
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
  const warmupDetail = objectFreeze({
    committed: warmupStep.accounting.committed,
    planned: identity.warmupOperations.length,
  });
  if (warmupStep.accounting.committed !== identity.warmupOperations.length) {
    phaseTracker.fail(handle, {
      code: SCENARIO_B_SETUP_ERROR_CODE.WARMUP_INCOMPLETE,
      message: `Scenario B warmup committed ${warmupStep.accounting.committed}/` +
        `${identity.warmupOperations.length} operations`,
      sqlState: null,
    }, warmupDetail);
    return {
      stoppedRun: buildStoppedScenarioBRun({
        adapterId, planRecord, endpoint, resetMethod,
        datasetVerification: verification,
        measurementOperations: identity.measurementOperations,
        offeredRatePerSec, runStatus: BENCHMARK_RUN_STATUS.WARMUP_FAILED,
        setupPhases: phaseTracker.snapshot(),
        warmup: warmupObservation, registry,
      }),
      warmupObservation,
    };
  }
  phaseTracker.complete(handle, warmupDetail);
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
  measStep, warmupObservation, setupPhases = null, registry, abortedInFlight,
  beforeSnapshot, afterSnapshot, resolvedTargetId, config, windowAlignedTelemetry = null,
  resetMethod = RESET_METHOD_CREATED,
}) {
  const historiesImmutable = evaluateSnapshotImmutability(
    beforeSnapshot, afterSnapshot, expectedVer, config,
  );
  const runStatus = measStep.watchdog.fired ?
    BENCHMARK_RUN_STATUS.WATCHDOG_STOPPED : BENCHMARK_RUN_STATUS.COMPLETED;
  const committedRequests = arrayFilter(
    measStep.records, (r) => r.outcome === OPERATION_OUTCOME.COMMITTED,
  );
  const warmupDistinctFromMeasurement = evaluateWarmupIsolation(
    identity, warmupObservation, committedRequests,
  );
  const preloadVerified = isRunPreloadVerified(verification, historiesImmutable, committedRequests);
  const {emulatedProduct, driverProvenance} =
    resolveCompletedDriverProvenance(registry, committedRequests);
  const observations = objectFreeze({
    runStatus, setup: null, ...(setupPhases ? {setupPhases} : {}), warmup: warmupObservation,
    openLoopProfileId: measStep.profileId, clock: measStep.clock,
    plannedOffered: identity.measurementOperations.length, offered: measStep.accounting.offered,
    requests: measStep.records, accounting: measStep.accounting,
    executedOperationsDigest: measStep.executedOperationsDigest,
    window: measStep.window, watchdog: measStep.watchdog,
    statementCatalog: objectFreeze([...registry.statementCatalog]),
    ...buildScenarioBMeasurementRates(profile, measStep),
    quantileMethod: measStep.quantileMethod, latency: measStep.latency,
    attemptLatency: measStep.attemptLatency,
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
    deployment: objectFreeze({endpoint, dataset: objectFreeze({resetMethod, verification})}),
    measurementProvenance: objectFreeze({
      executionPath: emulatedProduct ? 'emulated-product-fixture' : 'live-product-wire',
      emulatedProduct, driverProvenance,
      wireBytesSource: 'not-measured', movementSource: 'not-measured',
    }),
    observations, ...(windowAlignedTelemetry ? {windowAlignedTelemetry} : {}),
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
  trialIdempotencyPrefix = '',
}) {
  const isMysql = config.protocolFamily === SCENARIO_B_PROTOCOL_FAMILY.MYSQL_WIRE;
  await ensureDefaultDrivers(drivers, isMysql);
  return createScenarioBTargetAdapter({
    targetId: resolvedTargetId, dataset: identity.dataset,
    createPgClient: createTrackedPgClientFactory(
      drivers.createPgClient || defaultPgClient, registry,
    ),
    createMysqlConnection: createTrackedMysqlConnectionFactory(
      drivers.createMysqlConnection || defaultMysqlConnection, registry,
    ),
    createValkeyClient: createTrackedValkeyForRun(config, drivers, connection, registry),
    createHttpServiceClient: createTrackedHttpForRun(config, drivers, connection, registry),
    endpoint, sqlEndpoints: connection?.sqlEndpoints || null,
    valkeyEndpoint: resolveValkeyEndpoint(connection),
    httpEndpoint: resolveHttpEndpoint(connection),
    httpEndpoints: connection?.httpEndpoints || null,
    credentials: connection.credentials, databaseName: connection.databaseName,
    serviceInvoker: resolveServiceInvoker(drivers, connection), trialIdempotencyPrefix,
  });
}

function buildSetupFailedDatasetVerification(expectedVer, failure) {
  return objectFreeze({
    status: OLTP_DATASET_VERIFICATION_STATUS.FAILED,
    method: expectedVer.verificationMethod || 'scenario-b-table-row-and-checksum-readback',
    ...(expectedVer.streaming ? {streaming: true} : {}),
    expectedLogicalChecksum: expectedVer.expectedLogicalChecksum, failure,
  });
}
function attachPreMeasurementLayoutTelemetry(rawWindowTelemetry, preMeasurementPartitionLayout) {
  if (!rawWindowTelemetry || !preMeasurementPartitionLayout) return rawWindowTelemetry;
  return objectFreeze({...rawWindowTelemetry, preMeasurementPartitionLayout});
}
function resolveEffectiveExpectedVerification(adapter, expectedVer) {
  return typeof adapter.getExpectedDatasetVerification === 'function' ?
    adapter.getExpectedDatasetVerification() : expectedVer;
}

async function executeScenarioBMeasurementWindow({
  adapter, outcomeAdapter, identity, offeredRatePerSec, evidenceDir, runtime,
  resolvedTelemetryNodes, phaseTracker, preMeasurementPartitionLayout,
}) {
  const beforeSnapshot = await adapter.observeDatasetSnapshot();
  const preTelemetry = await captureScenarioBPreWindow(resolvedTelemetryNodes, runtime);
  const idleHttpRetirement = await outcomeAdapter.retireIdleHttpConnections();
  const measStartHandle = phaseTracker.begin(SCENARIO_B_SETUP_PHASE.MEASUREMENT_STARTED);
  phaseTracker.complete(measStartHandle, objectFreeze({
    plannedOffered: identity.measurementOperations.length,
    offeredRatePerSec, idleHttpRetirement,
  }));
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
  const rawWindowTelemetry = await captureScenarioBPostWindow(preTelemetry, runtime);
  const windowAlignedTelemetry = attachPreMeasurementLayoutTelemetry(
    rawWindowTelemetry, preMeasurementPartitionLayout,
  );
  const abortedInFlight = measStep.watchdog.fired ? outcomeAdapter.abortInFlight() : 0;
  const afterSnapshot = await adapter.observeDatasetSnapshot();
  return {beforeSnapshot, afterSnapshot, measStep, abortedInFlight, windowAlignedTelemetry};
}

function compactRunIdToken(runId) {
  if (typeof runId !== 'string' || runId.length === 0) return null;
  return runId.length <= 48 ? runId : runId.slice(-48);
}
function formatPrefixWithRunId(tag, runId) {
  return runId ? `trial-${tag}-${runId}-` : `trial-${tag}-`;
}
function resolvePositiveIntegerField(primary, secondary) {
  if (Number.isInteger(primary)) return primary;
  return Number.isInteger(secondary) ? secondary : null;
}
function formatRetainedFallbackPrefix(plan, runId) {
  if (runId) return `trial-retained-${runId}-`;
  const rep = plan && Number.isInteger(plan.repetition) ? plan.repetition : 2;
  return `trial-r${rep}-`;
}
function resolveTrialIdempotencyPrefix(plan, retainedDeployment = null) {
  const safePlan = plan || {};
  const safeRetained = retainedDeployment || {};
  const trialIndex = resolvePositiveIntegerField(safeRetained.trialIndex, safePlan.trialIndex);
  const runId = compactRunIdToken(safePlan.runId);
  if (trialIndex !== null && trialIndex > 1) return formatPrefixWithRunId(`t${trialIndex}`, runId);
  if (safeRetained.enabled === true) return formatRetainedFallbackPrefix(safePlan, runId);
  const rep = safePlan.repetition;
  if (Number.isInteger(rep) && rep > 1) return formatPrefixWithRunId(`r${rep}`, runId);
  return runId && Number.isInteger(safePlan.orderIndex) && safePlan.orderIndex > 0 ?
    `trial-${runId}-` : '';
}
function resolveRunExecutionContext(runOptions) {
  const {dispatch, plan} = runOptions;
  const retainedDeployment = runOptions.retainedDeployment ?? plan?.retainedDeployment ?? null;
  const resetMethod = retainedDeployment?.enabled === true ?
    RESET_METHOD_VERIFIED_RETAINED : RESET_METHOD_CREATED;
  const resolvedTelemetryNodes =
    runOptions.telemetryNodes ?? runOptions.telemetryNodeAddresses ?? null;
  const resolvedTargetId = resolveTargetIdForAdapter(dispatch.targetId, dispatch.system);
  const config = getScenarioBConfiguration(resolvedTargetId);
  return {
    adapterId: config.adapters.workloadAdapterId, config,
    drivers: runOptions.drivers || {},
    nowFn: (runOptions.runtime || {}).setupNow ?? Date.now,
    resetMethod, resolvedTargetId, resolvedTelemetryNodes, retainedDeployment,
    runtime: runOptions.runtime || {},
  };
}
async function executeScenarioBRun(runOptions) {
  const {dispatch, connection, setupFailure, plan, evidenceDir} = runOptions;
  const {
    adapterId, config, drivers, nowFn, resetMethod,
    resolvedTargetId, resolvedTelemetryNodes, retainedDeployment, runtime,
  } = resolveRunExecutionContext(runOptions);
  const profile = dispatch.profile;
  const offeredRatePerSec = requireOfferedRate(plan);
  const identity = describeScenarioBWorkloadIdentity(
    resolveRawWorkload(profile, plan), dispatch.subkind,
  );
  const planRecord = buildScenarioBPlanRecord(profile, plan, identity, offeredRatePerSec);
  const expectedVer = computeExpectedDatasetVerification(identity.dataset);
  const phaseTracker = createSetupPhaseTracker(nowFn);
  if (setupFailure !== undefined) {
    const typedSetup = requireSetupFailure(setupFailure);
    return buildStoppedScenarioBRun({
      adapterId, planRecord, endpoint: null, resetMethod: 'not-performed',
      datasetVerification: buildSetupFailedDatasetVerification(expectedVer, typedSetup),
      measurementOperations: identity.measurementOperations,
      offeredRatePerSec, runStatus: BENCHMARK_RUN_STATUS.SETUP_FAILED,
      setup: typedSetup, setupPhases: phaseTracker.snapshot(typedSetup.phase ?? null),
    });
  }
  const endpoint = objectFreeze({host: connection.endpoint.host, port: connection.endpoint.port});
  const trialIdempotencyPrefix = resolveTrialIdempotencyPrefix(plan, retainedDeployment);
  const registry = createBenchmarkConnectionRegistry();
  const adapter = await createTrackedTargetAdapter({
    resolvedTargetId, config, identity, connection, drivers, endpoint, registry,
    trialIdempotencyPrefix,
  });
  try {
    const prep = await prepareAndVerifyScenarioBDataset({
      adapter, adapterId, config, planRecord, endpoint, expectedVer, identity,
      offeredRatePerSec, registry, resolvedTelemetryNodes, runtime, phaseTracker, nowFn,
      retainedDeployment, resetMethod,
    });
    if (prep.stoppedRun) return prep.stoppedRun;
    const outcomeAdapter = buildOutcomeExecutor(adapter, identity.dataset, registry);
    const warm = await executeScenarioBWarmupPhase({
      outcomeAdapter, identity, offeredRatePerSec, evidenceDir, runtime, phaseTracker,
      adapterId, planRecord, endpoint, verification: prep.verification, registry, resetMethod,
    });
    if (warm.stoppedRun) return warm.stoppedRun;
    const windowRes = await executeScenarioBMeasurementWindow({
      adapter, outcomeAdapter, identity, offeredRatePerSec, evidenceDir, runtime,
      resolvedTelemetryNodes, phaseTracker,
      preMeasurementPartitionLayout: prep.preMeasurementPartitionLayout,
    });
    return buildScenarioBCompletedResult({
      adapterId, planRecord, endpoint, verification: prep.verification,
      expectedVer: resolveEffectiveExpectedVerification(adapter, expectedVer),
      profile, identity, measStep: windowRes.measStep,
      warmupObservation: warm.warmupObservation, setupPhases: phaseTracker.snapshot(),
      registry, abortedInFlight: windowRes.abortedInFlight,
      beforeSnapshot: windowRes.beforeSnapshot, afterSnapshot: windowRes.afterSnapshot,
      resolvedTargetId, config, windowAlignedTelemetry: windowRes.windowAlignedTelemetry,
      resetMethod,
    });
  } finally {
    await adapter.close();
  }
}

export {
  SCENARIO_B_SEMANTIC_PROFILE,
  SCENARIO_B_SEMANTIC_PROFILE_DIGEST,
  SCENARIO_B_SETUP_ERROR_CODE,
  SCENARIO_B_SETUP_PHASE,
  SCENARIO_B_SETUP_PHASE_ORDER,
  SCENARIO_B_SETUP_PHASE_STATUS,
  describeScenarioBWorkloadIdentity,
  executeScenarioBRun,
};

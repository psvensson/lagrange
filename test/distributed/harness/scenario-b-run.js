/**
 * Scenario B (`tidb-distributed-risk-decision`) run owner: executes one
 * Scenario B run (one target configuration, one offered rate, one repetition)
 * through the canonical dataset and plan, the target's asynchronous adapter
 * beneath wire-attempt capture, the open-loop step owner (v2) with the paired
 * retry policy, product-content dataset verification, distinct warmup
 * execution, per-request independent oracle & 1 KiB verification, and
 * read-only final-state immutability verification.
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
  createTrackedMysqlConnectionFactory,
  createTrackedPgClientFactory,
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
import {
  BENCHMARK_RUN_STATUS,
} from './benchmark-scenario-a-run.js';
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
  generateScenarioBRiskDataset,
} from './scenario-b-risk-dataset.js';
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
      scheduledMs,
      engineQueryTimeoutMs: QUERY_DEFAULTS.QUERY_TIMEOUT_MS,
      unknownOutcomeRedeliveryMaxDelayMs: UNKNOWN_OUTCOME_REDELIVERY_MAX_DELAY_MS,
      statementsAwaitedPerAttempt: STATEMENTS_AWAITED_PER_ATTEMPT,
      attemptsPerRequest: attempts,
      retryBackoffMs,
      ladderMsAfterLastIntendedIssue: ladderMs,
      rule: 'bound = scheduledMs + attempts * (4 * queryTimeout + maxRedeliveryDelay) + ' +
        'sum(retry backoff)',
    }),
  });
}

function resolveScenarioBTargetShape(workload, subkind) {
  if (typeof workload?.targetGraphShape === 'string' && workload.targetGraphShape !== '') {
    if (arrayIncludes(SCENARIO_B_GRAPH_SHAPE_LADDER, subkind)) {
      return subkind;
    }
    return workload.targetGraphShape;
  }
  if (arrayIncludes(SCENARIO_B_GRAPH_SHAPE_LADDER, subkind)) {
    return subkind;
  }
  return 'aggregate-mix';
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
    DEFAULT_SCENARIO_B_SMOKE_WORKLOAD :
    DEFAULT_SCENARIO_B_CAPACITY_WORKLOAD;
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
    profileId,
    seed,
    workers,
    warmupOperationsPerWorker,
    measurementOperationsPerWorker,
    targetGraphShape,
  });
}

function buildOpenLoopOperations(requests, phase, expectations) {
  const byWorkerSeq = new Map();
  return objectFreeze(
    arrayMap(requests, (req) => {
      const workerId = req.workerId || 1;
      const seq = (byWorkerSeq.get(workerId) || 0) + 1;
      byWorkerSeq.set(workerId, seq);
      const expected = expectations?.[req.requestId];
      const kind = expected?.expectedGraphShape || 'risk-decision';
      return objectFreeze({
        phase,
        workerId,
        sequence: seq,
        kind,
        requestId: req.requestId,
        invocationId: req.invocationId,
        idempotencyKey: req.idempotencyKey,
        accountId: req.accountId,
        merchantId: req.merchantId,
        deviceId: req.deviceId,
        relatedAccountId: req.relatedAccountId,
        amountCents: req.amountCents,
      });
    }),
  );
}

function describeScenarioBWorkloadIdentity(rawWorkload = {}, subkind = 'main') {
  const normalized = normalizeScenarioBWorkload(rawWorkload, subkind);
  const dataset = generateScenarioBRiskDataset({
    profileId: normalized.profileId,
    seed: normalized.seed,
  });
  const requestCount = normalized.workers * normalized.measurementOperationsPerWorker;
  const warmupCount = normalized.workers * normalized.warmupOperationsPerWorker;
  const workloadPlan = buildScenarioBWorkloadPlan({
    dataset,
    requestCount,
    warmupCount,
    workers: normalized.workers,
    targetGraphShape: normalized.targetGraphShape,
  });
  const measurementOperations = buildOpenLoopOperations(
    workloadPlan.productRequests,
    'measurement',
    workloadPlan.harnessExpectations,
  );
  const warmupOperations = buildOpenLoopOperations(
    workloadPlan.warmupRequests,
    'warmup',
    workloadPlan.warmupExpectations,
  );
  const slice = describePlannedOperationSlice(measurementOperations);
  const warmup = warmupOperations.length === 0 ?
    {operations: 0, digest: null} :
    {
      operations: warmupOperations.length,
      digest: describePlannedOperationSlice(warmupOperations).operationSliceDigest,
    };

  return objectFreeze({
    workload: normalized,
    dataset,
    workloadPlan,
    measurementOperations,
    warmupOperations,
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
    workloadProfileId: profile.id,
    publication: profile.publication,
    profileClass: profile.profileClass,
    workload: identity.workload,
    operationSliceDigest: identity.operationSliceDigest,
    plannedOperationCounts: identity.plannedOperationCounts,
    warmup: identity.warmup,
    semanticProfileId: identity.semanticProfileId,
    semanticProfileDigest: identity.semanticProfileDigest,
    retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id,
    openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id,
    datasetDigest: identity.datasetDigest,
    workloadPlanDigest: identity.workloadPlanDigest,
    measurementPlanDigest: identity.measurementPlanDigest,
    offeredRatePerSec,
    repetition: planInput.repetition ?? 1,
    orderIndex: planInput.orderIndex ?? 0,
    sweepPlanDigest: planInput.sweepPlanSha256 ?? null,
  });
}

function resolveTargetIdForAdapter(targetId, system) {
  if (isKnownScenarioBTargetId(targetId)) return targetId;
  if (isKnownScenarioBTargetId(system)) return system;
  if (system === 'postgresql') return 'pg-single-primary';
  return 'lagrange';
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
  });
}

function buildStoppedScenarioBRun({
  adapterId,
  planRecord,
  endpoint,
  datasetVerification,
  resetMethod,
  measurementOperations,
  offeredRatePerSec,
  runStatus,
  setup = null,
  warmup = null,
}) {
  const unissued = buildUnissuedOpenLoopRecords(measurementOperations, offeredRatePerSec);
  const scheduledMs = (measurementOperations.length * THOUSAND) / offeredRatePerSec;
  const nowIso = new Date().toISOString();
  return objectFreeze({
    adapterId,
    plan: planRecord,
    deployment: objectFreeze({
      endpoint,
      dataset: objectFreeze({
        resetMethod,
        verification: datasetVerification,
      }),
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
        scheduledMs,
        drainMs: 0,
        drainOverrunMs: 0,
        accountingWindowMs: scheduledMs,
        startedAt: nowIso,
        endedAt: nowIso,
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

function buildOutcomeExecutor(adapter, dataset, registry) {
  return createBenchmarkOutcomeAdapter({
    async executeTransaction(operation) {
      const response = await adapter.executeDecision(operation);
      const oracle = evaluateScenarioBRequestOracle(dataset, operation);
      verifyScenarioBDecisionResult(oracle, response);
      const prov = response.executionProvenance || {};
      const serializedResponseBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
      return objectFreeze({
        requestId: response.requestId,
        invocationId: prov.invocationId || operation.invocationId,
        idempotencyKey: prov.idempotencyKey || operation.idempotencyKey,
        actualGraphShape: response.actualGraphShape,
        decision: response.decision,
        totalScoreBps: response.totalScoreBps,
        stageDigests: response.stageDigests,
        oracleDigest: response.oracleDigest,
        decisionBytes: response.decisionBytes,
        serializedResponseBytes,
        executedProductStatementsCount: Number(prov.executedProductStatementsCount ?? 1),
        concurrencyMode: prov.concurrencyMode ||
          (response.actualGraphShape === 'fan-out' ? 'concurrent-fan-out' : 'sequential-stages'),
        fanOutConcurrent: Boolean(
          prov.fanOutConcurrent ?? (response.actualGraphShape === 'fan-out'),
        ),
        stageSpans: prov.stageSpans || [],
        preloadVerified: prov.preloadVerified !== false,
      });
    },
  }, registry);
}

function resolveRawWorkload(profile, plan) {
  if (profile.ownsWorkload) return profile.workload;
  return plan.workload || profile.workload || DEFAULT_SCENARIO_B_CAPACITY_WORKLOAD;
}

function resolveServiceInvoker(drivers, connection) {
  if (drivers.invokeLagrangeRiskService) return drivers.invokeLagrangeRiskService;
  if (connection?.serviceInvoker) return connection.serviceInvoker;
  if (typeof drivers.compiledServiceHarness?.executeDecision === 'function') {
    return (req) => drivers.compiledServiceHarness.executeDecision(req);
  }
  return null;
}

async function prepareAndVerifyScenarioBDataset({
  adapter,
  adapterId,
  planRecord,
  endpoint,
  expectedVer,
  identity,
  offeredRatePerSec,
}) {
  try {
    await adapter.prepareDataset();
  } catch (err) {
    const classified = classifyBenchmarkAttemptFailure(err, {});
    const setup = objectFreeze({
      failureClass: classified.failureClass,
      sqlState: classified.sqlState ?? null,
      code: classified.code ?? 'setup_error',
      message: classified.message || String(err?.message || err),
    });
    return {
      stoppedRun: buildStoppedScenarioBRun({
        adapterId,
        planRecord,
        endpoint,
        resetMethod: 'created-and-loaded',
        datasetVerification: objectFreeze({
          status: OLTP_DATASET_VERIFICATION_STATUS.FAILED,
          method: 'scenario-b-table-row-and-checksum-readback',
          expectedLogicalChecksum: expectedVer.expectedLogicalChecksum,
          failure: setup,
        }),
        measurementOperations: identity.measurementOperations,
        offeredRatePerSec,
        runStatus: BENCHMARK_RUN_STATUS.SETUP_FAILED,
        setup,
      }),
      verification: null,
    };
  }

  const verification = await adapter.verifyDataset();
  if (verification.status !== OLTP_DATASET_VERIFICATION_STATUS.VERIFIED) {
    return {
      stoppedRun: buildStoppedScenarioBRun({
        adapterId,
        planRecord,
        endpoint,
        resetMethod: 'created-and-loaded',
        datasetVerification: verification,
        measurementOperations: identity.measurementOperations,
        offeredRatePerSec,
        runStatus: BENCHMARK_RUN_STATUS.SEED_UNVERIFIED,
      }),
      verification: null,
    };
  }
  return {stoppedRun: null, verification};
}

async function executeScenarioBWarmupPhase({
  outcomeAdapter,
  identity,
  offeredRatePerSec,
  evidenceDir,
  runtime,
  adapterId,
  planRecord,
  endpoint,
  verification,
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
        adapterId,
        planRecord,
        endpoint,
        resetMethod: 'created-and-loaded',
        datasetVerification: verification,
        measurementOperations: identity.measurementOperations,
        offeredRatePerSec,
        runStatus: BENCHMARK_RUN_STATUS.WARMUP_FAILED,
        warmup: warmupObservation,
      }),
      warmupObservation,
    };
  }
  return {stoppedRun: null, warmupObservation};
}

function buildScenarioBCompletedResult({
  adapterId,
  planRecord,
  endpoint,
  verification,
  profile,
  identity,
  measStep,
  warmupObservation,
  registry,
  abortedInFlight,
  beforeTableRows,
  afterTableRows,
  resolvedTargetId,
  config,
}) {
  const historiesImmutable = JSON.stringify(beforeTableRows) === JSON.stringify(afterTableRows);
  const runStatus = measStep.watchdog.fired ?
    BENCHMARK_RUN_STATUS.WATCHDOG_STOPPED :
    BENCHMARK_RUN_STATUS.COMPLETED;

  const committedRequests = arrayFilter(
    measStep.records,
    (r) => r.outcome === OPERATION_OUTCOME.COMMITTED,
  );
  const warmupIdSet = new Set(warmupObservation?.warmupInvocationIds || []);
  const warmupDistinctFromMeasurement = arrayEvery(
    committedRequests,
    (r) => !warmupIdSet.has(r.effectSummary?.invocationId),
  );

  const observations = objectFreeze({
    runStatus,
    setup: null,
    warmup: warmupObservation,
    openLoopProfileId: measStep.profileId,
    clock: measStep.clock,
    plannedOffered: identity.measurementOperations.length,
    offered: measStep.accounting.offered,
    requests: measStep.records,
    accounting: measStep.accounting,
    executedOperationsDigest: measStep.executedOperationsDigest,
    window: measStep.window,
    watchdog: measStep.watchdog,
    statementCatalog: objectFreeze([...registry.statementCatalog]),
    ...(profile.profileClass === BENCHMARK_PROFILE_CLASS.SMOKE ? {} :
      {completedPerSec: measStep.completedPerSec}),
    quantileMethod: measStep.quantileMethod,
    latency: measStep.latency,
    attemptLatency: measStep.attemptLatency,
    unresolvedExcludedFromAttemptLatency: measStep.unresolvedExcludedFromAttemptLatency,
    maxLatencyMs: measStep.maxLatencyMs,
    errorRate: measStep.errorRate,
    connections: objectFreeze({
      destroyedAfterUnresolvedOrTransportFailure: registry.destroyed,
      destroyFailures: objectFreeze([...registry.destroyFailures]),
      abortedInFlightAtWatchdog: abortedInFlight,
    }),
  });

  return objectFreeze({
    adapterId,
    plan: planRecord,
    deployment: objectFreeze({
      endpoint,
      dataset: objectFreeze({
        resetMethod: 'created-and-loaded',
        verification,
      }),
    }),
    observations,
    correctness: objectFreeze({
      semanticGate: null,
      finalState: objectFreeze({
        status: historiesImmutable ?
          OLTP_RECONCILIATION_STATUS.RECONCILED :
          OLTP_RECONCILIATION_STATUS.DRIFT_OBSERVED,
        before: objectFreeze({tableRows: beforeTableRows}),
        after: objectFreeze({tableRows: afterTableRows}),
      }),
      scenarioBVerification: objectFreeze({
        status: 'verified',
        targetId: resolvedTargetId,
        executionMode: config.executionMode,
        readOnlyHistoryImmutable: historiesImmutable,
        warmupDistinctFromMeasurement,
        oracleVerifiedCount: committedRequests.length,
        maxDecisionBytesBound: SCENARIO_B_MAX_DECISION_BYTES,
      }),
    }),
    cleanup: objectFreeze({closed: true}),
  });
}

async function executeScenarioBRun({
  dispatch,
  connection,
  setupFailure,
  plan,
  drivers = {},
  runtime = {},
  evidenceDir,
}) {
  const resolvedTargetId = resolveTargetIdForAdapter(dispatch.targetId, dispatch.system);
  const config = getScenarioBConfiguration(resolvedTargetId);
  const adapterId = config.adapters.workloadAdapterId;
  const profile = dispatch.profile;
  const offeredRatePerSec = Number(plan.offeredRatePerSec || 5);
  const rawWorkload = resolveRawWorkload(profile, plan);
  const identity = describeScenarioBWorkloadIdentity(rawWorkload, dispatch.subkind);
  const planRecord = buildScenarioBPlanRecord(profile, plan, identity, offeredRatePerSec);
  const expectedVer = computeExpectedDatasetVerification(identity.dataset);

  if (setupFailure !== undefined) {
    const typedSetup = requireSetupFailure(setupFailure);
    return buildStoppedScenarioBRun({
      adapterId,
      planRecord,
      endpoint: null,
      resetMethod: 'not-performed',
      datasetVerification: objectFreeze({
        status: OLTP_DATASET_VERIFICATION_STATUS.FAILED,
        method: 'scenario-b-table-row-and-checksum-readback',
        expectedLogicalChecksum: expectedVer.expectedLogicalChecksum,
        failure: typedSetup,
      }),
      measurementOperations: identity.measurementOperations,
      offeredRatePerSec,
      runStatus: BENCHMARK_RUN_STATUS.SETUP_FAILED,
      setup: typedSetup,
    });
  }

  const endpoint = objectFreeze({
    host: connection.endpoint.host,
    port: connection.endpoint.port,
  });
  const isMysql = config.protocolFamily === SCENARIO_B_PROTOCOL_FAMILY.MYSQL_WIRE;
  await ensureDefaultDrivers(drivers, isMysql);
  const registry = createBenchmarkConnectionRegistry();
  const trackedPg = createTrackedPgClientFactory(
    drivers.createPgClient || defaultPgClient,
    registry,
  );
  const trackedMysql = createTrackedMysqlConnectionFactory(
    drivers.createMysqlConnection || defaultMysqlConnection,
    registry,
  );

  const adapter = await createScenarioBTargetAdapter({
    targetId: resolvedTargetId,
    dataset: identity.dataset,
    createPgClient: trackedPg,
    createMysqlConnection: trackedMysql,
    endpoint,
    credentials: connection.credentials,
    databaseName: connection.databaseName,
    serviceInvoker: resolveServiceInvoker(drivers, connection),
  });

  try {
    const prep = await prepareAndVerifyScenarioBDataset({
      adapter,
      adapterId,
      planRecord,
      endpoint,
      expectedVer,
      identity,
      offeredRatePerSec,
    });
    if (prep.stoppedRun) return prep.stoppedRun;

    const outcomeAdapter = buildOutcomeExecutor(adapter, identity.dataset, registry);
    const warm = await executeScenarioBWarmupPhase({
      outcomeAdapter,
      identity,
      offeredRatePerSec,
      evidenceDir,
      runtime,
      adapterId,
      planRecord,
      endpoint,
      verification: prep.verification,
    });
    if (warm.stoppedRun) return warm.stoppedRun;

    const beforeTableRows = await adapter.observeTableRowSnapshot();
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
    const abortedInFlight = measStep.watchdog.fired ? outcomeAdapter.abortInFlight() : 0;
    const afterTableRows = await adapter.observeTableRowSnapshot();

    return buildScenarioBCompletedResult({
      adapterId,
      planRecord,
      endpoint,
      verification: prep.verification,
      profile,
      identity,
      measStep,
      warmupObservation: warm.warmupObservation,
      registry,
      abortedInFlight,
      beforeTableRows,
      afterTableRows,
      resolvedTargetId,
      config,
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
  normalizeScenarioBWorkload,
};

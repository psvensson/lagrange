// One Scenario A run (one system, one offered rate, one repetition) of the
// canonical OLTP workload through the shared owners: canonical dataset and
// plan, the system's native adapter beneath the wire-attempt capture, the
// open-loop step owner (v2) with the paired retry owner, a run watchdog
// derived from the product timing ladder, and product-content dataset
// verification and final-state reconciliation on a separate connection.
import {loadMysql2Promise} from '../reference-client/native-clients.js';
import {
  OLTP_ADAPTER_KEEP_DATASET,
  OLTP_DATASET_PREPARATION_METHOD,
} from '../reference-client/oltp-adapter-contract.js';
import {createPgWireClient} from '../reference-client/pg-wire-client.js';
import {
  QUERY_DEFAULTS,
} from '../../../src/query/query-constants.js';
import {
  UNKNOWN_OUTCOME_REDELIVERY_MAX_DELAY_MS,
} from '../../../src/query/query-executor-unknown-outcome.js';
import {
  createLagrangeOltpAdapter,
} from '../reference-client/lagrange-oltp-adapter.js';
import {
  observeLagrangeOltpStateSnapshot,
} from '../reference-client/lagrange-oltp-state-snapshot.js';
import {
  createPostgreSqlOltpAdapter,
} from '../reference-client/postgresql-oltp-adapter.js';
import {
  createTiDbOltpAdapter,
} from '../reference-client/tidb-oltp-adapter.js';
import {
  observeTiDbOltpStateSnapshot,
} from '../reference-client/tidb-oltp-state-snapshot.js';
import {
  createBenchmarkConnectionRegistry,
  createBenchmarkOutcomeAdapter,
  createTrackedMysqlConnectionFactory,
  createTrackedPgClientFactory,
  measureStatementTraceCalibration,
  statementTraceOverhead,
} from './benchmark-oltp-attempt-capture.js';
import {
  benchmarkCanonicalDigest,
  classifyBenchmarkAttemptFailure,
  computeExecutedOperationsDigest,
  describePlannedOperationSlice,
} from './benchmark-operation-outcome.js';
import {
  OLTP_DATASET_VERIFICATION_STATUS,
  OLTP_RECONCILIATION_STATUS,
  observeOltpStateSnapshot,
  reconcileOltpFinalState,
  verifyOltpLoadedDataset,
} from './benchmark-oltp-state-reconciliation.js';
import {
  BENCHMARK_PROFILE_CLASS,
} from './benchmark-workload-dispatch.js';
import {
  buildOltpBaselineDataset,
  hashOltpBaselineDataset,
} from './oltp-baseline-dataset.js';
import {
  buildOltpBaselinePlan,
  hashOltpBaselineMeasurementPlan,
} from './oltp-baseline-workload.js';
import {
  OLTP_OPEN_LOOP_PROFILE,
  buildUnissuedOpenLoopRecords,
  interleaveOltpWorkerPhase,
  runOpenLoopOltpStep,
} from './oltp-open-loop-step-owner.js';
import {
  OLTP_PAIRED_RETRY_POLICY,
  resolvePairedOltpRetryDelayMs,
} from './oltp-paired-retry-owner.js';
import {
  OLTP_SCENARIO_A_SYSTEM,
} from './oltp-scenario-a-comparison-systems.js';
import {
  prepareLagrangeScenarioAPublicPgContext,
} from './oltp-scenario-a-lagrange-public-pg-context.js';
import {
  OLTP_SCENARIO_A_SEMANTIC_PROFILE,
  hashScenarioASemanticProfile,
} from './oltp-scenario-a-semantic-profile.js';
import {
  captureWindowAlignedPostMeasurementDiagnostics,
  captureWindowAlignedPreMeasurementCursor,
} from './raw-observation-transaction-telemetry.js';

const arrayEvery = Function.call.bind(Array.prototype.every);

const THOUSAND = 1000;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
// A request awaits at most one blocked body statement and its COMMIT, each
// bounded by the engine query timeout (unknown-outcome redelivery runs
// inside that budget, plus at most one maximum redelivery delay).
const STATEMENTS_AWAITED_PER_ATTEMPT = 2;

const RUN_STATUS = Object.freeze({
  COMPLETED: 'completed',
  WATCHDOG_STOPPED: 'watchdog-stopped',
  SETUP_FAILED: 'setup-failed',
  WARMUP_FAILED: 'warmup-failed',
  SEED_UNVERIFIED: 'seed-unverified',
});

const ENDPOINT_DISCOVERY = Object.freeze({
  CALLER: 'caller-endpoint',
  PUBLIC_PG_CONTEXT: 'public-pg-context',
});

const ADAPTER_ID = Object.freeze({
  [OLTP_SCENARIO_A_SYSTEM.LAGRANGE]: 'lagrange-public-pgwire-oltp-adapter',
  [OLTP_SCENARIO_A_SYSTEM.TIDB_TIKV]: 'tidb-mysql2-oltp-adapter',
  [OLTP_SCENARIO_A_SYSTEM.POSTGRESQL]: 'postgresql-pgwire-native-for-update',
});

// The run-level bound and its derivation from the product timing ladder.
function deriveRunWatchdog(scheduledMs) {
  const perAttemptMs = STATEMENTS_AWAITED_PER_ATTEMPT * QUERY_DEFAULTS.QUERY_TIMEOUT_MS +
    UNKNOWN_OUTCOME_REDELIVERY_MAX_DELAY_MS;
  const attempts = OLTP_PAIRED_RETRY_POLICY.maxRetries + 1;
  let retryBackoffMs = 0;
  for (let retry = 1; retry <= OLTP_PAIRED_RETRY_POLICY.maxRetries; retry += 1) {
    retryBackoffMs += resolvePairedOltpRetryDelayMs(retry);
  }
  const ladderMs = attempts * perAttemptMs + retryBackoffMs;
  return Object.freeze({
    boundMs: scheduledMs + ladderMs,
    derivation: Object.freeze({
      scheduledMs,
      engineQueryTimeoutMs: QUERY_DEFAULTS.QUERY_TIMEOUT_MS,
      unknownOutcomeRedeliveryMaxDelayMs: UNKNOWN_OUTCOME_REDELIVERY_MAX_DELAY_MS,
      statementsAwaitedPerAttempt: STATEMENTS_AWAITED_PER_ATTEMPT,
      attemptsPerRequest: attempts,
      retryBackoffMs,
      ladderMsAfterLastIntendedIssue: ladderMs,
      rule: 'bound = scheduledMs + attempts * (2 * queryTimeout + maxRedeliveryDelay) + ' +
        'sum(retry backoff)',
    }),
  });
}

function requireEndpoint(value, label) {
  const host = typeof value?.host === 'string' ? value.host : '';
  const port = value?.port;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} requires endpoint {host, port}`);
  }
  return Object.freeze({host, port});
}

async function resolveLagrangeConnection(connection) {
  if (connection?.cluster) {
    const context = await prepareLagrangeScenarioAPublicPgContext({
      cluster: connection.cluster,
      admission: connection.admission,
    });
    return {endpoint: context.endpoint, credentials: context.connection,
      discovery: ENDPOINT_DISCOVERY.PUBLIC_PG_CONTEXT, serviceEndpoint: context.serviceEndpoint};
  }
  return {
    endpoint: requireEndpoint(connection?.endpoint, 'Lagrange public PG wire'),
    credentials: connection?.credentials,
    discovery: ENDPOINT_DISCOVERY.CALLER,
    serviceEndpoint: null,
  };
}

// The system's native adapter beneath the wire capture, its separate
// snapshot reader; the adapter reports how it made the dataset canonical.
async function openSystem(system, connection, workload, registry, drivers) {
  if (system === OLTP_SCENARIO_A_SYSTEM.TIDB_TIKV) {
    const endpoint = requireEndpoint(connection?.endpoint, 'TiDB');
    const baseConnect = drivers.createMysqlConnection || defaultMysqlConnection;
    const adapterOptions = {endpoint, databaseName: connection.databaseName, workload,
      createConnection: createTrackedMysqlConnectionFactory(baseConnect, registry)};
    return {
      endpoint,
      discovery: ENDPOINT_DISCOVERY.CALLER,
      open: () => createTiDbOltpAdapter(adapterOptions),
      snapshot: (adapter) => observeTiDbOltpStateSnapshot({endpoint,
        databaseName: adapter.databaseName, createConnection: baseConnect}),
    };
  }
  const resolved = system === OLTP_SCENARIO_A_SYSTEM.LAGRANGE ?
    await resolveLagrangeConnection(connection) :
    {endpoint: requireEndpoint(connection?.endpoint, 'PostgreSQL'),
      credentials: connection?.credentials, discovery: ENDPOINT_DISCOVERY.CALLER};
  const baseClient = drivers.createPgClient || defaultPgClient;
  const createAdapter = system === OLTP_SCENARIO_A_SYSTEM.LAGRANGE ?
    createLagrangeOltpAdapter : createPostgreSqlOltpAdapter;
  const adapterOptions = {endpoint: resolved.endpoint, connection: resolved.credentials, workload,
    createClient: createTrackedPgClientFactory(baseClient, registry)};
  return {
    endpoint: resolved.endpoint,
    discovery: resolved.discovery,
    open: () => createAdapter(adapterOptions),
    snapshot: () => observeLagrangeOltpStateSnapshot({endpoint: resolved.endpoint,
      connection: resolved.credentials, createClient: baseClient}),
  };
}

// The native client libraries from the load generator's checkout (never from
// a product image). pg-wire clients come from their one owner; the TiDB
// driver is loaded on first use, and only by a TiDB run.
let mysqlModule = null;
function defaultPgClient(options) {
  return createPgWireClient(options);
}

function defaultMysqlConnection(options) {
  return mysqlModule.createConnection(options);
}

async function loadDefaultDrivers(drivers, system) {
  if (system === OLTP_SCENARIO_A_SYSTEM.TIDB_TIKV && !drivers.createMysqlConnection &&
      !mysqlModule) {
    mysqlModule = await loadMysql2Promise();
  }
  return drivers;
}

function stepOptions(offeredRatePerSec, operations, runtime, evidence) {
  const scheduledMs = (operations.length * THOUSAND) / offeredRatePerSec;
  return {
    offeredRatePerSec,
    watchdog: deriveRunWatchdog(scheduledMs),
    evidence,
    ...runtime,
  };
}

// The canonical identity of a workload: what the dataset, the plan and the
// measured slice digest to. The run records it and admission recomputes it
// from the recorded workload; there is no second derivation.
function describeWorkloadIdentity(workload) {
  const workloadPlan = buildOltpBaselinePlan(workload);
  const slice = describePlannedOperationSlice(
    interleaveOltpWorkerPhase(workloadPlan.workers, 'measurement'));
  // The preregistered warm-up (plan.warmup): its operation count and the
  // digest of the planned warm-up slice; an executed warm-up must equal it.
  const warmupOperations = interleaveOltpWorkerPhase(workloadPlan.workers, 'warmup');
  const warmup = warmupOperations.length === 0 ? {operations: 0, digest: null} :
    {operations: warmupOperations.length,
      digest: describePlannedOperationSlice(warmupOperations).operationSliceDigest};
  return Object.freeze({
    datasetDigest: hashOltpBaselineDataset(buildOltpBaselineDataset(workload)),
    workloadPlanDigest: benchmarkCanonicalDigest(workloadPlan),
    measurementPlanDigest: hashOltpBaselineMeasurementPlan(workloadPlan),
    operationSliceDigest: slice.operationSliceDigest,
    plannedOperationCounts: slice.plannedOperationCounts,
    warmup: Object.freeze(warmup),
  });
}

function planIdentity(profile, plan, workload, offeredRatePerSec) {
  const identity = describeWorkloadIdentity(workload);
  return Object.freeze({
    workloadProfileId: profile.id,
    publication: profile.publication,
    profileClass: profile.profileClass,
    workload,
    operationSliceDigest: identity.operationSliceDigest,
    plannedOperationCounts: identity.plannedOperationCounts,
    warmup: identity.warmup,
    semanticProfileId: OLTP_SCENARIO_A_SEMANTIC_PROFILE.id,
    semanticProfileDigest: hashScenarioASemanticProfile(),
    retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id,
    openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id,
    datasetDigest: identity.datasetDigest,
    workloadPlanDigest: identity.workloadPlanDigest,
    measurementPlanDigest: identity.measurementPlanDigest,
    offeredRatePerSec,
    repetition: plan.repetition,
    orderIndex: plan.orderIndex,
    // null is the plan's explicit "no sweep" (a smoke run, comparable: false);
    // admission refuses a capacity claim without a sweep plan.
    sweepPlanDigest: plan.sweepPlanSha256,
  });
}

function resolveWorkload(profile, plan) {
  if (profile.ownsWorkload) {
    if (plan.workload !== undefined) {
      throw new Error(`workload profile ${profile.id} owns its workload`);
    }
    return profile.workload;
  }
  if (!plan.workload || typeof plan.workload !== 'object') {
    throw new Error(`workload profile ${profile.id} requires plan.workload`);
  }
  return plan.workload;
}

// The run's position in its campaign and its sweep plan, named by the plan:
// repetition >= 1, orderIndex >= 0, sweepPlanSha256 a digest or null (no sweep).
function requirePlanPosition(plan) {
  if (!Number.isSafeInteger(plan.repetition) || plan.repetition < 1) {
    throw new Error('benchmark run requires plan.repetition >= 1');
  }
  if (!Number.isSafeInteger(plan.orderIndex) || plan.orderIndex < 0) {
    throw new Error('benchmark run requires plan.orderIndex >= 0');
  }
  if (!Object.hasOwn(plan, 'sweepPlanSha256') || (plan.sweepPlanSha256 !== null &&
      !SHA256_HEX.test(plan.sweepPlanSha256))) {
    throw new Error('benchmark run requires plan.sweepPlanSha256 (a sha256 or null: no sweep)');
  }
}

function requireRate(plan) {
  const rate = plan?.offeredRatePerSec;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('benchmark run requires plan.offeredRatePerSec > 0');
  }
  return rate;
}

// Schema provisioning observations: the adapter's on success, the ones the
// failed preparation carried otherwise; TiDB has no provisioning contract.
const PROVISIONING_NOT_APPLICABLE = Object.freeze({status: 'not-applicable'});

function provisioningEvidenceOf(systemId, adapter, error) {
  if (systemId === OLTP_SCENARIO_A_SYSTEM.TIDB_TIKV) return PROVISIONING_NOT_APPLICABLE;
  if (adapter) return adapter.schemaProvisioning;
  for (const candidate of [error, ...(error?.errors ?? [])]) {
    if (candidate?.schemaProvisioning) return candidate.schemaProvisioning;
  }
  return Object.freeze({status: 'not-reached', reason: String(error?.message || error)});
}

function setupFailure(error) {
  const classified = classifyBenchmarkAttemptFailure(error, {});
  return Object.freeze({
    failureClass: classified.failureClass,
    sqlState: classified.sqlState,
    code: classified.code,
    message: classified.message,
  });
}

// Each run's arm is a fresh deployment the campaign tears down, and the
// deployment observes placement after the window (TiDB regions, Lagrange
// partitions of the canonical tables): the run keeps its dataset in place.
const KEEP_DATASET_ON_CLOSE = OLTP_ADAPTER_KEEP_DATASET;

async function closeAdapter(adapter) {
  if (!adapter) return Object.freeze({status: 'not-opened'});
  try {
    const closed = await adapter.close(KEEP_DATASET_ON_CLOSE);
    return Object.freeze({status: 'closed', ...closed});
  } catch (error) {
    return Object.freeze({status: 'close-failed', error: String(error?.message || error)});
  }
}

function warmupSummary(step) {
  return Object.freeze({
    accounting: step.accounting,
    executedOperationsDigest: step.executedOperationsDigest,
    watchdog: step.watchdog,
    records: step.records,
  });
}

// A measurement that never started: every planned request offered and
// unissued, over its scheduled window, with no capacity metric.
function unissuedMeasurement(workloadPlan, rate, startedAtIso) {
  const operations = interleaveOltpWorkerPhase(workloadPlan.workers, 'measurement');
  const unissued = buildUnissuedOpenLoopRecords(operations, rate);
  const scheduledMs = (operations.length * THOUSAND) / rate;
  return {
    ...unissued,
    window: Object.freeze({scheduledMs, drainMs: 0, drainOverrunMs: 0,
      accountingWindowMs: scheduledMs, startedAt: startedAtIso,
      endedAt: new Date().toISOString()}),
  };
}

async function measure(context) {
  const {adapter, outcomeAdapter, system, workloadPlan, rate, runtime, evidence,
    telemetryNodes} = context;
  const warmupOps = interleaveOltpWorkerPhase(workloadPlan.workers, 'warmup');
  let warmup = null;
  if (warmupOps.length > 0) {
    warmup = await runOpenLoopOltpStep(outcomeAdapter, warmupOps,
      stepOptions(rate, warmupOps, runtime, evidence));
    if (warmup.watchdog.fired) outcomeAdapter.abortInFlight();
    if (warmup.accounting.committed !== warmup.accounting.offered) {
      return {status: RUN_STATUS.WARMUP_FAILED, setup: null, warmup: warmupSummary(warmup),
        step: null, reconciliation: null,
        unissued: unissuedMeasurement(workloadPlan, rate, context.startedAtIso)};
    }
  }
  const before = await observeOltpStateSnapshot(() => system.snapshot(adapter));
  const preAlignedTelemetry = await captureWindowAlignedPreMeasurementCursor(
    telemetryNodes,
    runtime,
  );
  const operations = interleaveOltpWorkerPhase(workloadPlan.workers, 'measurement');
  const step = await runOpenLoopOltpStep(outcomeAdapter, operations,
    stepOptions(rate, operations, runtime, evidence));
  const windowAlignedTelemetry = await captureWindowAlignedPostMeasurementDiagnostics(
    preAlignedTelemetry,
    runtime,
  );
  const abortedInFlight = step.watchdog.fired ? outcomeAdapter.abortInFlight() : 0;
  const after = await observeOltpStateSnapshot(() => system.snapshot(adapter));
  return {
    status: step.watchdog.fired ? RUN_STATUS.WATCHDOG_STOPPED : RUN_STATUS.COMPLETED,
    setup: null,
    warmup: warmup ? warmupSummary(warmup) : null,
    step,
    plannedOffered: operations.length,
    abortedInFlight,
    ...(windowAlignedTelemetry ? {windowAlignedTelemetry} : {}),
    reconciliation: reconcileOltpFinalState(step.records, before, after,
      workloadPlan.config.scale),
  };
}

function finalStateObservationOf(measured) {
  if (measured.reconciliation === null) {
    return Object.freeze({status: OLTP_RECONCILIATION_STATUS.UNOBSERVED,
      reason: measured.status});
  }
  return measured.reconciliation.status === OLTP_RECONCILIATION_STATUS.UNOBSERVED ?
    measured.reconciliation : null;
}

const CAPACITY_STEP_RATE_FIELDS = Object.freeze([
  'completedPerSec',
  'committedPerSec',
  'terminalCompletedPerSec',
  'conflictExhaustedPerSec',
  'conflictExhaustedRate',
  'rateDenominators',
]);

function capacityRateObservationsOf(step, profileClass) {
  if (profileClass === BENCHMARK_PROFILE_CLASS.SMOKE) return {};
  const rates = {};
  for (const field of CAPACITY_STEP_RATE_FIELDS) {
    if (step[field] !== undefined) rates[field] = step[field];
  }
  return rates;
}

function observationsOf(measured, registry, profileClass, calibration) {
  const {step} = measured;
  const timingCalibration = Object.freeze({...calibration,
    overhead: statementTraceOverhead(step ? step.records : measured.unissued.records,
      calibration.meanCostMs)});
  // The run's distinct statement texts; every attempt's timeline entries index it.
  const statementCatalog = Object.freeze([...registry.statementCatalog]);
  if (!step) {
    return Object.freeze({
      runStatus: measured.status,
      setup: measured.setup,
      warmup: measured.warmup,
      plannedOffered: measured.unissued.records.length,
      offered: measured.unissued.accounting.offered,
      requests: measured.unissued.records,
      accounting: measured.unissued.accounting,
      window: measured.unissued.window,
      executedOperationsDigest: computeExecutedOperationsDigest(measured.unissued.records),
      errorRate: null,
      statementCatalog,
      timingCalibration,
    });
  }
  return Object.freeze({
    runStatus: measured.status,
    setup: null,
    warmup: measured.warmup,
    openLoopProfileId: step.profileId,
    clock: step.clock,
    plannedOffered: measured.plannedOffered,
    offered: step.accounting.offered,
    requests: step.records,
    accounting: step.accounting,
    window: step.window,
    watchdog: step.watchdog,
    statementCatalog,
    timingCalibration,
    // A smoke run never carries a capacity metric.
    ...capacityRateObservationsOf(step, profileClass),
    quantileMethod: step.quantileMethod,
    latency: step.latency,
    attemptLatency: step.attemptLatency,
    unresolvedExcludedFromAttemptLatency: step.unresolvedExcludedFromAttemptLatency,
    maxLatencyMs: step.maxLatencyMs,
    errorRate: step.errorRate,
    executedOperationsDigest: step.executedOperationsDigest,
    lateCompletions: Object.freeze([...step.lateCompletions]),
    connections: Object.freeze({
      destroyedAfterUnresolvedOrTransportFailure: registry.destroyed,
      destroyFailures: Object.freeze([...registry.destroyFailures]),
      abortedInFlightAtWatchdog: measured.abortedInFlight,
    }),
  });
}

const SETUP_FAILURE_TEXT_FIELDS = Object.freeze(['failureClass', 'code', 'message']);

// The deployer's setup failure of a run that is never opened: typed like the
// run owner's own setupFailure (failureClass, sqlState, code, message).
function requireSetupFailure(value) {
  const typed = value && typeof value === 'object' &&
    arrayEvery(SETUP_FAILURE_TEXT_FIELDS, (field) => typeof value[field] === 'string' &&
      value[field] !== '') &&
    (value.sqlState === null || typeof value.sqlState === 'string');
  if (!typed) {
    throw new Error('an unopened benchmark run requires setupFailure ' +
      '{failureClass, sqlState, code, message}');
  }
  return Object.freeze({failureClass: value.failureClass, sqlState: value.sqlState,
    code: value.code, message: value.message});
}

// Open the system and measure, or record the setup failure the product
// answered with; an unopened run (options.setupFailure: the deployment never
// became ready) never connects.
async function openAndMeasure(options, context) {
  const {dispatch, dataset, workload, workloadPlan, rate, startedAtIso, registry} = context;
  const verifySeed = (loaded, setup) => verifyOltpLoadedDataset(dataset, loaded, setup);
  if (Object.hasOwn(options, 'setupFailure')) {
    const setup = requireSetupFailure(options.setupFailure);
    const loaded = {snapshot: null, error: 'run never opened'};
    return {system: {endpoint: null, discovery: null},
      resetMethod: OLTP_DATASET_PREPARATION_METHOD.NOT_PERFORMED,
      adapter: null, setupError: null, loaded, verification: await verifySeed(loaded, setup),
      measured: {status: RUN_STATUS.SETUP_FAILED, setup, warmup: null, step: null,
        reconciliation: null,
        unissued: unissuedMeasurement(workloadPlan, rate, startedAtIso)},
      provisioning: Object.freeze({status: 'not-reached', reason: setup.message})};
  }
  const drivers = await loadDefaultDrivers(options.drivers || {}, dispatch.system);
  const system = await openSystem(dispatch.system, options.connection, workload, registry,
    drivers);
  let adapter;
  try {
    adapter = await system.open();
  } catch (error) {
    const loaded = {snapshot: null, error: 'dataset not loaded'};
    const setup = setupFailure(error);
    return {system, adapter: null, loaded, verification: await verifySeed(loaded, setup),
      resetMethod: OLTP_DATASET_PREPARATION_METHOD.NOT_PERFORMED,
      measured: {status: RUN_STATUS.SETUP_FAILED, setup, warmup: null,
        step: null, reconciliation: null,
        unissued: unissuedMeasurement(workloadPlan, rate, startedAtIso)},
      provisioning: provisioningEvidenceOf(dispatch.system, null, error)};
  }
  const loaded = await observeOltpStateSnapshot(() => system.snapshot(adapter));
  // An unverified seed is never warmed up or measured: every planned request
  // stays unissued under the typed outcome.
  const verification = await verifySeed(loaded, null);
  const telemetryNodes = options.telemetryNodes ?? options.telemetryNodeAddresses ?? null;
  const measured = verification.status === OLTP_DATASET_VERIFICATION_STATUS.VERIFIED ?
    await measure({adapter, startedAtIso,
      outcomeAdapter: createBenchmarkOutcomeAdapter(adapter, registry), system, workloadPlan,
      rate, runtime: options.runtime || {}, evidence: {evidenceDir: options.evidenceDir},
      telemetryNodes}) :
    {status: RUN_STATUS.SEED_UNVERIFIED, setup: null, warmup: null, step: null,
      reconciliation: null, unissued: unissuedMeasurement(workloadPlan, rate, startedAtIso)};
  return {system, adapter, loaded, verification, measured,
    resetMethod: adapter.datasetPreparationMethod,
    provisioning: provisioningEvidenceOf(dispatch.system, adapter, null)};
}

async function executeScenarioARun(options) {
  const {dispatch, plan} = options;
  const profile = dispatch.profile;
  const workload = resolveWorkload(profile, plan);
  const rate = requireRate(plan);
  requirePlanPosition(plan);
  const workloadPlan = buildOltpBaselinePlan(workload);
  const dataset = buildOltpBaselineDataset(workload);
  const registry = createBenchmarkConnectionRegistry();
  const timingCalibration = await measureStatementTraceCalibration();
  const identity = planIdentity(profile, plan, workload, rate);
  const {system, adapter, verification, measured, provisioning, resetMethod} =
    await openAndMeasure(options, {dispatch, dataset, workload, workloadPlan, rate, registry,
      startedAtIso: new Date().toISOString()});
  const cleanup = await closeAdapter(adapter);
  return Object.freeze({
    adapterId: ADAPTER_ID[dispatch.system],
    plan: identity,
    deployment: Object.freeze({
      endpoint: system.endpoint,
      endpointDiscovery: system.discovery,
      dataset: Object.freeze({
        resetMethod,
        provisioning,
        verification,
      }),
    }),
    observations: observationsOf(measured, registry, profile.profileClass, timingCalibration),
    ...(measured.windowAlignedTelemetry ?
      {windowAlignedTelemetry: measured.windowAlignedTelemetry} : {}),
    correctness: Object.freeze({
      semanticGate: null,
      // An unobserved snapshot leaves no final state; the reason is kept.
      finalState: measured.reconciliation === null ||
        measured.reconciliation.status === OLTP_RECONCILIATION_STATUS.UNOBSERVED ?
        null : measured.reconciliation,
      finalStateObservation: finalStateObservationOf(measured),
    }),
    cleanup,
  });
}

export {
  ADAPTER_ID as BENCHMARK_SCENARIO_A_ADAPTER_ID,
  RUN_STATUS as BENCHMARK_RUN_STATUS,
  describeWorkloadIdentity as describeBenchmarkWorkloadIdentity,
  executeScenarioARun,
};

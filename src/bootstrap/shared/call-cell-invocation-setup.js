/**
 * Production assembly of the call-cell invocation path (sole owner).
 *
 * Composes the landed pieces against the real runtime at the SQL-runtime
 * handoff boundary — the one place both seed and join own the startup
 * owner, the final SQL engine, the system table cache, and the message
 * router together:
 *
 *   CallBindingRouteResolver (live system table cache)
 *     → createCallCellRoutingSurface (real ServiceDispatcher +
 *       CallCellStatementAdapter over the node's MessageRouter)
 *     → createCallCellBatchExecutor (engine parser, partition resolver,
 *       query executor — the engine's established consumer shapes)
 *     → createCallCellReduceCoordinator (guarded UPDATE grammar over the
 *       call_cell_reduce_slots / call_cell_reduce_results system tables
 *       through the engine's internal SQL path)
 *     → CallCellInvoker, assigned to the ServiceLifecycleCommandOwner so
 *       an authenticated pgwire CALL BINDING stops failing closed
 *       DEPENDENCY_REQUIRED and executes for real.
 *
 * The coordination session id deliberately routes through executeQuery
 * WITHOUT issuingServiceId attribution, mirroring the service-scoped
 * executeInternal (runtime-internal coordination must not distort the
 * data-affinity matrix). No feature flag: when the dependencies exist the
 * path is live, and every absent dependency stays the existing typed
 * fail-closed refusal.
 */

import {INITIAL_PARTITION_IDS} from '../system-table-schemas-constants.js';
import {TABLES} from '../../constants/index.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from '../../control-plane/control-plane-owner-fact-read.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../control-plane/control-plane-readiness-constants.js';
import {
  buildControlPlaneReadAuthority,
} from '../../control-plane/control-plane-system-table-gateway-read-contracts.js';
import {
  resolveControlPlaneQueryTimeoutMs,
} from '../../control-plane/timeout-budget.js';
import {CallBindingRouteResolver} from
  '../../service/call-binding-route-resolver.js';
import {createCallCellBatchExecutor} from
  '../../service/call-cell-batch-executor.js';
import {CallCellInvoker} from '../../service/call-cell-invoker.js';
import {createCallCellRoutingSurface} from
  '../../service/call-cell-routing-surface.js';
import {createCallActivationLeaseOwner} from
  '../../service/call-activation-lease-owner.js';
import {createCallPartitionTopology} from
  '../../service/call-partition-topology.js';
import {
  createCallCellReduceCoordinator,
} from '../../runtime/call-cell-reduce-coordinator.js';
import {createRequestCellCallBridge} from
  '../../service/request-cell-call-bridge.js';

const CALL_CELL_COORDINATION_SESSION = 'call-cell-reduce-coordination';
const ACTIVATION_LEASE_OWNER_FACT_FLOOR = Object.freeze({
  index: 0,
  partitionId: INITIAL_PARTITION_IDS[TABLES.CALL_ACTIVATION_LEASES],
  term: 0,
});
const SELECT_SQL_PREFIX = /^\s*SELECT\b/iu;
const CALL_CELL_INVOCATION_DEFAULT = Object.freeze({
  ACTIVATION_LEASE_MS: 120000,
  BATCH_BYTE_BOUND: 8388608,
  BATCH_ROW_BOUND: 4096,
  // ends-on: the target cell answers the call
  DEADLINE_MS: 90000,
  EMIT_BUDGET: 64,
  // Policy-owned bound for concurrent partition-local shard runs per
  // invocation (brief §2: system policy, never caller-selected).
  MAX_CONCURRENT_SHARD_RUNS: 8,
  NESTED_CALL_BUDGET: 64,
  PARTIAL_BYTE_LIMIT: 16777216,
  PARTIAL_LIMIT: 1024,
  RECLAIM_RETENTION_MS: 600000,
  REDUCE_LEASE_MS: 90000,
  SLOT_COUNT: 64,
});

function positiveIntegerOr(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

async function readActivationLeaseOwnerFact(sqlQueryEngine, sql, params) {
  const answer = await readOwnerFact(
    (_tableName, querySql, queryParams, readOptions) =>
      sqlQueryEngine.executeQuery(querySql, queryParams, {
        ownerFactFloor: readOptions.ownerFactFloor,
        readAuthority: buildControlPlaneReadAuthority({
          authoritativeReadMode: readOptions.authoritativeReadMode,
          leaderMode: readOptions.leaderMode,
          routingReadinessDimension: readOptions.routingReadinessDimension,
        }),
        requireLeader: true,
        routingReadinessDimension: readOptions.routingReadinessDimension,
        sessionId: CALL_CELL_COORDINATION_SESSION,
        timeoutMs: readOptions.timeoutMs,
      }),
    {
      deadline: {timeoutMs: resolveControlPlaneQueryTimeoutMs()},
      floor: ACTIVATION_LEASE_OWNER_FACT_FLOOR,
      params: Array.isArray(params) ? params : [],
      routingReadinessDimension:
        CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
      sql,
      tableName: TABLES.CALL_ACTIVATION_LEASES,
    },
  );
  if (answer.state !== OWNER_FACT_STATE.READY) {
    return {
      error: answer.reason,
      failureCode: answer.reason,
      rows: [],
      success: false,
    };
  }
  return {rows: ownerFactRows(answer), success: true};
}

/**
 * Assemble the call-cell invocation path and bind it to the lifecycle
 * command owner. Idempotent per owner: an already-attached invoker (or a
 * test-injected one) is never overwritten.
 *
 * @param {object} options
 * @param {object} options.serviceLifecycleCommandOwner the owner whose
 *   `callCellInvoker` dependency this attachment satisfies
 * @param {object} options.sqlQueryEngine the final runtime SQL engine
 * @param {Function} options.systemTableCacheProvider live cache accessor
 * @param {Function} options.messageRouterProvider live router accessor
 * @param {object} [options.wasmComponentDriver] the driver carrying the
 *   request-call bridge seam (setRequestCallBridge)
 * @param {object} [options.runtimeAccessPolicyOwner] outbound-call
 *   policy read surface for the request-call bridge
 * @param {object} [options.logger]
 * @param {object} [options.tunables] deployment-configured bounds
 *   (deadlineMs, maxAttempts, maxInFlight, maxInFlightPerTarget,
 *   batchRowBound, partialLimit, emitBudget, nestedCallBudget,
 *   reduceLeaseMs, slotCount)
 * @return {object|null} the attached invoker, or null when a dependency
 *   is absent (the owner keeps its typed fail-closed refusal)
 */
function resolveAttachmentDependencies(options) {
  const owner = options.serviceLifecycleCommandOwner || null;
  const sqlQueryEngine = options.sqlQueryEngine || null;
  const systemTableCacheProvider =
    typeof options.systemTableCacheProvider === 'function' ?
      options.systemTableCacheProvider :
      null;
  const messageRouterProvider =
    typeof options.messageRouterProvider === 'function' ?
      options.messageRouterProvider :
      null;
  if (!owner || !sqlQueryEngine || !systemTableCacheProvider ||
      !messageRouterProvider ||
      typeof sqlQueryEngine.queryExecutor?.resolvePartitionServiceCandidates !==
        'function') {
    return null;
  }
  return {messageRouterProvider, owner, sqlQueryEngine,
    systemTableCacheProvider};
}

// Composition-gated request-call bridge injection: only when the wasm
// component driver exposes the bridge seam AND the outbound-call policy
// read surface is composed does the driver receive a live bridge. Any
// absent piece injects nothing, so the worker's typed
// call_bridge_unavailable refusal stands.
function attachRequestCellCallBridge(options, invoker) {
  const wasmComponentDriver = options.wasmComponentDriver || null;
  const runtimeAccessPolicyOwner =
    options.runtimeAccessPolicyOwner || null;
  if (!invoker ||
      typeof wasmComponentDriver?.setRequestCallBridge !== 'function' ||
      typeof runtimeAccessPolicyOwner?.getOutboundCallPolicy !==
        'function') {
    return null;
  }
  const existingBridge = options.existingRequestCallBridge || null;
  const bridge = existingBridge ||
    createRequestCellCallBridge({
      callCellInvoker: invoker,
      deadlineDefaultMs: positiveIntegerOr(
        options.tunables?.deadlineMs,
        CALL_CELL_INVOCATION_DEFAULT.DEADLINE_MS),
      logger: options.logger,
      runtimeAccessPolicyOwner,
    });
  wasmComponentDriver.setRequestCallBridge(
    (bridgeCall) => bridge.invoke(bridgeCall),
    bridge,
  );
  options.onRequestCallBridgeAttached?.(bridge);
  return bridge;
}

function attachCallCellInvoker(options = {}) {
  const dependencies = resolveAttachmentDependencies(options);
  if (!dependencies) {
    return null;
  }
  const {messageRouterProvider, owner, sqlQueryEngine,
    systemTableCacheProvider} = dependencies;
  if (typeof owner.callCellInvoker?.invoke === 'function') {
    attachRequestCellCallBridge(options, owner.callCellInvoker);
    return owner.callCellInvoker;
  }
  const tunables = options.tunables || {};

  const routeResolver = new CallBindingRouteResolver({
    systemTableCacheProvider,
  });
  const routingSurface = createCallCellRoutingSurface({
    deadlineMs: positiveIntegerOr(
      tunables.deadlineMs, CALL_CELL_INVOCATION_DEFAULT.DEADLINE_MS),
    logger: options.logger,
    maxAttempts: tunables.maxAttempts,
    maxInFlight: tunables.maxInFlight,
    maxInFlightPerTarget: tunables.maxInFlightPerTarget,
    messageRouterProvider,
    routeResolver,
  });
  const batchExecutor = createCallCellBatchExecutor({
    partitionResolver: sqlQueryEngine.partitionResolver,
    partitionsProvider: (tableName) =>
      sqlQueryEngine.getTablePartitions(tableName),
    queryExecutor: sqlQueryEngine.queryExecutor,
    sqlParser: {parse: (sql) => sqlQueryEngine.parse(sql)},
  });
  const reduceCoordinator = createCallCellReduceCoordinator({
    coordinationTable: TABLES.CALL_CELL_REDUCE_SLOTS,
    executeInternal: (sql, params) => sqlQueryEngine.executeQuery(
      sql,
      params,
      {
        preferLeader: true,
        sessionId: CALL_CELL_COORDINATION_SESSION,
      },
    ),
    leaseMs: positiveIntegerOr(
      tunables.reduceLeaseMs,
      CALL_CELL_INVOCATION_DEFAULT.REDUCE_LEASE_MS),
    maxPartialBytes: positiveIntegerOr(
      tunables.partialByteLimit,
      CALL_CELL_INVOCATION_DEFAULT.PARTIAL_BYTE_LIMIT),
    nowProvider: () => Date.now(),
    onCoordinationMetric: options.onCoordinationMetric,
    resultTable: TABLES.CALL_CELL_REDUCE_RESULTS,
    slotCount: positiveIntegerOr(
      tunables.slotCount, CALL_CELL_INVOCATION_DEFAULT.SLOT_COUNT),
  });
  const activationLeases = createCallActivationLeaseOwner({
    executeInternal: (sql, params) => (
      SELECT_SQL_PREFIX.test(sql) ?
        readActivationLeaseOwnerFact(sqlQueryEngine, sql, params) :
        sqlQueryEngine.executeQuery(
          sql,
          params,
          {
            requireLeader: true,
            sessionId: CALL_CELL_COORDINATION_SESSION,
          },
        )
    ),
    leaseMs: positiveIntegerOr(
      tunables.activationLeaseMs,
      CALL_CELL_INVOCATION_DEFAULT.ACTIVATION_LEASE_MS),
    nowProvider: () => Date.now(),
  });
  const localNodeId = messageRouterProvider()?.nodeId || null;
  const invoker = new CallCellInvoker({
    activationLeases,
    localNodeId,
    logger: options.logger,
    activationRetryIntervalMs: tunables.activationRetryIntervalMs,
    activationWaitMs: tunables.activationWaitMs,
    batchByteBound: positiveIntegerOr(
      tunables.batchByteBound,
      CALL_CELL_INVOCATION_DEFAULT.BATCH_BYTE_BOUND),
    batchExecutor,
    batchRowBound: positiveIntegerOr(
      tunables.batchRowBound,
      CALL_CELL_INVOCATION_DEFAULT.BATCH_ROW_BOUND),
    partitionTopology: createCallPartitionTopology({sqlQueryEngine}),
    emitBudget: positiveIntegerOr(
      tunables.emitBudget, CALL_CELL_INVOCATION_DEFAULT.EMIT_BUDGET),
    nestedCallBudget: positiveIntegerOr(
      tunables.nestedCallBudget,
      CALL_CELL_INVOCATION_DEFAULT.NESTED_CALL_BUDGET),
    maxConcurrentShardRuns: positiveIntegerOr(
      tunables.maxConcurrentShardRuns,
      CALL_CELL_INVOCATION_DEFAULT.MAX_CONCURRENT_SHARD_RUNS),
    // Optional deployment observability sink: one frozen record per
    // invocation (concurrency, locality, durations, failure code).
    onInvocationTelemetry: options.onInvocationTelemetry,
    partialByteLimit: positiveIntegerOr(
      tunables.partialByteLimit,
      CALL_CELL_INVOCATION_DEFAULT.PARTIAL_BYTE_LIMIT),
    partialLimit: positiveIntegerOr(
      tunables.partialLimit, CALL_CELL_INVOCATION_DEFAULT.PARTIAL_LIMIT),
    reclaimRetentionMs: positiveIntegerOr(
      tunables.reclaimRetentionMs,
      CALL_CELL_INVOCATION_DEFAULT.RECLAIM_RETENTION_MS),
    reduceCoordinator,
    routeResolver,
    statementAdapter: routingSurface.statementAdapter,
  });
  owner.callCellInvoker = invoker;
  attachRequestCellCallBridge(options, invoker);
  return invoker;
}

export {
  CALL_CELL_COORDINATION_SESSION,
  attachCallCellInvoker,
};

/**
 * Per-node routing views for the Call Cell partition-fence re-plan witness
 * (Quest call-cell-partition-fence-replan, r5 r002 measurement:3:5).
 *
 * Four nodes reuse the two-node production composition's building blocks
 * (real RuntimeServiceHandlerSetup handlers, real attachCallCellInvoker,
 * real WASI Cells, real per-partition SQLite), but each node owns its OWN
 * SystemTableCache and SQLQueryEngine. The dispatcher's partition topology
 * (CallPartitionTopology.resolveShardHost) therefore reads only the
 * dispatcher's canonical view, and each receiver's
 * assertPartitionFenceCurrent reads only its own view, exactly as on a
 * cluster where a non-member's CDC lags the partition members' local
 * leader projection.
 *
 * Default r5 shape: the shard partition (epoch 16/16, NORMAL) has cohort
 * {01, 05, 07}; the dispatcher 06 (non-member, request Cell + invoker)
 * still names 01 as leader; 01, 05 and 07 already name 05. A Call Cell
 * replica is ready on every node. `advanceDispatcherView` is the CDC
 * delivery that moves the dispatcher's own view; it is the only writer of
 * the dispatcher's partition rows after composition.
 *
 * Substitutions (evidence ceiling): one in-process router stands in for
 * the transport; partition members share one SQLite store per partition
 * (replicated data); the canonical leader is the published partitions row
 * plus partition service rows, not a live Raft group.
 */

import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION, TABLES} from '../../src/constants/index.js';
import {UNIFIED_SERVICE_TYPE} from
  '../../src/constants/unified-service-lifecycle.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_STALE_KIND,
} from '../../src/service/call-cell-routing-contract.js';
import {managedTimeout} from '../../src/test-helpers/managed-timers.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {
  DECLARED_TABLE,
  PARTITION_ONE,
  PARTITION_TWO,
  createDeploymentRows,
  createInvokerAttachment,
  createNode,
  createPartitionStores,
  createSharedMessageRouter,
  seedTableRouting,
} from './call-cell-two-node-deployment-fixture.js';

const LEADER_MOVE_NODE = Object.freeze({
  DISPATCHER: 'replan-node-06',
  FOLLOWER: 'replan-node-07',
  NEW_LEADER: 'replan-node-05',
  STALE_LEADER: 'replan-node-01',
});
const ALL_NODES = Object.freeze([
  LEADER_MOVE_NODE.STALE_LEADER,
  LEADER_MOVE_NODE.NEW_LEADER,
  LEADER_MOVE_NODE.DISPATCHER,
  LEADER_MOVE_NODE.FOLLOWER,
]);
const MOVED_PARTITION = PARTITION_ONE;
const SIBLING_PARTITION = PARTITION_TWO;
const PARTITION_EPOCH = 16;
const PARTITION_STATE_NORMAL = 'NORMAL';
const PARTITION_SERVICE_TYPE = 'partition';
const PARTITION_SERVICE_STATUS = 'active';
const RAFT_ROLE = Object.freeze({FOLLOWER: 'follower', LEADER: 'leader'});
const RUN_EXPORT = 'run';
const NODE_START_BATCH = 2;
const DISPATCHER_VIEW_LAG_AFTER_REFUSAL_MS = 600;
const COHORT_BY_PARTITION = Object.freeze({
  [MOVED_PARTITION]: Object.freeze([
    LEADER_MOVE_NODE.STALE_LEADER,
    LEADER_MOVE_NODE.NEW_LEADER,
    LEADER_MOVE_NODE.FOLLOWER,
  ]),
  [SIBLING_PARTITION]: Object.freeze([LEADER_MOVE_NODE.FOLLOWER]),
});
// Key ranges: one shard owns the whole key space; two shards split at '5'
// exactly as the two-node composition does.
const RANGES_BY_SHARD_COUNT = Object.freeze({
  1: Object.freeze({[MOVED_PARTITION]: Object.freeze({end: null, start: null})}),
  2: Object.freeze({
    [MOVED_PARTITION]: Object.freeze({end: '5', start: null}),
    [SIBLING_PARTITION]: Object.freeze({end: null, start: '5'}),
  }),
});
// Each receiver's own canonical view of the moved partition's leader in
// the r5 shape: the members already project the new leader locally.
const DEFAULT_RECEIVER_LEADERS = Object.freeze({
  [LEADER_MOVE_NODE.FOLLOWER]: LEADER_MOVE_NODE.NEW_LEADER,
  [LEADER_MOVE_NODE.NEW_LEADER]: LEADER_MOVE_NODE.NEW_LEADER,
  [LEADER_MOVE_NODE.STALE_LEADER]: LEADER_MOVE_NODE.NEW_LEADER,
});
const ACTIVATION_LEASE_PARTITION = `${TABLES.CALL_ACTIVATION_LEASES}-p1`;
const COORDINATION_PRIMARY_KEYS = Object.freeze({
  [TABLES.CALL_ACTIVATION_LEASES]: 'lease_id',
  [TABLES.CALL_CELL_REDUCE_RESULTS]: 'result_id',
  [TABLES.CALL_CELL_REDUCE_SLOTS]: 'invocation_id',
});

function createMonotonicClock() {
  let last = Date.now();
  return () => {
    last = Math.max(last + 1, Date.now());
    return last;
  };
}

// One CDC delivery of a partition view: the table's active partition-set
// epoch, the published partitions row, and every member's partition
// service row with its raft role. Fields absent from `view` keep the r5
// defaults (epoch 16/16, NORMAL).
function applyPartitionView(cache, nextUpdatedAt, view) {
  const updatedAt = nextUpdatedAt();
  const partitionVersion = view.partitionVersion ?? PARTITION_EPOCH;
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.UPSERT, {
    active_partition_version: view.activePartitionVersion ?? PARTITION_EPOCH,
    primary_key: 'id',
    table_id: DECLARED_TABLE,
    table_name: DECLARED_TABLE,
    updated_at: updatedAt,
  });
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPSERT, {
    leader_node_id: view.leaderNodeId,
    partition_id: view.partitionId,
    partition_key_end: view.range?.end ?? null,
    partition_key_start: view.range?.start ?? null,
    partition_version: partitionVersion,
    state: view.state ?? PARTITION_STATE_NORMAL,
    table_name: DECLARED_TABLE,
    updated_at: updatedAt,
  });
  for (const memberNodeId of COHORT_BY_PARTITION[view.partitionId]) {
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPSERT, {
      address: `${memberNodeId}/partition/${view.partitionId}`,
      node_id: memberNodeId,
      partition_id: view.partitionId,
      raft_role: memberNodeId === view.leaderNodeId ?
        RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER,
      service_id: `${view.partitionId}-${memberNodeId}`,
      service_type: PARTITION_SERVICE_TYPE,
      status: PARTITION_SERVICE_STATUS,
      updated_at: updatedAt,
    });
  }
}

function upsertCallReplicaRow(cache, nodeId, replicaId) {
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPSERT, {
    created_at: Date.now(),
    node_id: nodeId,
    service_id: replicaId,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    status: ReplicaStatus.ACTIVE,
    updated_at: Date.now(),
  });
}

function seedNodeView(cache, nextUpdatedAt, {
  leaderByPartition, ranges, readyReplicaNodes, replicaByNode, rows,
}) {
  for (const [tableName, primaryKey] of
    Object.entries(COORDINATION_PRIMARY_KEYS)) {
    const partitionId = `${tableName}-p1`;
    seedTableRouting(cache, tableName, [partitionId], {
      hostByPartition: {[partitionId]: LEADER_MOVE_NODE.DISPATCHER},
      primaryKey,
    });
  }
  for (const [partitionId, leaderNodeId] of Object.entries(leaderByPartition)) {
    applyPartitionView(cache, nextUpdatedAt, {
      leaderNodeId, partitionId, range: ranges[partitionId],
    });
  }
  cache.applySystemTableChange(
    TABLES.SERVICE_BINDINGS, CDC_OPERATION.UPSERT, rows.bindingRow);
  cache.applySystemTableChange(
    TABLES.SERVICE_DEFINITIONS, CDC_OPERATION.UPSERT, rows.definition);
  for (const nodeId of readyReplicaNodes) {
    upsertCallReplicaRow(cache, nodeId, replicaByNode[nodeId]);
  }
}

function localPartitionServicesFor(partitionStores, nodeId, shardPartitions) {
  const services = new Map();
  for (const partitionId of shardPartitions) {
    if (!COHORT_BY_PARTITION[partitionId].includes(nodeId)) continue;
    const database = partitionStores.databases.get(partitionId);
    services.set(partitionId, {
      executeQuery: async (sql, params = []) => {
        const rowsRead = database.prepare(sql).all(...params);
        return {count: rowsRead.length, partitionId, rows: rowsRead,
          success: true};
      },
      initialized: true,
      partitionId,
    });
  }
  return services;
}

function describeCallCellDelivery(address, message) {
  const payload = message?.payload;
  if (payload?.type !== CALL_CELL_ROUTE_MESSAGE_TYPE) return null;
  return {
    deliveredAtMs: Date.now(),
    exportName: payload.invocation?.exportName ?? null,
    fence: payload.partitionFence ?? null,
    invocationId: payload.invocation?.id ?? null,
    nodeId: address.split('/')[0],
    outcome: null,
    partitionId: payload.partitionId ?? null,
    processed: false,
  };
}

function isPartitionFenceRefusal(delivery) {
  return delivery?.outcome?.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
    delivery.outcome.staleKind === CALL_CELL_STALE_KIND.PARTITION_FENCE &&
    delivery.outcome.invoked === false;
}

// Rebuild a delivered answer under a test-controlled outcome (the forged
// receiver answer of an "already executed" control).
function replaceDeliveredOutcome(envelope, outcomeOverrides) {
  return buildDeliveryEnvelope({acknowledged: true}, {
    ...envelope.answer,
    invocationOutcome: {
      ...envelope.answer.invocationOutcome,
      ...outcomeOverrides,
    },
  });
}

// The shared in-process router, observed: every Call Cell delivery is
// recorded per receiving node with its fence and the receiver's typed
// outcome, and `onCallCellDelivery` may replace the delivered envelope or
// throw (a lost answer). Activation-lease writes trigger `onLeaseWrite`.
function createObservedRouter(partitionStores, hooks) {
  const baseRouter = createSharedMessageRouter(partitionStores);
  const deliveries = [];
  return {
    deliveries,
    router: {
      nodeId: LEADER_MOVE_NODE.DISPATCHER,
      partitionQueryDeliveries: baseRouter.partitionQueryDeliveries,
      register: (address, handler) => baseRouter.register(address, handler),
      send: baseRouter.send,
      async deliver(address, message, deliverOptions) {
        const record = describeCallCellDelivery(address, message);
        const envelope =
          await baseRouter.deliver(address, message, deliverOptions);
        if (!record) {
          if (address.split('/')[2] === ACTIVATION_LEASE_PARTITION) {
            hooks.onLeaseWrite();
          }
          return envelope;
        }
        record.outcome = envelope.answer?.invocationOutcome ?? null;
        record.processed = envelope.answer?.processed === true;
        deliveries.push(record);
        const replaced = await hooks.onCallCellDelivery?.(record, envelope);
        return replaced ?? envelope;
      },
    },
  };
}

/**
 * After the FIRST partition-fence refusal, deliver the dispatcher's own CDC
 * view change `viewChange` once, `lagMs` later (r5: n01 refused at
 * 05:29:39.121 and n06's next CDC catch-up hydration completed at
 * 05:29:39.719). `onRefusal(delivery, envelope)` may replace the refusal
 * envelope or throw (lost answer) after the view change is scheduled.
 * Pass `observed.onCallCellDelivery` to the composition and set
 * `observed.deployment` once composed.
 *
 * @param {object} testContext node:test context
 * @param {object} viewChange advanceDispatcherView argument
 * @param {object} [options] {lagMs, onRefusal}
 * @return {object} observation record
 */
function scheduleDispatcherViewAfterRefusal(testContext, viewChange, options = {}) {
  let resolveViewAdvanced;
  const observed = {
    deployment: null,
    refusedAtMs: null,
    viewAdvanced: new Promise((resolve) => {
      resolveViewAdvanced = resolve;
    }),
    viewAdvancedAtMs: null,
  };
  observed.onCallCellDelivery = (delivery, envelope) => {
    if (observed.refusedAtMs !== null || !isPartitionFenceRefusal(delivery)) {
      return undefined;
    }
    observed.refusedAtMs = delivery.deliveredAtMs;
    managedTimeout({teardown: (cleanup) => testContext.after(cleanup)}, () => {
      observed.viewAdvancedAtMs = Date.now();
      observed.deployment.advanceDispatcherView(viewChange);
      resolveViewAdvanced();
    }, options.lagMs ?? DISPATCHER_VIEW_LAG_AFTER_REFUSAL_MS);
    return options.onRefusal?.(delivery, envelope);
  };
  return observed;
}

// Direct CALL invocation through the attached invoker, capturing either
// the result or the typed failure and when it settled.
async function invokeDirectCall(invoker, request) {
  try {
    const resultJson = await invoker.invoke(request);
    return {failure: null, resultJson, settledAtMs: Date.now()};
  } catch (failure) {
    return {failure, resultJson: null, settledAtMs: Date.now()};
  }
}

/**
 * Compose the four-node leader-move deployment.
 *
 * @param {object} testContext node:test context (teardown via after)
 * @param {object} options
 * @param {Uint8Array} options.componentBytes deployed call-cell component
 * @param {string[]} [options.shardPartitions] planned shard partitions:
 *   [moved] (the r5 single-shard shape, default) or [moved, sibling]
 * @param {string} [options.dispatcherLeader] the dispatcher's initial view
 *   of the moved partition's leader (default: the stale leader 01)
 * @param {object} [options.receiverLeaders] per-receiver own view of the
 *   moved partition's leader (defaults: every member names 05)
 * @param {string[]} [options.readyReplicaNodes] nodes with a ready Call
 *   Cell replica (default: all four)
 * @param {Function} [options.onCallCellDelivery] (record, envelope) hook
 * @param {Function} [options.onRunEntered] receiver run-entry seam
 * @return {Promise<object>} the composed deployment
 */
async function composePartitionLeaderMoveDeployment(testContext, options) {
  const shardPartitions = options.shardPartitions ?? [MOVED_PARTITION];
  const ranges = RANGES_BY_SHARD_COUNT[shardPartitions.length];
  const receiverLeaders = {...DEFAULT_RECEIVER_LEADERS,
    ...options.receiverLeaders};
  const dispatcherLeader =
    options.dispatcherLeader ?? LEADER_MOVE_NODE.STALE_LEADER;
  const readyReplicaNodes = options.readyReplicaNodes ?? ALL_NODES;
  const nextUpdatedAt = createMonotonicClock();
  const partitionStores = createPartitionStores();
  const rows = createDeploymentRows();
  const replicaByNode = Object.fromEntries(ALL_NODES.map(
    (nodeId, index) => [nodeId, `${rows.serviceId}-r${index + 1}`]));
  const views = {};
  const nodes = {};
  const activatedNodes = [];

  function activateReplica(nodeId) {
    if (activatedNodes.includes(nodeId)) return;
    activatedNodes.push(nodeId);
    nodes[nodeId].runtimeServiceHandler.localReplicas.set(
      replicaByNode[nodeId], {
        entityId: rows.serviceId,
        replicaHandle: {serviceId: rows.serviceId},
        status: ReplicaStatus.ACTIVE,
      });
    for (const view of Object.values(views)) {
      upsertCallReplicaRow(view.cache, nodeId, replicaByNode[nodeId]);
    }
  }

  function readActivationLeaseNodes() {
    return partitionStores.databases.get(ACTIVATION_LEASE_PARTITION)
      .prepare(`SELECT node_id FROM ${TABLES.CALL_ACTIVATION_LEASES}`)
      .all()
      .map((lease) => lease.node_id);
  }

  const {deliveries, router: messageRouter} = createObservedRouter(
    partitionStores, {
      onCallCellDelivery: options.onCallCellDelivery,
      // The activation executor seam: a lease naming a node without a
      // ready replica makes that replica ready there (the planner pin
      // consumption itself is proven by the missing-cell activation test).
      onLeaseWrite: () => {
        for (const nodeId of readActivationLeaseNodes()) {
          if (!readyReplicaNodes.includes(nodeId)) activateReplica(nodeId);
        }
      },
    });

  for (const nodeId of ALL_NODES) {
    const cache = new SystemTableCache();
    const leaderByPartition = Object.fromEntries(shardPartitions.map(
      (partitionId) => [partitionId, partitionId === MOVED_PARTITION ?
        (nodeId === LEADER_MOVE_NODE.DISPATCHER ?
          dispatcherLeader : receiverLeaders[nodeId]) :
        LEADER_MOVE_NODE.FOLLOWER]));
    seedNodeView(cache, nextUpdatedAt, {
      leaderByPartition, ranges, readyReplicaNodes, replicaByNode, rows,
    });
    const engine = new SQLQueryEngine({
      autoStartDistributedTransactionRecovery: false,
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter,
      nodeId,
      systemCache: cache,
    });
    views[nodeId] = {cache, engine};
  }
  // Cell runtime start (component transpile + worker spawn, ~3.7 s each)
  // dominates composition time; start at most two at once.
  for (let index = 0; index < ALL_NODES.length; index += NODE_START_BATCH) {
    await Promise.all(ALL_NODES.slice(index, index + NODE_START_BATCH)
      .map(async (nodeId) => {
        nodes[nodeId] = await createNode({
          componentBytes: options.componentBytes,
          localPartitionServices: localPartitionServicesFor(
            partitionStores, nodeId, shardPartitions),
          messageRouter,
          nodeId,
          onRunEntered: options.onRunEntered,
          replicaId: replicaByNode[nodeId],
          serviceId: rows.serviceId,
          sqlQueryEngine: views[nodeId].engine,
          systemTableCache: views[nodeId].cache,
        });
        if (!readyReplicaNodes.includes(nodeId)) {
          nodes[nodeId].runtimeServiceHandler.localReplicas.delete(
            replicaByNode[nodeId]);
        }
      }));
  }
  testContext.after(async () => {
    for (const node of Object.values(nodes)) {
      await node.cellRuntime.stop(rows.serviceId);
    }
    partitionStores.close();
    for (const view of Object.values(views)) await view.engine.shutdown();
  });

  const dispatcherView = views[LEADER_MOVE_NODE.DISPATCHER];
  return {
    // The CDC delivery that advances ONLY the dispatcher's own view of
    // the moved partition (leader, state or epoch).
    advanceDispatcherView(viewChange) {
      applyPartitionView(dispatcherView.cache, nextUpdatedAt, {
        partitionId: MOVED_PARTITION,
        range: ranges[MOVED_PARTITION],
        ...viewChange,
      });
    },
    attachInvoker: createInvokerAttachment({
      engine: dispatcherView.engine,
      messageRouter,
      systemTableCache: dispatcherView.cache,
    }),
    deliveries,
    dispatcherCache: dispatcherView.cache,
    messageRouter,
    nodes,
    partitionStores,
    readActivationLeaseNodes,
    rows,
    runCounts() {
      return Object.fromEntries(ALL_NODES.map((nodeId) => [nodeId,
        nodes[nodeId].runtimeInvocationOwner.invocations.run.length]));
    },
    runDeliveries() {
      return deliveries.filter((delivery) => delivery.exportName === RUN_EXPORT);
    },
  };
}

export {
  LEADER_MOVE_NODE,
  MOVED_PARTITION,
  PARTITION_EPOCH,
  SIBLING_PARTITION,
  composePartitionLeaderMoveDeployment,
  invokeDirectCall,
  isPartitionFenceRefusal,
  replaceDeliveredOutcome,
  scheduleDispatcherViewAfterRefusal,
};

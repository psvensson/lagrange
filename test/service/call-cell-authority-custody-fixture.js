/**
 * Shared test fixtures for Wave 1A (B-R1A) authority, multi-node reservation
 * conservation, custody backpressure, and deadline/abort contract witnesses.
 */

import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {HEALTH_STATUS, RuntimeDriver} from '../../src/runtime/runtime-driver.js';
import {
  RuntimeDriverRegistry,
} from '../../src/runtime/runtime-driver-registry.js';
import {
  ServiceRuntimeLifecycle,
} from '../../src/runtime/service-runtime-lifecycle.js';
import {
  handleCallCellInvocation,
} from '../../src/node/runtime-service-call-cell-handler.js';
import {
  CALL_CELL_FUSED_REDUCE_STATUS,
  prepareFusedReduceInputs,
} from '../../src/service/call-cell-fused-reduce-contract.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
} from '../../src/service/call-cell-routing-contract.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CallCellStatementAdapter,
} from '../../src/service/call-cell-statement-adapter.js';
import {
  createRequestCellCallBridge,
} from '../../src/service/request-cell-call-bridge.js';

const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-1',
  roles: Object.freeze(['application']),
  tenantId: 'tenant-1',
});

function makeStubCoordinator() {
  const partials = new Map();
  let seedCount = 0;
  return {
    coordinator: {
      acquireReduceLease: async () => {},
      publishFinalSnapshot: async () => {},
      publishPartial: async (invId, slotId, _rep, partialJson) => {
        if (!partials.has(invId)) partials.set(invId, new Map());
        partials.get(invId).set(slotId, JSON.parse(partialJson));
      },
      resolveCompletePartialSet: async (invId, slotIds) => {
        const merged = [];
        for (const slotId of slotIds) {
          for (const entry of partials.get(invId)?.get(slotId) || []) {
            merged.push([entry.groupKey, entry.aggValue]);
          }
        }
        return {partials: merged, witness: {slotCount: slotIds.length}};
      },
      seedInvocation: async () => {
        seedCount += 1;
      },
    },
    getSeedCount: () => seedCount,
  };
}

function makeInvokerFixture(overrides = {}) {
  const {coordinator, getSeedCount} = makeStubCoordinator();
  const dispatched = [];
  const leasesPublished = [];
  let topologyCalls = 0;
  const shards = overrides.shards || [{partitionId: 'p1'}];
  const statementAdapter = overrides.statementAdapter || {
    invoke: async (req) => {
      dispatched.push(req);
      if (overrides.adapterInvoke) {
        return overrides.adapterInvoke(req, dispatched.length);
      }
      if (req.exportName === 'reduce') {
        return {componentResult: '{"ok":true}', replicaId: 'rep-1'};
      }
      return {
        componentResult: '{"done":true}',
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
        replicaId: 'rep-1',
      };
    },
  };
  const invoker = new CallCellInvoker({
    activationLeases: overrides.activationLeases ?? {
      publishActivationLease: async (serviceId, hostNodeId) => {
        leasesPublished.push({hostNodeId, serviceId});
        const nowMs = overrides.nowProvider ? overrides.nowProvider() : Date.now();
        return Object.freeze({
          leaseExpiresAt: nowMs + 60_000,
          leaseId: `${serviceId}@${hostNodeId}`,
        });
      },
    },
    activationRetryIntervalMs: overrides.activationRetryIntervalMs ?? 5,
    activationWaitMs: overrides.activationWaitMs ?? 200,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({shards, tableName: 'items'}),
    },
    batchRowBound: 64,
    emitBudget: 16,
    maxConcurrentShardRuns: overrides.maxConcurrentShardRuns ?? 4,
    nestedCallBudget: overrides.nestedCallBudget ?? 16,
    nowProvider: overrides.nowProvider,
    pagedExecution: Boolean(overrides.pagedExecution),
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => {
        topologyCalls += 1;
        return Object.freeze({
          activePartitionVersion: 1,
          hostNodeId: `node-${partitionId}`,
          partitionId,
          partitionVersion: topologyCalls,
        });
      },
    },
    reduceCoordinator: coordinator,
    routeResolver: {
      resolve: (req) => Object.freeze({
        bindingVersionId: 'bv-1',
        name: req.name,
        replicaId: 'rep-1',
        serviceId: 'svc-1',
        statement: 'SELECT id FROM items',
        targetNodeId: req.hostNodeId || 'node-p1',
        tenantId: SECURITY_CONTEXT.tenantId,
      }),
    },
    statementAdapter,
  });
  return {dispatched, getSeedCount, invoker, leasesPublished};
}

function createTwoNodeCluster({
  mixedOpBShards = false,
  nodeABridgeOptions = {},
  nodeBBridgeOptions = {},
  onExecuteOnNode,
}) {
  const shardHosts = {
    items_a_p0: {hostNodeId: 'node-A', tableName: 'items_a'},
    items_b_p0: {
      hostNodeId: mixedOpBShards ? 'node-A' : 'node-B',
      tableName: 'items_b',
    },
    items_b_p1: {hostNodeId: 'node-B', tableName: 'items_b'},
    items_c_p0: {hostNodeId: 'node-C', tableName: 'items_c'},
  };
  const baseRoutes = {
    'op-a': {
      bindingVersionId: 'bv-a', name: 'op-a', serviceId: 'svc-A',
      statement: 'SELECT id FROM items_a', tenantId: SECURITY_CONTEXT.tenantId,
    },
    'op-b': {
      bindingVersionId: 'bv-b', name: 'op-b', serviceId: 'svc-B',
      statement: 'SELECT id FROM items_b', tenantId: SECURITY_CONTEXT.tenantId,
    },
    'op-c': {
      bindingVersionId: 'bv-c', name: 'op-c', serviceId: 'svc-C',
      statement: 'SELECT id FROM items_c', tenantId: SECURITY_CONTEXT.tenantId,
    },
  };
  const defaultHostForOp = {'op-a': 'node-A', 'op-b': 'node-B', 'op-c': 'node-C'};
  const resolveRoute = (req) => {
    const base = baseRoutes[req.name];
    const targetNodeId = req.hostNodeId || defaultHostForOp[req.name];
    return Object.freeze({
      ...base,
      nodeId: targetNodeId,
      replicaId: `${base.serviceId}-${targetNodeId}`,
      targetNodeId,
    });
  };
  const policyOwner = {
    getOutboundCallPolicy: async () => Object.freeze({
      calls: Object.freeze(['op-a', 'op-b', 'op-c']),
      status: 'resolved',
    }),
  };
  const handlers = new Map();
  const dispatchedToNode = {A: 0, B: 0, C: 0};

  function buildNode(nodeId, bridgeOptions) {
    const adapter = new CallCellStatementAdapter({
      routeResolver: {resolve: resolveRoute},
      serviceDispatcher: {
        dispatch: async (envelope) => {
          const targetNodeId = envelope.payload.route.targetNodeId;
          const shortKey = targetNodeId.slice(-1);
          dispatchedToNode[shortKey] = (dispatchedToNode[shortKey] || 0) + 1;
          const answer = await handleCallCellInvocation(
            handlers.get(targetNodeId),
            envelope,
          );
          return {answer};
        },
      },
    });
    const {coordinator} = makeStubCoordinator();
    const invoker = new CallCellInvoker({
      batchExecutor: {
        executeBatches: async () => [],
        planShards: (req) => {
          const match = /FROM\s+(\w+)/iu.exec(req.statement);
          const tableName = match ? match[1] : 'items_a';
          const shards = mixedOpBShards && tableName === 'items_b' ?
            [{partitionId: 'items_b_p0'}, {partitionId: 'items_b_p1'}] :
            [{partitionId: `${tableName}_p0`}];
          return {shards, tableName};
        },
      },
      batchRowBound: 64,
      emitBudget: 16,
      nestedCallBudget: 100,
      partitionTopology: {
        resolveShardHost: (_table, partitionId) => Object.freeze({
          activePartitionVersion: 1,
          hostNodeId: shardHosts[partitionId]?.hostNodeId || nodeId,
          partitionId,
          partitionVersion: 1,
        }),
      },
      reduceCoordinator: coordinator,
      routeResolver: {resolve: resolveRoute},
      statementAdapter: adapter,
    });
    const bridge = createRequestCellCallBridge({
      callCellInvoker: invoker,
      maxConcurrentCalls: 16,
      maxFanOutConcurrency: 16,
      maxNestedCalls: 100,
      maxNestedDepth: 10,
      runtimeAccessPolicyOwner: policyOwner,
      ...bridgeOptions,
    });
    const replicaMap = new Map();
    for (const base of Object.values(baseRoutes)) {
      const repId = `${base.serviceId}-${nodeId}`;
      replicaMap.set(repId, {
        entityId: base.serviceId,
        replicaHandle: {serviceId: base.serviceId},
        status: ReplicaStatus.ACTIVE,
      });
    }
    const localPartitions = new Map();
    for (const [partId, info] of Object.entries(shardHosts)) {
      if (info.hostNodeId === nodeId) {
        localPartitions.set(partId, {
          executeQuery: async () => ({rows: [{id: 1}], success: true}),
          initialized: true,
        });
      }
    }
    const handler = {
      callBindingRouteResolver: {
        assertSelectedRoute: (_req, selected) => selected,
      },
      cdcIntegrationService: {
        sqlQueryEngine: {
          getTableInfo: (name) => ({active_partition_version: 1, table_name: name}),
          parse: (sql) => new SQLParser(sql).parse(),
          queryExecutor: {
            buildSelectSQL: (ast) => `SELECT id FROM ${ast.from.table}`,
            getCanonicalPartitionLeaderRoutingState: (key) => ({
              canonicalLeaderNodeId: shardHosts[key]?.hostNodeId ?? null,
            }),
            getPartitionRecord: (key) => shardHosts[key]?.hostNodeId === nodeId ? {
              leader_node_id: nodeId,
              partition_id: key,
              partition_version: 1,
              state: 'NORMAL',
              table_name: shardHosts[key].tableName,
            } : null,
          },
          resolveActivePartitionVersion: (info) => info?.active_partition_version ?? null,
        },
      },
      localReplicas: replicaMap,
      nodeId,
      partitionServicesProvider: () => localPartitions,
      requestCallBridge: bridge,
      serviceRuntimeLifecycle: {
        health: async () => ({status: HEALTH_STATUS.HEALTHY}),
        invoke: async (_handle, invocation) => {
          if (invocation.exportName === 'reduce') {
            return {partials: [], result: JSON.stringify(invocation.args[0])};
          }
          const runOutcome = await onExecuteOnNode({bridge, invocation, nodeId});
          if (!invocation.fusedReduce) return runOutcome;
          const prepared = prepareFusedReduceInputs({
            formattedPartials: runOutcome.partials || [],
            invocationId: invocation.invocationId,
            pageMeta: invocation.fusedReduce.pageMeta,
            partitionId: invocation.executingPartitionId ?? null,
            rawRunResult: runOutcome.result,
            route: invocation.fusedReduce.route,
            spec: invocation.fusedReduce.spec,
            userArgumentsJson: invocation.fusedReduce.userArgumentsJson,
          });
          return {
            ...runOutcome,
            fusedReduce: {
              componentResult: JSON.stringify(prepared.encodedPartials),
              inputPartialsDigest: prepared.inputPartialsDigest,
              replicaId: prepared.replicaId,
              status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
            },
          };
        },
      },
      systemTableCache: {
        get: (table, key) => {
          if (table === 'partitions' && shardHosts[key]?.hostNodeId === nodeId) {
            return {
              leader_node_id: nodeId,
              partition_id: key,
              partition_version: 1,
              state: 'NORMAL',
              table_name: shardHosts[key].tableName,
            };
          }
          if (table === 'tables') {
            return {active_partition_version: 1, table_name: key};
          }
          return null;
        },
      },
    };
    handlers.set(nodeId, handler);
    return {bridge, handler, invoker};
  }

  const nodeA = buildNode('node-A', nodeABridgeOptions);
  const nodeB = buildNode('node-B', nodeBBridgeOptions);
  const nodeC = buildNode('node-C', {});
  return {dispatchedToNode, nodeA, nodeB, nodeC};
}

function createFailingWasmLifecycle(driverErr) {
  class FailingWasmDriver extends RuntimeDriver {
    constructor() {
      super('wasm_component');
    }

    async health() {
      return {status: HEALTH_STATUS.HEALTHY};
    }

    async invoke() {
      throw driverErr;
    }
  }
  const registry = new RuntimeDriverRegistry();
  registry.register(new FailingWasmDriver());
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  lifecycle.setQueryExecutorFactory(() => {
    const exec = async (sql) => (
      sql.trim().startsWith('SELECT') ?
        {rows: [], success: true} :
        {affectedRows: 1, success: true}
    );
    exec.executeInternal = exec;
    return exec;
  });
  const replicaHandle = {
    definition: {
      id: 'svc-1',
      runtime_kind: 'wasm_component',
      runtime_ref: 'wasm/test.wasm',
      service_id: 'svc-1',
      tenant_id: SECURITY_CONTEXT.tenantId,
    },
    runtimeKind: 'wasm_component',
    serviceId: 'svc-1',
  };
  return {lifecycle, replicaHandle};
}

export {
  SECURITY_CONTEXT,
  createFailingWasmLifecycle,
  createTwoNodeCluster,
  makeInvokerFixture,
};

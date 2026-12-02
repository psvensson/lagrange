/**
 * Wave 1A (B-R1A) contract witnesses:
 *   1. Stale-target retry authority (`callFailureProvesNoExecution`),
 *      pre-worker routing refusal classification, and dispatcher deadline mapping.
 *   2. Multi-node reservation conservation across independent physical nodes
 *      (call budget, partial bytes, concurrency, usage reclamation, cross-node cycles).
 *   3. Active invocation-state custody under capacity pressure (zero blind eviction)
 *      and production `completeInvocation` cleanup.
 *   4. Expired vs absent deadline resolution & `AbortSignal` propagation across
 *      StatementAdapter, Invoker, RequestCellCallBridge, and host-call protocol.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {
  HOST_CALL_ERROR_CODE,
  HOST_CALL_SLOT,
  HOST_CALL_STATE,
  createHostCallDescriptor,
  createWorkerHostCallClient,
} from '../../src/runtime/cell-host-call-protocol.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {
  handleCallCellInvocation,
} from '../../src/node/runtime-service-call-cell-handler.js';
import {
  handleRequestCellInvocation,
} from '../../src/node/runtime-service-request-cell-handler.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CallCellRoutingError,
  createCallRoutingFailure,
  recordInvocationExecutionStarted,
} from '../../src/service/call-cell-routing-contract.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CallCellStatementAdapter,
} from '../../src/service/call-cell-statement-adapter.js';
import {
  REQUEST_CELL_ROUTE_ERROR_CODE,
  createRoutingFailure,
} from '../../src/service/request-cell-routing-contract.js';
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
  const invoker = new CallCellInvoker({
    activationLeases: overrides.activationLeases ?? {
      publishActivationLease: async (serviceId, hostNodeId) => {
        leasesPublished.push({hostNodeId, serviceId});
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
    statementAdapter: {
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
    },
  });
  return {dispatched, getSeedCount, invoker, leasesPublished};
}

// =========================================================================
// 1. Stale-Target Retry Authority & Pre-Worker Refusal Classification
// =========================================================================

test('1a retry authority: pre-execution ROUTE_UNAVAILABLE & HOST_CELL_UNAVAILABLE ' +
  'retry safely without mutating partitionFence', async () => {
  const seenFences = [];
  let routeAttempts = 0;
  const fixture = makeInvokerFixture({
    activationWaitMs: 2000,
    adapterInvoke: async (req) => {
      if (req.exportName === 'reduce') {
        return {componentResult: '{"ok":true}', replicaId: 'rep-1'};
      }
      seenFences.push(req.partitionFence);
      routeAttempts += 1;
      if (routeAttempts === 1) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
          'transient placement gap',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      }
      if (routeAttempts === 2) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
          'activating host cell',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      }
      return {
        componentResult: '{"done":true}',
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
        replicaId: 'rep-1',
      };
    },
  });
  const res = await fixture.invoker.invoke({
    argumentsJson: '{}',
    name: 'op-a',
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(res, '{"ok":true}');
  assert.equal(routeAttempts, 3);
  assert.equal(fixture.leasesPublished.length, 1);
  assert.equal(seenFences[0], seenFences[1]);
  assert.equal(seenFences[1], seenFences[2]);
  assert.equal(seenFences[0].partitionVersion, 1);
});

test('1b retry authority: zero retry for TARGET_STALE, invoked=true, ' +
  'invocationExecutionStarted=true, AMBIGUOUS, TERMINAL, partial shard ' +
  'execution, and aborted signal', async () => {
  const noRetryCases = [
    ['TARGET_STALE (partition fence)', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE, 'fence moved',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    )],
    ['ROUTE_UNAVAILABLE with invoked=true', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, 'after invoke',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE, invoked: true},
    )],
    ['ROUTE_UNAVAILABLE with invocationExecutionStarted=true', () =>
      recordInvocationExecutionStarted(createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, 'started elsewhere',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      ))],
    ['ROUTE_UNAVAILABLE with AMBIGUOUS', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, 'ambiguous',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS},
    )],
    ['ROUTE_UNAVAILABLE with TERMINAL', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, 'terminal',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL},
    )],
  ];

  for (const [label, makeErr] of noRetryCases) {
    let attempts = 0;
    const fixture = makeInvokerFixture({
      adapterInvoke: async () => {
        attempts += 1;
        throw makeErr();
      },
    });
    await assert.rejects(
      () => fixture.invoker.invoke({
        argumentsJson: '{}',
        name: 'op-a',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err instanceof CallCellRoutingError,
      label,
    );
    assert.equal(attempts, 1, `${label}: must refuse with zero retry`);
  }

  // Partially executed invocation: shard 1 ran, shard 2 fails with ROUTE_UNAVAILABLE -> 0 retries!
  let shard2Attempts = 0;
  const partialFixture = makeInvokerFixture({
    maxConcurrentShardRuns: 1,
    shards: [{partitionId: 'p1'}, {partitionId: 'p2'}],
    adapterInvoke: async (req) => {
      if (req.partitionId === 'p1') {
        return {
          componentResult: '{"done":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
          replicaId: 'rep-1',
        };
      }
      shard2Attempts += 1;
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        'p2 temporarily down',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    },
  });
  await assert.rejects(
    () => partialFixture.invoker.invoke({
      argumentsJson: '{}',
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => {
      assert.equal(err.code, CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE);
      assert.equal(err.invocationExecutionStarted, true);
      return true;
    },
  );
  assert.equal(shard2Attempts, 1, 'shard 2 must not retry after shard 1 ran');

  // Aborted signal during dispatch refuses retry immediately.
  const abortCtrl = new AbortController();
  let abortAttempts = 0;
  const abortFixture = makeInvokerFixture({
    adapterInvoke: async () => {
      abortAttempts += 1;
      abortCtrl.abort(createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
        'caller cancelled',
      ));
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        'transient',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    },
  });
  await assert.rejects(
    () => abortFixture.invoker.invoke({
      argumentsJson: '{}',
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
      signal: abortCtrl.signal,
    }),
  );
  assert.equal(abortAttempts, 1, 'aborted signal stops retry immediately');
});

test('1c handler & statement adapter: pre-worker beforeComponentInvoke refusal ' +
  'stays invoked=false, fixed partitionFence TARGET_STALE is not retried, and ' +
  'dispatcher deadline_exhausted maps to terminal call_cell_deadline_exhausted', async () => {
  // Pre-worker beforeComponentInvoke refusal -> invoked: false
  let targetCheckCalls = 0;
  const route = Object.freeze({
    bindingVersionId: 'bv-1',
    name: 'op-a',
    nodeId: 'node-1',
    replicaId: 'rep-1',
    serviceId: 'svc-1',
    statement: 'SELECT id FROM items',
    targetNodeId: 'node-1',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  const handler = {
    callBindingRouteResolver: {
      assertSelectedRoute: () => {
        targetCheckCalls += 1;
        if (targetCheckCalls >= 3) {
          throw new CallCellRoutingError(
            CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
            'moved right before component enter',
            {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              preserveReplicaState: true,
            },
          );
        }
        return route;
      },
    },
    localReplicas: new Map([['rep-1', {
      entityId: 'svc-1',
      replicaHandle: {serviceId: 'svc-1'},
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'node-1',
    serviceRuntimeLifecycle: {
      health: async () => ({status: HEALTH_STATUS.HEALTHY}),
      invoke: async (_handle, inv) => {
        inv.assertCurrentTarget();
        return {partials: [], result: '{"shouldNotRun":true}'};
      },
    },
  };
  const answer = await handleCallCellInvocation(handler, {
    metadata: {roles: SECURITY_CONTEXT.roles},
    payload: {
      batch: [],
      call: {arguments: '{}', name: 'op-a'},
      invocation: {
        callCell: {emitBudget: 4, nestedCallBudget: 1},
        deadlineMs: Date.now() + 5000,
        exportName: 'run',
        id: 'call-preinvoke-1#slot-1',
        intentDigest: 'digest-1',
      },
      route,
    },
    principal: SECURITY_CONTEXT.principal,
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  assert.equal(answer.processed, false);
  assert.equal(answer.invocationOutcome.code, CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE);
  assert.equal(answer.invocationOutcome.invoked, false);

  // StatementAdapter: fixed partitionFence TARGET_STALE is NOT retried even with maxAttempts=3
  let adapterDispatches = 0;
  const staleAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async () => {
        adapterDispatches += 1;
        return {answer};
      },
    },
  });
  await assert.rejects(
    () => staleAdapter.invoke({
      argumentsJson: '{}',
      batch: [],
      name: 'op-a',
      partitionFence: {hostNodeId: 'node-1', partitionVersion: 1},
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE && !err.invoked,
  );
  assert.equal(adapterDispatches, 1, 'fixed partitionFence TARGET_STALE is not retried');

  // StatementAdapter: ServiceDispatcher deadline error maps to terminal call_cell_deadline_exhausted
  let deadlineDispatches = 0;
  const deadlineAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async () => {
        deadlineDispatches += 1;
        throw createRoutingFailure(
          REQUEST_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          'dispatcher deadline expired',
        );
      },
    },
  });
  await assert.rejects(
    () => deadlineAdapter.invoke({
      argumentsJson: '{}',
      batch: [],
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => {
      assert.equal(err.code, CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED);
      assert.equal(err.classification, CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL);
      return true;
    },
  );
  assert.equal(deadlineDispatches, 1);

  // failureFromDelivery preserves invocationExecutionStarted
  const startedAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async () => ({
        answer: {
          handlerProcessed: true,
          invocationOutcome: {
            classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
            code: CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
            invocationExecutionStarted: true,
            invoked: false,
            message: 'already started',
          },
          processed: false,
        },
      }),
    },
  });
  await assert.rejects(
    () => startedAdapter.invoke({
      argumentsJson: '{}',
      batch: [],
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.invocationExecutionStarted === true,
  );
});

// =========================================================================
// 2. Multi-Node Reservation Conservation (Independent Physical Nodes)
// =========================================================================

function createTwoNodeCluster({
  nodeABridgeOptions = {},
  nodeBBridgeOptions = {},
  onExecuteOnNode,
}) {
  const tableHostByName = {
    items_a: 'node-A',
    items_b: 'node-B',
    items_c: 'node-C',
  };
  const routes = {
    'op-a': Object.freeze({
      bindingVersionId: 'bv-a', name: 'op-a', nodeId: 'node-A',
      replicaId: 'rep-A', serviceId: 'svc-A', statement: 'SELECT id FROM items_a',
      targetNodeId: 'node-A', tenantId: SECURITY_CONTEXT.tenantId,
    }),
    'op-b': Object.freeze({
      bindingVersionId: 'bv-b', name: 'op-b', nodeId: 'node-B',
      replicaId: 'rep-B', serviceId: 'svc-B', statement: 'SELECT id FROM items_b',
      targetNodeId: 'node-B', tenantId: SECURITY_CONTEXT.tenantId,
    }),
    'op-c': Object.freeze({
      bindingVersionId: 'bv-c', name: 'op-c', nodeId: 'node-C',
      replicaId: 'rep-C', serviceId: 'svc-C', statement: 'SELECT id FROM items_c',
      targetNodeId: 'node-C', tenantId: SECURITY_CONTEXT.tenantId,
    }),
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
      routeResolver: {resolve: (req) => routes[req.name]},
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
          return {
            shards: [{partitionId: `${tableName}_p0`}],
            tableName,
          };
        },
      },
      batchRowBound: 64,
      emitBudget: 16,
      nestedCallBudget: 100,
      partitionTopology: {
        resolveShardHost: (tableName, partitionId) => Object.freeze({
          activePartitionVersion: 1,
          hostNodeId: tableHostByName[tableName] || nodeId,
          partitionId,
          partitionVersion: 1,
        }),
      },
      reduceCoordinator: coordinator,
      routeResolver: {resolve: (req) => routes[req.name]},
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
    for (const r of Object.values(routes)) {
      if (r.nodeId === nodeId) {
        replicaMap.set(r.replicaId, {
          entityId: r.serviceId,
          replicaHandle: {serviceId: r.serviceId},
          status: ReplicaStatus.ACTIVE,
        });
      }
    }
    const localTable = Object.entries(tableHostByName)
      .find(([, host]) => host === nodeId)?.[0];
    const localPartitionId = `${localTable}_p0`;
    const localPartitionService = {
      executeQuery: async () => ({rows: [{id: 1}], success: true}),
      initialized: true,
    };
    const handler = {
      callBindingRouteResolver: {
        assertSelectedRoute: (_req, selected) => selected,
      },
      cdcIntegrationService: {
        sqlQueryEngine: {
          parse: (sql) => new SQLParser(sql).parse(),
          queryExecutor: {buildSelectSQL: () => `SELECT id FROM ${localTable}`},
        },
      },
      localReplicas: replicaMap,
      nodeId,
      partitionServicesProvider: () => new Map([
        [localPartitionId, localPartitionService],
      ]),
      requestCallBridge: bridge,
      serviceRuntimeLifecycle: {
        health: async () => ({status: HEALTH_STATUS.HEALTHY}),
        invoke: async (_handle, invocation) => {
          if (invocation.exportName === 'reduce') {
            return {partials: [], result: JSON.stringify(invocation.args[0])};
          }
          return onExecuteOnNode({bridge, invocation, nodeId});
        },
      },
      systemTableCache: {
        get: (table, key) => {
          if (table === 'partitions' && key === localPartitionId) {
            return {
              leader_node_id: nodeId,
              partition_id: localPartitionId,
              partition_version: 1,
              state: 'NORMAL',
              table_name: localTable,
            };
          }
          if (table === 'tables' && key === localTable) {
            return {active_partition_version: 1, table_name: localTable};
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

test('2a multi-node conservation: call budget cannot multiply across nodes, ' +
  'unused carved budget is reclaimed, and cross-node cycles are refused locally', async () => {
  const leafExecutions = [];
  const nodeBDenials = [];
  const cluster = createTwoNodeCluster({
    nodeABridgeOptions: {
      maxFanOutConcurrency: 2,
      maxNestedCalls: 4,
      maxNestedDepth: 3,
    },
    nodeBBridgeOptions: {
      maxFanOutConcurrency: 16,
      maxNestedCalls: 100,
      maxNestedDepth: 10,
    },
    onExecuteOnNode: async ({bridge, invocation, nodeId}) => {
      const args = JSON.parse(invocation.invocationArgumentsJson);
      if (nodeId === 'node-B') {
        assert.equal(invocation.callCell.delegated, true);
        assert.ok(invocation.callCell.nestedCallBudget <= 3,
          'Node B receives carved budget, never its own local 100');
        // Cross-node cycle check: op-b tries to call op-a with same root args!
        if (args.probeCycle) {
          try {
            await bridge.invoke({
              argumentsJson: JSON.stringify({id: 1}),
              invocation,
              name: 'op-a',
            });
          } catch (err) {
            nodeBDenials.push(err.code);
          }
          // Non-cycle: different args to op-a is allowed if budget permits
          return {
            partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b`, partial: '1'}],
            result: '{"b":true}',
          };
        }
        // Try making `args.childCount` calls to op-c on Node C
        for (let i = 0; i < (args.childCount || 0); i += 1) {
          try {
            await bridge.invoke({
              argumentsJson: JSON.stringify({leaf: `${args.tag}-${i}`}),
              invocation,
              name: 'op-c',
            });
          } catch (err) {
            nodeBDenials.push(err.code);
          }
        }
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b`, partial: '1'}],
          result: '{"b":true}',
        };
      }
      if (nodeId === 'node-C') {
        leafExecutions.push(args.leaf);
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}c`, partial: '1'}],
          result: '{"c":true}',
        };
      }
      return {
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}a`, partial: '1'}],
        result: '{"a":true}',
      };
    },
  });

  // 1. Cross-node cycle: Node A (op-a id=1) -> Node B (op-b) -> Node A (op-a id=1)
  const cycleInvocation = {
    callCell: {emitBudget: 16, nestedCallBudget: 4},
    deadlineMs: Date.now() + 10000,
    executingNodeId: 'node-A',
    executingPartitionId: 'p0',
    executingReplicaId: 'rep-A',
    exportName: 'run',
    invocationArgumentsJson: JSON.stringify({id: 1}),
    invocationBindingName: 'op-a',
    invocationId: 'root-cycle-1#slot-1',
    invocationServiceId: 'svc-A',
    securityContext: SECURITY_CONTEXT,
  };
  const beforeNodeADispatches = cluster.dispatchedToNode.A;
  await cluster.nodeA.bridge.invoke({
    argumentsJson: JSON.stringify({probeCycle: true}),
    invocation: cycleInvocation,
    name: 'op-b',
  });
  assert.deepEqual(nodeBDenials, [HOST_CALL_ERROR_CODE.RECURSION_REFUSED]);
  assert.equal(cluster.dispatchedToNode.A, beforeNodeADispatches,
    'cycle refused locally on Node B without dispatching back to Node A');
  cluster.nodeA.bridge.completeInvocation('root-cycle-1');

  // 2. Call budget conservation + unused reclamation:
  // Root maxNestedCalls = 4.
  // Call 1: Node A -> Node B (uses 1 child op-c = 2 total calls spent; unused carved calls reclaimed!)
  // Call 2: Node A -> Node B (tries 5 children op-c -> only 1 allowed, remaining 4 refused! Total = 4!)
  // Call 3: Node A -> Node B (0 budget left -> refused!)
  nodeBDenials.length = 0;
  const budgetInvocation = {
    callCell: {emitBudget: 16, nestedCallBudget: 4},
    deadlineMs: Date.now() + 10000,
    executingNodeId: 'node-A',
    executingPartitionId: 'p0',
    executingReplicaId: 'rep-A',
    exportName: 'run',
    invocationArgumentsJson: JSON.stringify({id: 2}),
    invocationBindingName: 'op-a',
    invocationId: 'root-budget-1#slot-1',
    invocationServiceId: 'svc-A',
    securityContext: SECURITY_CONTEXT,
  };
  await cluster.nodeA.bridge.invoke({
    argumentsJson: JSON.stringify({childCount: 1, tag: 'first'}),
    invocation: budgetInvocation,
    name: 'op-b',
  });
  assert.equal(leafExecutions.length, 1);

  await cluster.nodeA.bridge.invoke({
    argumentsJson: JSON.stringify({childCount: 5, tag: 'second'}),
    invocation: budgetInvocation,
    name: 'op-b',
  });
  // Total calls across Node A (2 op-b calls) + Node B (2 op-c calls) = 4 === maxNestedCalls!
  assert.equal(leafExecutions.length, 2,
    'unused carved budget reclaimed for Call 2, and total never exceeds 4');
  assert.ok(nodeBDenials.every((c) => c === HOST_CALL_ERROR_CODE.RECURSION_REFUSED));
  assert.equal(nodeBDenials.length, 4);

  await assert.rejects(
    () => cluster.nodeA.bridge.invoke({
      argumentsJson: JSON.stringify({childCount: 0, tag: 'third'}),
      invocation: budgetInvocation,
      name: 'op-b',
    }),
    (err) => err.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
  );
  cluster.nodeA.bridge.completeInvocation('root-budget-1');
});

test('2b multi-node conservation: partial bytes and concurrency strictly ' +
  'conserved across independent nodes', async () => {
  // Partial-byte conservation: root maxTotalPartialBytes = 40 (Node B local = 100000)
  const byteDenials = [];
  const byteCluster = createTwoNodeCluster({
    nodeABridgeOptions: {
      maxFanOutConcurrency: 2,
      maxNestedCalls: 10,
      maxNestedDepth: 3,
      maxTotalPartialBytes: 40,
    },
    nodeBBridgeOptions: {
      maxFanOutConcurrency: 16,
      maxNestedCalls: 100,
      maxTotalPartialBytes: 100000,
    },
    onExecuteOnNode: async ({bridge, invocation, nodeId}) => {
      if (nodeId === 'node-B') {
        for (let i = 0; i < 3; i += 1) {
          try {
            await bridge.invoke({
              argumentsJson: JSON.stringify({seq: i}),
              invocation,
              name: 'op-c',
            });
          } catch (err) {
            byteDenials.push(err.code);
          }
        }
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b`, partial: '1'}],
          result: '{"b":true}',
        };
      }
      return {
        partials: [{
          key: `${CALL_CELL_PARTIAL_KEY_PREFIX}heavy-partial-payload`,
          partial: '1234567890',
        }],
        result: '{"c":true}',
      };
    },
  });
  await byteCluster.nodeA.bridge.invoke({
    argumentsJson: '{}',
    invocation: {
      callCell: {emitBudget: 16, nestedCallBudget: 10},
      deadlineMs: Date.now() + 10000,
      exportName: 'run',
      invocationArgumentsJson: '{}',
      invocationBindingName: 'op-a',
      invocationId: 'root-bytes-1#slot-1',
      invocationServiceId: 'svc-A',
      securityContext: SECURITY_CONTEXT,
    },
    name: 'op-b',
  });
  assert.ok(byteDenials.includes(HOST_CALL_ERROR_CODE.RECURSION_REFUSED),
    'Node B enforces delegated partial-byte budget instead of local 100000');
  byteCluster.nodeA.bridge.completeInvocation('root-bytes-1');

  // Concurrency conservation: root maxFanOutConcurrency = 2 (Node B local = 16).
  // Node A -> Node B takes 1 slot, leaving 1 slot carved for Node B.
  // While Node B -> Node C #1 is in flight (total in-flight across cluster = 2),
  // a 2nd simultaneous call on Node B is refused with UNSUPPORTED_CONCURRENCY!
  let releaseLeaf;
  const leafBarrier = new Promise((resolve) => {
    releaseLeaf = resolve;
  });
  let leafEntered;
  const leafEnteredPromise = new Promise((resolve) => {
    leafEntered = resolve;
  });
  let activeAcrossCluster = 0;
  let peakAcrossCluster = 0;
  let concurrentDenialCode = null;

  const concCluster = createTwoNodeCluster({
    nodeABridgeOptions: {
      maxFanOutConcurrency: 2,
      maxNestedCalls: 10,
      maxNestedDepth: 3,
    },
    nodeBBridgeOptions: {
      maxFanOutConcurrency: 16,
      maxNestedCalls: 100,
    },
    onExecuteOnNode: async ({bridge, invocation, nodeId}) => {
      activeAcrossCluster += 1;
      peakAcrossCluster = Math.max(peakAcrossCluster, activeAcrossCluster);
      try {
        if (nodeId === 'node-B') {
          const firstChild = bridge.invoke({
            argumentsJson: '{"branch":1}',
            invocation,
            name: 'op-c',
          });
          await leafEnteredPromise;
          try {
            await bridge.invoke({
              argumentsJson: '{"branch":2}',
              invocation,
              name: 'op-c',
            });
          } catch (err) {
            concurrentDenialCode = err.code;
          }
          releaseLeaf();
          await firstChild;
          return {
            partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b`, partial: '1'}],
            result: '{"b":true}',
          };
        }
        leafEntered();
        await leafBarrier;
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}c`, partial: '1'}],
          result: '{"c":true}',
        };
      } finally {
        activeAcrossCluster -= 1;
      }
    },
  });

  await concCluster.nodeA.bridge.invoke({
    argumentsJson: '{}',
    invocation: {
      callCell: {emitBudget: 16, nestedCallBudget: 10},
      deadlineMs: Date.now() + 10000,
      exportName: 'run',
      invocationArgumentsJson: '{}',
      invocationBindingName: 'op-a',
      invocationId: 'root-conc-1#slot-1',
      invocationServiceId: 'svc-A',
      securityContext: SECURITY_CONTEXT,
    },
    name: 'op-b',
  });
  assert.equal(concurrentDenialCode, HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  assert.ok(peakAcrossCluster <= 2,
    `peak concurrent children across Node A + Node B was ${peakAcrossCluster} (bound 2)`);
  concCluster.nodeA.bridge.completeInvocation('root-conc-1');
});

// =========================================================================
// 3. Active Invocation-State Custody Under Capacity Pressure
// =========================================================================

test('3 active custody under capacity pressure: active entries are never ' +
  'evicted, 3rd gets retryable TARGET_UNAVAILABLE, and completeInvocation ' +
  'releases capacity cleanly', async () => {
  const pendingResolvers = new Map();
  let clockMs = 10000;
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      invoke: (req) => new Promise((resolve) => {
        pendingResolvers.set(req.invocationId, {req, resolve});
      }),
    },
    deadlineDefaultMs: 5000,
    maxTrackedInvocations: 2,
    nowProvider: () => clockMs,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze(['op-a']),
        status: 'resolved',
      }),
    },
  });

  const makeReq = (id, deadlineMs = clockMs + 5000) => ({
    argumentsJson: '{}',
    invocation: {
      deadlineMs,
      invocationId: id,
      invocationServiceId: 'svc-req',
      securityContext: SECURITY_CONTEXT,
    },
    name: 'op-a',
  });

  const p1 = bridge.invoke(makeReq('req-1'));
  const p2 = bridge.invoke(makeReq('req-2'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pendingResolvers.size, 2);

  // 3rd invocation hits capacity pressure -> typed retryable backpressure!
  await assert.rejects(
    () => bridge.invoke(makeReq('req-3')),
    (err) => {
      assert.equal(err.code, HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE);
      assert.equal(err.retryable, true);
      return true;
    },
  );
  // Active entries inv-1 & inv-2 stay intact (inFlight=1, ordinals preserved)
  assert.equal(bridge.getInvocationTrace('req-1').inFlight, 1);
  assert.equal(bridge.getInvocationTrace('req-2').inFlight, 1);

  // Settle req-1's child and complete req-1 -> frees slot for req-3!
  pendingResolvers.get('req-1#call-1').resolve('{"one":1}');
  assert.equal(await p1, '{"one":1}');
  bridge.completeInvocation('req-1');

  const p3 = bridge.invoke(makeReq('req-3'));
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(pendingResolvers.has('req-3#call-1'));

  // Settle req-2 and req-3
  pendingResolvers.get('req-2#call-1').resolve('{"two":2}');
  pendingResolvers.get('req-3#call-1').resolve('{"three":3}');
  assert.equal(await p2, '{"two":2}');
  assert.equal(await p3, '{"three":3}');

  // Expired idle entries (inFlight=0 and now >= deadlineMs) are reclaimed automatically
  clockMs += 6000;
  const p4 = bridge.invoke(makeReq('req-4', clockMs + 5000));
  await Promise.resolve();
  await Promise.resolve();
  pendingResolvers.get('req-4#call-1').resolve('{"four":4}');
  assert.equal(await p4, '{"four":4}');
  bridge.completeInvocation('req-4');

  // Verify handleRequestCellInvocation invokes completeInvocation automatically
  const completedIds = [];
  const reqRoute = Object.freeze({
    bindingVersionId: 'bv-req',
    nodeId: 'node-1',
    replicaId: 'rep-req',
    serviceId: 'svc-req',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  const reqHandler = {
    localReplicas: new Map([['rep-req', {
      entityId: 'svc-req',
      replicaHandle: {serviceId: 'svc-req'},
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'node-1',
    requestBindingRouteResolver: {
      assertSelectedRoute: () => reqRoute,
    },
    requestCallBridge: {
      completeInvocation: (id) => {
        completedIds.push(id);
      },
    },
    serviceRuntimeLifecycle: {
      health: async () => ({status: HEALTH_STATUS.HEALTHY}),
      invoke: async () => ({body: '{}', headers: [], status: 200}),
    },
  };
  const reqAnswer = await handleRequestCellInvocation(reqHandler, {
    metadata: {roles: SECURITY_CONTEXT.roles},
    payload: {
      invocation: {
        deadlineMs: Date.now() + 5000,
        id: 'req-cleanup-1',
        intentDigest: 'digest-req',
      },
      request: {method: 'GET', path: '/health'},
      route: reqRoute,
    },
    principal: SECURITY_CONTEXT.principal,
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  assert.equal(reqAnswer.processed, true);
  assert.deepEqual(completedIds, ['req-cleanup-1']);
});

// =========================================================================
// 4. Expired vs Absent Deadline Resolution & AbortSignal Propagation
// =========================================================================

test('4 expired vs absent deadline & AbortSignal propagation across ' +
  'StatementAdapter, Invoker, Bridge, and host-call protocol', async () => {
  // 4a. CallCellStatementAdapter deadline resolution & signal cancellation
  const route = Object.freeze({
    bindingVersionId: 'bv-1',
    name: 'op-a',
    replicaId: 'rep-1',
    serviceId: 'svc-1',
    targetNodeId: 'node-1',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  let adapterDispatches = 0;
  let capturedDeadline = null;
  let capturedSignal = null;
  const adapter = new CallCellStatementAdapter({
    deadlineMs: 2500,
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async (envelope, context) => {
        adapterDispatches += 1;
        capturedDeadline = envelope.payload.invocation.deadlineMs;
        capturedSignal = context.signal;
        return {
          answer: {
            componentResult: '{"ok":true}',
            handlerProcessed: true,
            partials: [],
            processed: true,
            replicaId: 'rep-1',
          },
        };
      },
    },
  });

  // Absent deadlineMs -> gets default
  const before = Date.now();
  await adapter.invoke({
    argumentsJson: '{}',
    batch: [],
    name: 'op-a',
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(adapterDispatches, 1);
  assert.ok(capturedDeadline >= before + 2500);

  // Invalid deadlineMs -> INVALID_ARGUMENTS (0 dispatches)
  for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () => adapter.invoke({
        argumentsJson: '{}',
        batch: [],
        deadlineMs: bad,
        name: 'op-a',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
    );
  }
  assert.equal(adapterDispatches, 1);

  // Expired supplied deadlineMs -> immediate DEADLINE_EXHAUSTED (0 dispatches)
  for (const expired of [Date.now() - 10, Date.now()]) {
    await assert.rejects(
      () => adapter.invoke({
        argumentsJson: '{}',
        batch: [],
        deadlineMs: expired,
        name: 'op-a',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
    );
  }
  assert.equal(adapterDispatches, 1);

  // Caller AbortSignal cancels in-flight dispatch immediately
  const slowAbort = new AbortController();
  const slowAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: (_env, ctx) => new Promise((_resolve, reject) => {
        capturedSignal = ctx.signal;
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), {once: true});
      }),
    },
  });
  const pendingInvoke = slowAdapter.invoke({
    argumentsJson: '{}',
    batch: [],
    name: 'op-a',
    securityContext: SECURITY_CONTEXT,
    signal: slowAbort.signal,
  });
  slowAbort.abort(createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
    'aborted in flight',
  ));
  await assert.rejects(
    () => pendingInvoke,
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(capturedSignal.aborted, true);

  // 4b. CallCellInvoker expired deadline fails BEFORE seedInvocation, and forwards signal to reduce
  const expiredInvoker = makeInvokerFixture();
  await assert.rejects(
    () => expiredInvoker.invoker.invoke({
      argumentsJson: '{}',
      deadlineMs: Date.now() - 5,
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(expiredInvoker.getSeedCount(), 0);
  assert.equal(expiredInvoker.dispatched.length, 0);

  // Signal forwarded to reduce & cancels before reduce when aborted during shard
  const reduceAbort = new AbortController();
  const reduceCancelInvoker = makeInvokerFixture({
    adapterInvoke: async (req) => {
      if (req.exportName === 'run') {
        reduceAbort.abort(createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          'cancelled before reduce',
        ));
        return {
          componentResult: '{"done":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
          replicaId: 'rep-1',
        };
      }
      throw new Error('reduce should not have been dispatched');
    },
  });
  await assert.rejects(
    () => reduceCancelInvoker.invoker.invoke({
      argumentsJson: '{}',
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
      signal: reduceAbort.signal,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(
    reduceCancelInvoker.dispatched.filter((r) => r.exportName === 'reduce').length,
    0,
  );

  // 4c. RequestCellCallBridge single-call expired deadline fails fast before allocating ordinal
  let bridgeInvokerCalls = 0;
  const fixedClock = 50000;
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      invoke: async () => {
        bridgeInvokerCalls += 1;
        return '{}';
      },
    },
    nowProvider: () => fixedClock,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze(['op-a']),
        status: 'resolved',
      }),
    },
  });
  await assert.rejects(
    () => bridge.invoke({
      argumentsJson: '{}',
      invocation: {
        deadlineMs: fixedClock - 1,
        invocationId: 'req-expired-1',
        invocationServiceId: 'svc-req',
        securityContext: SECURITY_CONTEXT,
      },
      name: 'op-a',
    }),
    (err) => err.code === HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(bridgeInvokerCalls, 0);
  assert.equal(bridge.getInvocationTrace('req-expired-1'), null,
    'expired single call fails fast without allocating invocation state or ordinal');

  // 4d. cell-host-call-protocol worker client expired deadline fails BEFORE SAB write / postToParent
  const descriptor = createHostCallDescriptor();
  const control = new Int32Array(descriptor.buffer, 0, 8);
  let postedCount = 0;
  const workerClient = createWorkerHostCallClient({
    deadlineMs: fixedClock,
    descriptor,
    nowProvider: () => fixedClock,
    postToParent: () => {
      postedCount += 1;
    },
  });
  assert.throws(
    () => workerClient.call('op-a', '{}'),
    (err) => err?.payload?.code === HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(postedCount, 0, 'expired host call must never postToParent');
  assert.equal(Atomics.load(control, HOST_CALL_SLOT.STATE), HOST_CALL_STATE.IDLE);
});

/**
 * Production-path regression witnesses for B-R1A re-review findings:
 *   R-B1: completeInvocation conservatively bills in-flight reserved calls/bytes
 *         (`callsSpent + callsReserved`, `bytesSpent + bytesReserved`) so an
 *         early abort/timeout on Node B never refunds still-active work on Node C.
 *   R-B2: Paged Call Cell shards thread monotonic `initialCallOrdinal` across
 *         page turns (`1 + tracker.consumedCalls`) so Page 1 generates unique
 *         child IDs (`#s1#call-2+`) with zero parameter-fence collision and exact
 *         budget conservation for both root and delegated paged invocations.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {HOST_CALL_ERROR_CODE} from '../../src/runtime/cell-host-call-protocol.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {
  handleCallCellInvocation,
} from '../../src/node/runtime-service-call-cell-handler.js';
import {
  CALL_CELL_FUSED_REDUCE_STATUS,
  prepareFusedReduceInputs,
} from '../../src/service/call-cell-fused-reduce-contract.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallRoutingFailure,
  recordInvocationExecutionStarted,
} from '../../src/service/call-cell-routing-contract.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CallCellStatementAdapter,
} from '../../src/service/call-cell-statement-adapter.js';
import {
  readInvokerExecutionCustody,
} from '../../src/service/call-nested-invocation-custody.js';
import {
  buildKeysetPageCursor,
} from '../../src/service/call-shard-read-view-cursor.js';
import {
  createRequestCellCallBridge,
} from '../../src/service/request-cell-call-bridge.js';
import {
  SECURITY_CONTEXT,
  createTwoNodeCluster,
  makeInvokerFixture,
} from './call-cell-authority-custody-fixture.js';

function makeMinimalCoordinator() {
  const partials = new Map();
  return {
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
    seedInvocation: async () => {},
  };
}

function buildLeafRunOutcome(invocation) {
  const runOutcome = {
    partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}leaf`, partial: '1'}],
    result: JSON.stringify({leaf: true}),
  };
  if (!invocation.fusedReduce) return runOutcome;
  const prepared = prepareFusedReduceInputs({
    formattedPartials: runOutcome.partials,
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
}

function buildPagedBridgeHarness({
  initialBudget,
  page0ChildCalls = 1,
}) {
  const observedChildIds = [];
  const observedPageCallCells = [];
  const baseRoutes = {
    'op-leaf': {
      bindingVersionId: 'bv-leaf', name: 'op-leaf', nodeId: 'node-1',
      replicaId: 'rep-leaf', serviceId: 'svc-leaf',
      statement: 'SELECT id FROM leaf_items',
      targetNodeId: 'node-1', tenantId: SECURITY_CONTEXT.tenantId,
    },
    'op-paged': {
      bindingVersionId: 'bv-paged', name: 'op-paged', nodeId: 'node-1',
      pageKey: Object.freeze(['id']),
      pageRowBound: 1,
      replicaId: 'rep-paged', serviceId: 'svc-paged',
      statement: 'SELECT id FROM paged_items ORDER BY id ASC',
      targetNodeId: 'node-1', tenantId: SECURITY_CONTEXT.tenantId,
    },
  };
  const resolveRoute = (req) => Object.freeze({...baseRoutes[req.name]});
  let handlerRef = null;

  const adapter = new CallCellStatementAdapter({
    routeResolver: {resolve: resolveRoute},
    serviceDispatcher: {
      dispatch: async (envelope) => ({
        answer: await handleCallCellInvocation(handlerRef, envelope),
      }),
    },
  });

  const makeInvoker = (pagedExecution, nestedCallBudget) => new CallCellInvoker({
    batchExecutor: {
      executeBatches: async () => [],
      planShards: (req) => {
        const match = /FROM\s+(\w+)/iu.exec(req.statement);
        const tableName = match ? match[1] : 'paged_items';
        return {shards: [{partitionId: `${tableName}_p0`}], tableName};
      },
    },
    batchRowBound: 64,
    emitBudget: 16,
    nestedCallBudget,
    pagedExecution,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: 'node-1',
        partitionId,
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: makeMinimalCoordinator(),
    routeResolver: {resolve: resolveRoute},
    statementAdapter: adapter,
  });

  const parentInvoker = makeInvoker(true, initialBudget);
  const childInvoker = makeInvoker(false, initialBudget);
  const origChildInvoke = childInvoker.invoke.bind(childInvoker);
  childInvoker.invoke = async (req) => {
    observedChildIds.push(req.invocationId);
    return origChildInvoke(req);
  };

  const bridge = createRequestCellCallBridge({
    callCellInvoker: childInvoker,
    maxConcurrentCalls: 4,
    maxFanOutConcurrency: 4,
    maxNestedCalls: 16,
    maxNestedDepth: 6,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze(['op-leaf']),
        status: 'resolved',
      }),
    },
  });

  const localPartitions = new Map([
    ['paged_items_p0', {
      executeQuery: async (sql) => {
        const afterFirst = /id\s*>\s*1/iu.test(sql);
        return {
          rows: afterFirst ? [{id: 2}] : [{id: 1}, {id: 2}],
          success: true,
        };
      },
      initialized: true,
    }],
    ['leaf_items_p0', {
      executeQuery: async () => ({rows: [{id: 1}], success: true}),
      initialized: true,
    }],
  ]);
  const partitionTables = {
    leaf_items_p0: 'leaf_items',
    paged_items_p0: 'paged_items',
  };
  let page1ExtraCallError = null;
  handlerRef = {
    callBindingRouteResolver: {assertSelectedRoute: (_req, selected) => selected},
    cdcIntegrationService: {
      sqlQueryEngine: {
        getTableInfo: (name) => ({active_partition_version: 1, table_name: name}),
        parse: (sql) => new SQLParser(sql).parse(),
        queryExecutor: {
          buildSelectSQL: (ast) => {
            const base = `SELECT id FROM ${ast.from.table}`;
            return ast.where ? `${base} WHERE id > 1` : base;
          },
          getCanonicalPartitionLeaderRoutingState: (key) => ({
            canonicalLeaderNodeId: partitionTables[key] ? 'node-1' : null,
          }),
          getPartitionRecord: (key) => partitionTables[key] ? {
            leader_node_id: 'node-1',
            partition_id: key,
            partition_version: 1,
            state: 'NORMAL',
            table_name: partitionTables[key],
          } : null,
        },
        resolveActivePartitionVersion: (info) => info?.active_partition_version ?? null,
      },
    },
    localReplicas: new Map([
      ['rep-leaf', {
        entityId: 'svc-leaf',
        replicaHandle: {serviceId: 'svc-leaf'},
        status: ReplicaStatus.ACTIVE,
      }],
      ['rep-paged', {
        entityId: 'svc-paged',
        replicaHandle: {serviceId: 'svc-paged'},
        status: ReplicaStatus.ACTIVE,
      }],
    ]),
    nodeId: 'node-1',
    partitionServicesProvider: () => localPartitions,
    requestCallBridge: bridge,
    systemTableCache: {
      get: (table, key) => {
        if (table === 'partitions' && partitionTables[key]) {
          return {
            leader_node_id: 'node-1',
            partition_id: key,
            partition_version: 1,
            state: 'NORMAL',
            table_name: partitionTables[key],
          };
        }
        if (table === 'tables') {
          return {active_partition_version: 1, table_name: key};
        }
        return null;
      },
    },
    serviceRuntimeLifecycle: {
      health: async () => ({status: HEALTH_STATUS.HEALTHY}),
      invoke: async (_handle, invocation) => {
        if (invocation.exportName === 'reduce') {
          return {partials: [], result: JSON.stringify(invocation.args[0])};
        }
        if (invocation.invocationBindingName === 'op-leaf') {
          return buildLeafRunOutcome(invocation);
        }
        const parsedArgs = JSON.parse(invocation.args[1]);
        const pageIndex = parsedArgs.__lagrangePagedStep.pageIndex;
        const isPage0 = pageIndex === 0;
        observedPageCallCells.push({
          initialCallOrdinal: invocation.callCell?.initialCallOrdinal,
          nestedCallBudget: invocation.callCell?.nestedCallBudget,
          pageIndex,
        });
        if (isPage0) {
          for (let i = 0; i < page0ChildCalls; i += 1) {
            await bridge.invoke({
              argumentsJson: JSON.stringify({i, page: 0}),
              invocation,
              name: 'op-leaf',
            });
          }
        } else {
          await bridge.invoke({
            argumentsJson: JSON.stringify({item: 'beta', page: 1}),
            invocation,
            name: 'op-leaf',
          });
          try {
            await bridge.invoke({
              argumentsJson: JSON.stringify({item: 'gamma-over-budget', page: 1}),
              invocation,
              name: 'op-leaf',
            });
          } catch (err) {
            page1ExtraCallError = err;
          }
        }
        return {
          pageMeta: {
            hasMore: isPage0,
            inputDigest: 'd1',
            keyColumns: ['id'],
            nextCursor: buildKeysetPageCursor({
              keyColumns: ['id'],
              lastKeyTuple: [isPage0 ? 1 : 2],
              pageIndex,
              readViewId: 'rv-1',
            }),
            pageBytes: 16,
            readViewId: 'rv-1',
            rowCount: 1,
          },
          partials: isPage0 ?
            [] :
            [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p`, partial: '2'}],
          result: JSON.stringify({
            __lagrangePagedOutcome: isPage0 ? 'stepped' : 'finished',
            stateJson: JSON.stringify({pageIndex}),
          }),
        };
      },
    },
  };

  return {
    getPage1ExtraCallError: () => page1ExtraCallError,
    observedChildIds,
    observedPageCallCells,
    parentInvoker,
  };
}

test('R-B1: completeInvocation conservatively bills active reserved calls and ' +
  'bytes when Node B aborts while Node C child is still in flight', async () => {
  let nodeCEnteredResolve = null;
  const nodeCEntered = new Promise((resolve) => {
    nodeCEnteredResolve = resolve;
  });
  let releaseNodeC = null;
  const nodeCHold = new Promise((resolve) => {
    releaseNodeC = resolve;
  });
  let childPromiseOnB = null;

  let secondOpBMode = false;
  const cluster = createTwoNodeCluster({
    nodeABridgeOptions: {
      maxFanOutConcurrency: 2,
      maxNestedCalls: 4,
      maxNestedDepth: 4,
      maxTotalPartialBytes: 100,
    },
    nodeBBridgeOptions: {
      maxFanOutConcurrency: 2,
      maxNestedCalls: 100,
      maxNestedDepth: 10,
      maxTotalPartialBytes: 1000,
    },
    onExecuteOnNode: async ({bridge, invocation, nodeId}) => {
      if (nodeId === 'node-B') {
        if (secondOpBMode) {
          return {
            partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b2`, partial: '1'}],
            result: '{"b2":true}',
          };
        }
        // Launch Node C child without awaiting completion, wait until Node C is
        // actively executing (Node B now holds callsSpent=1, callsReserved=1,
        // bytesReserved=50), then fail Node B early so completeInvocation closes
        // while inFlight=1 and bills callsSpent + callsReserved & bytesReserved!
        childPromiseOnB = bridge.invoke({
          argumentsJson: '{"slow":true}',
          invocation,
          name: 'op-c',
        }).catch(() => null);
        await nodeCEntered;
        throw new Error('node-B aborted while child on node-C still active');
      }
      if (nodeId === 'node-C') {
        nodeCEnteredResolve();
        await nodeCHold;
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

  const rootInvocation = {
    callCell: {emitBudget: 16, nestedCallBudget: 4, remainingPartialBytes: 100},
    deadlineMs: Date.now() + 10000,
    exportName: 'run',
    invocationArgumentsJson: '{}',
    invocationBindingName: 'op-a',
    invocationId: 'root-rb1#slot-1',
    invocationServiceId: 'svc-A',
    securityContext: SECURITY_CONTEXT,
  };

  try {
    // Node A spends 1 call + carves 2 calls & 50 bytes to Node B (concurrency=2
    // -> carvedCalls=ceil(3/2)=2, carvedBytes=50, carvedConcurrency=1).
    // Node B spends 1 call + carves 1 call & 50 bytes to Node C, then aborts
    // while Node C is still in flight -> completeInvocation on Node B reports
    // consumedCalls = 1 + 1 = 2 and consumedPartialBytes = 0 + 50 = 50!
    await assert.rejects(() => cluster.nodeA.bridge.invoke({
      argumentsJson: '{}',
      invocation: rootInvocation,
      name: 'op-b',
    }));

    // Node A now has 4 - (1 + 2) = 1 call left (NOT 2, because Node B's
    // callsReserved=1 was NOT refunded!). Call #2 succeeds using the 4th call.
    secondOpBMode = true;
    assert.ok(await cluster.nodeA.bridge.invoke({
      argumentsJson: '{"afterAbort":1}',
      invocation: rootInvocation,
      name: 'op-b',
    }));

    // Call #3 MUST be refused with RECURSION_REFUSED — proves Node A never
    // refunded the still-active carved call on Node C!
    await assert.rejects(
      () => cluster.nodeA.bridge.invoke({
        argumentsJson: '{"afterAbort":2}',
        invocation: rootInvocation,
        name: 'op-b',
      }),
      (err) => err.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
      'Node A never refunds carved calls still in flight on Node C after Node B aborts',
    );
  } finally {
    releaseNodeC();
    await childPromiseOnB;
    const finalRootUsage = cluster.nodeA.bridge.completeInvocation('root-rb1#slot-1');
    assert.equal(finalRootUsage.consumedCalls, 4,
      'all 4 calls accounted for including Node B active reserved call');
    assert.ok(finalRootUsage.consumedPartialBytes >= 50,
      `Node A retained Node B reserved bytes (${finalRootUsage.consumedPartialBytes} >= 50)`);
  }
});

test('R-B2: 2-page paged Call Cell invokes distinct nested children on both ' +
  'Page 0 and Page 1 with monotonic child IDs and exact budget conservation ' +
  '(delegated and root)', async () => {
  // 1. Delegated 2-page paged Call Cell: budget=3, Page 0 makes 2 calls ->
  //    Page 1 gets initialCallOrdinal=3 and budget=1 (1 call succeeds as
  //    #s1#call-3, 2nd call on Page 1 refused with RECURSION_REFUSED).
  const delegated = buildPagedBridgeHarness({
    initialBudget: 8,
    page0ChildCalls: 2,
  });
  await delegated.parentInvoker.invoke({
    argumentsJson: '{}',
    callCellDelegation: {
      ancestorSignatures: [],
      delegated: true,
      maxConcurrentChildren: 2,
      maxNestedDepth: 4,
      nestedCallBudget: 3,
      remainingPartialBytes: 200,
    },
    invocationId: 'paged-delegated-rb2',
    name: 'op-paged',
    pagedExecution: true,
    securityContext: SECURITY_CONTEXT,
  });

  assert.deepEqual(delegated.observedPageCallCells, [
    {initialCallOrdinal: 1, nestedCallBudget: 3, pageIndex: 0},
    {initialCallOrdinal: 3, nestedCallBudget: 1, pageIndex: 1},
  ]);
  assert.deepEqual(delegated.observedChildIds, [
    'paged-delegated-rb2#s1#call-1',
    'paged-delegated-rb2#s1#call-2',
    'paged-delegated-rb2#s1#call-3',
  ]);
  assert.equal(
    delegated.getPage1ExtraCallError()?.code,
    HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    'delegated paged shard refuses call exceeding conserved cross-page budget',
  );

  // 2. Root 2-page paged Call Cell: budget=2, Page 0 makes 1 call (#s1#call-1)
  //    -> Page 1 gets initialCallOrdinal=2 and budget=1 (#s1#call-2 succeeds,
  //    extra call refused with RECURSION_REFUSED).
  const root = buildPagedBridgeHarness({
    initialBudget: 2,
    page0ChildCalls: 1,
  });
  await root.parentInvoker.invoke({
    argumentsJson: '{}',
    invocationId: 'paged-root-rb2',
    name: 'op-paged',
    pagedExecution: true,
    securityContext: SECURITY_CONTEXT,
  });

  assert.deepEqual(root.observedPageCallCells, [
    {initialCallOrdinal: 1, nestedCallBudget: 2, pageIndex: 0},
    {initialCallOrdinal: 2, nestedCallBudget: 1, pageIndex: 1},
  ]);
  assert.deepEqual(root.observedChildIds, [
    'paged-root-rb2#s1#call-1',
    'paged-root-rb2#s1#call-2',
  ]);
  assert.equal(
    root.getPage1ExtraCallError()?.code,
    HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    'root paged shard refuses call exceeding conserved cross-page budget',
  );
});

test('R-B3: multi-shard demand activation retries cold HOST_CELL_UNAVAILABLE ' +
  'after a sibling shard ran, without re-running sibling or hiding ' +
  'invocationExecutionStarted on timeout', async () => {
  let p1Runs = 0;
  let p2Attempts = 0;
  const multiActivation = makeInvokerFixture({
    activationWaitMs: 2000,
    maxConcurrentShardRuns: 1,
    shards: [
      {partitionId: 'p1'},
      {partitionId: 'p2'},
    ],
    adapterInvoke: async (req) => {
      if (req.exportName === 'reduce') {
        return {componentResult: '{"multiActivated":true}', replicaId: 'rep-1'};
      }
      if (req.partitionId === 'p1') {
        p1Runs += 1;
        return {
          componentResult: '{"done":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '1'}],
          replicaId: 'rep-1',
        };
      }
      p2Attempts += 1;
      if (p2Attempts === 1) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
          'cold host node-p2 needs activation',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      }
      return {
        componentResult: '{"done":true}',
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p2`, partial: '2'}],
        replicaId: 'rep-2',
      };
    },
  });
  const multiRes = await multiActivation.invoker.invoke({
    argumentsJson: '{}',
    name: 'op-a',
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(multiRes, '{"multiActivated":true}');
  assert.equal(p1Runs, 1, 'shard 1 must run exactly once');
  assert.equal(p2Attempts, 2, 'cold shard 2 activates after sibling shard 1 ran');
  assert.equal(multiActivation.leasesPublished.length, 1);
  assert.equal(multiActivation.leasesPublished[0].hostNodeId, 'node-p2');

  let expiredP2Attempts = 0;
  const timedOutActivation = makeInvokerFixture({
    activationWaitMs: 5,
    maxConcurrentShardRuns: 1,
    shards: [
      {partitionId: 'p1'},
      {partitionId: 'p2'},
    ],
    adapterInvoke: async (req) => {
      if (req.partitionId === 'p1') {
        return {
          componentResult: '{"done":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '1'}],
          replicaId: 'rep-1',
        };
      }
      expiredP2Attempts += 1;
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
        'node-p2 never activated',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    },
  });
  await assert.rejects(
    () => timedOutActivation.invoker.invoke({
      argumentsJson: '{}',
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => {
      assert.equal(err.code, CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE);
      assert.equal(err.invocationExecutionStarted, true,
        'failed activation after sibling ran must surface invocationExecutionStarted=true');
      return true;
    },
  );
  assert.ok(expiredP2Attempts >= 1);
  assert.ok(timedOutActivation.leasesPublished.length >= 1);

  // Concurrent sibling failure aborts cold shard's HOST_CELL_UNAVAILABLE
  // activation wait immediately instead of polling until activationWaitMs (30s)
  // or launching fresh guest work for an already-doomed invocation.
  let concurrentP2Attempts = 0;
  let concurrentP2Executed = false;
  let releaseShard1Failure = null;
  const shard2PublishedLease = new Promise((resolve) => {
    releaseShard1Failure = resolve;
  });
  const startedAt = Date.now();
  const concurrentFailFixture = makeInvokerFixture({
    activationLeases: {
      publishActivationLease: async (serviceId, hostNodeId) => {
        releaseShard1Failure();
        return Object.freeze({
          leaseExpiresAt: Date.now() + 60_000,
          leaseId: `${serviceId}@${hostNodeId}`,
        });
      },
    },
    activationRetryIntervalMs: 50,
    activationWaitMs: 30000,
    maxConcurrentShardRuns: 2,
    shards: [
      {partitionId: 'p1'},
      {partitionId: 'p2'},
    ],
    adapterInvoke: async (req) => {
      if (req.partitionId === 'p1') {
        await shard2PublishedLease;
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
          'shard 1 failed mid-execution',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL, invoked: true},
        );
      }
      concurrentP2Attempts += 1;
      if (concurrentP2Attempts === 1) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
          'cold host node-p2',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      }
      concurrentP2Executed = true;
      return {
        componentResult: '{"done":true}',
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p2`, partial: '2'}],
        replicaId: 'rep-2',
      };
    },
  });
  await assert.rejects(
    () => concurrentFailFixture.invoker.invoke({
      argumentsJson: '{}',
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED &&
      err.invocationExecutionStarted === true,
  );
  const elapsedMs = Date.now() - startedAt;
  assert.equal(concurrentP2Attempts, 1,
    'cold shard 2 must not re-attempt activation after concurrent shard 1 failed');
  assert.equal(concurrentP2Executed, false,
    'cold shard 2 must never execute guest code for an already-failed invocation');
  assert.ok(elapsedMs < 5000,
    `failed concurrent sibling must stop activation wait promptly (took ${elapsedMs}ms)`);
});

test('R-B3b: paged Page 0 activates cleanly while Page 1 and non-retryable ' +
  'HOST_CELL_UNAVAILABLE refuse with zero retries and zero leases', async () => {
  // Paged shard activation boundary: Page 0 on a cold host activates cleanly,
  // whereas Page 1 HOST_CELL_UNAVAILABLE (after Page 0 pinned the reduce lease)
  // refuses immediately with 0 retries, 0 leases, and invocationExecutionStarted=true.
  let page0Attempts = 0;
  let page1Attempts = 0;
  const page0ActivateFixture = makeInvokerFixture({
    activationWaitMs: 2000,
    pagedExecution: true,
    shards: [{partitionId: 'p1'}],
    adapterInvoke: async (req) => {
      if (req.exportName === 'reduce') {
        return {componentResult: '{"pagedActivated":true}', replicaId: 'rep-1'};
      }
      if (req.pageRequest?.pageIndex === 0) {
        page0Attempts += 1;
        if (page0Attempts === 1) {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
            'cold host before page 0',
            {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
          );
        }
        return {
          componentResult: JSON.stringify({
            __lagrangePagedOutcome: 'stepped',
            stateJson: '{"pageIndex":0}',
          }),
          delegationUsage: {consumedCalls: 1, consumedPartialBytes: 10},
          pageMeta: {
            hasMore: true,
            inputDigest: 'd1',
            keyColumns: ['id'],
            nextCursor: buildKeysetPageCursor({
              keyColumns: ['id'],
              lastKeyTuple: [1],
              pageIndex: 0,
              readViewId: 'rv-1',
            }),
            pageBytes: 16,
            readViewId: 'rv-1',
            rowCount: 1,
          },
          partials: [],
          replicaId: 'rep-1',
        };
      }
      page1Attempts += 1;
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
        'replica lost mid-shard before page 1',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    },
  });
  const pagedInvokeRequest = {
    argumentsJson: '{}',
    callCellDelegation: {
      ancestorSignatures: [],
      delegated: true,
      maxConcurrentChildren: 2,
      maxNestedDepth: 4,
      nestedCallBudget: 3,
      remainingPartialBytes: 100,
    },
    name: 'op-a',
    pagedExecution: true,
    securityContext: SECURITY_CONTEXT,
  };
  await assert.rejects(
    () => page0ActivateFixture.invoker.invoke(pagedInvokeRequest),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE &&
      err.invocationExecutionStarted === true,
  );
  assert.deepEqual(
    readInvokerExecutionCustody(pagedInvokeRequest)?.delegationUsage,
    {consumedCalls: 1, consumedPartialBytes: 10},
    'Page 0 consumed calls/bytes are conserved when Page 1 refuses pre-execution',
  );
  assert.equal(page0Attempts, 2, 'cold Page 0 activates cleanly');
  assert.equal(page1Attempts, 1, 'mid-shard Page 1 refuses with zero retries');
  assert.equal(page0ActivateFixture.leasesPublished.length, 1,
    'only Page 0 published an activation lease; Page 1 published zero');

  // HOST_CELL_UNAVAILABLE refuses with 0 retries and 0 leases when execution
  // non-occurrence is unproven or caller signal is aborted.
  const hostUnavailableNoRetryCases = [
    ['invoked=true', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE, 'after invoke',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE, invoked: true},
    )],
    ['invocationExecutionStarted=true', () => recordInvocationExecutionStarted(
      createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE, 'started',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      ),
    )],
    ['AMBIGUOUS', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE, 'ambiguous',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS},
    )],
    ['TERMINAL', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE, 'terminal',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL},
    )],
  ];
  for (const [label, makeErr] of hostUnavailableNoRetryCases) {
    let tries = 0;
    const fx = makeInvokerFixture({
      adapterInvoke: async () => {
        tries += 1;
        throw makeErr();
      },
    });
    await assert.rejects(() => fx.invoker.invoke({
      argumentsJson: '{}', name: 'op-a', securityContext: SECURITY_CONTEXT,
    }));
    assert.equal(tries, 1, `HOST_CELL_UNAVAILABLE (${label}): 0 retries`);
    assert.equal(fx.leasesPublished.length, 0,
      `HOST_CELL_UNAVAILABLE (${label}): 0 activation leases`);
  }
  const abortCtrl = new AbortController();
  let abortedTries = 0;
  const abortedFx = makeInvokerFixture({
    adapterInvoke: async () => {
      abortedTries += 1;
      abortCtrl.abort(createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED, 'cancelled',
      ));
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE, 'cold',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    },
  });
  await assert.rejects(() => abortedFx.invoker.invoke({
    argumentsJson: '{}',
    name: 'op-a',
    securityContext: SECURITY_CONTEXT,
    signal: abortCtrl.signal,
  }));
  assert.equal(abortedTries, 1, 'HOST_CELL_UNAVAILABLE (aborted): 0 retries');
  assert.equal(abortedFx.leasesPublished.length, 0,
    'HOST_CELL_UNAVAILABLE (aborted): 0 activation leases');
});

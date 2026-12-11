/**
 * Unit regression witnesses for Quest call-cell-partition-fence-replan
 * (Condition C4 edges 1-7 + unexpected-error propagation):
 *   1. Multi-shard sibling started + refused shard exhausts re-plan ->
 *      invocationExecutionStarted=true, publicCallOutcomeOf={outcome_uncertain,
 *      retrySafe:false}, wait_bound_spent logged with partition subject.
 *   2. Multi-shard sibling fails mid-wait -> wait aborts with zero re-dispatch
 *      even after dispatcher topology converges.
 *   3. Second PARTITION_FENCE from re-planned host -> fails closed at max 2
 *      dispatches even if topology moves a third time.
 *   4. Transitional ROUTE_UNAVAILABLE from resolveShardHost during wait ->
 *      waits within budget and succeeds once canonical leader reappears.
 *   5. Paged execution: pageIndex === 0 re-plans and carries re-planned host
 *      into pageIndex === 1 with page 0's readViewId; pageIndex === 1
 *      PARTITION_FENCE fails fast with 0 retries and 0 re-plan polls.
 *   6. Keyed direct call (invocationKey): re-plan success records COMPLETED
 *      and replays without re-dispatch; re-plan exhaustion records
 *      RETRYABLE_FAILED and RETRY_PINNED succeeds once leader converges.
 *   7. Cold-host activation handover across re-plan (C2):
 *      HOST_CELL_UNAVAILABLE(n01) -> PARTITION_FENCE(n01) -> re-plan(n05) ->
 *      HOST_CELL_UNAVAILABLE(n05) -> publishActivationLease(n05) -> success,
 *      preserving original activationDeadline and updating custody to n05.
 *   8. Unexpected non-routing error from resolveShardHost propagates (R11).
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  CALL_OUTCOME_CLASS,
  createCallRoutingFailure,
  publicCallOutcomeOf,
} from '../../src/service/call-cell-routing-contract.js';
import {
  readInvokerExecutionCustody,
} from '../../src/service/call-nested-invocation-custody.js';
import {
  buildKeysetPageCursor,
} from '../../src/service/call-shard-read-view-cursor.js';
import {managedTimeout} from '../../src/test-helpers/managed-timers.js';

const TENANT_ID = 'tenant-fence-replan';
const BINDING_NAME = 'eval-partition-fence';
const DECLARED_STATEMENT = 'SELECT id, amount FROM orders';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});

function makeTopology(partitionId, hostNodeId, overrides = {}) {
  return Object.freeze({
    activePartitionVersion: 1,
    hostNodeId,
    partitionId,
    partitionState: 'NORMAL',
    partitionVersion: 1,
    ...overrides,
  });
}

function makePartitionFenceError(message = 'partition fence moved') {
  return createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
    message,
    {
      classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      staleKind: CALL_CELL_STALE_KIND.PARTITION_FENCE,
    },
  );
}

function createRouteResolver(overrides = {}) {
  return {
    resolve: ({hostNodeId} = {}) => Object.freeze({
      bindingVersionId: 'bv-1',
      generation: 1,
      name: BINDING_NAME,
      replicaId: `rep-${hostNodeId || 'default'}`,
      serviceId: 'svc-replan',
      statement: DECLARED_STATEMENT,
      targetNodeId: hostNodeId || 'node-1',
      tenantId: TENANT_ID,
      ...overrides,
    }),
  };
}

function createMemoryCoordinator() {
  const partialsByInvocation = new Map();
  const resultRows = new Map();
  return {
    acquireReduceLease: async () => {},
    publishFinalSnapshot: async (invId, resultJson, witness) => {
      resultRows.set(invId, {
        result_json: resultJson,
        source_snapshot_json: JSON.stringify(witness ?? {}),
      });
    },
    publishPartial: async (invId, slotId, _rep, partialJson) => {
      if (!partialsByInvocation.has(invId)) {
        partialsByInvocation.set(invId, new Map());
      }
      partialsByInvocation.get(invId).set(slotId, JSON.parse(partialJson));
    },
    readResultRow: async (invId) => resultRows.get(invId) ?? null,
    releaseReduceLease: async () => {},
    resolveCompletePartialSet: async (invId, slotIds) => {
      const merged = [];
      for (const slotId of slotIds) {
        for (const entry of partialsByInvocation.get(invId)?.get(slotId) || []) {
          merged.push([entry.groupKey, entry.aggValue]);
        }
      }
      return {partials: merged, witness: {slots: slotIds}};
    },
    resultRows,
    seedInvocation: async (invId, _slotIds, admissionMeta) => {
      if (!resultRows.has(invId)) {
        resultRows.set(invId, {
          result_json: '',
          source_snapshot_json: JSON.stringify(
            admissionMeta ? {admissionMeta} : {},
          ),
        });
      }
    },
    updateResultWitness: async (invId, witness) => {
      const existing = resultRows.get(invId) ?? {result_json: ''};
      resultRows.set(invId, {
        ...existing,
        source_snapshot_json: JSON.stringify(witness ?? {}),
      });
    },
  };
}

function createInvoker(overrides = {}) {
  const shards = overrides.shards ?? [{partitionId: 'orders-p1'}];
  return new CallCellInvoker({
    activationRetryIntervalMs: overrides.activationRetryIntervalMs ?? 10,
    activationWaitMs: overrides.activationWaitMs ?? 5_000,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({shards, tableName: 'orders'}),
    },
    batchRowBound: 64,
    emitBudget: 8,
    logger: overrides.logger ?? null,
    maxConcurrentShardRuns: overrides.maxConcurrentShardRuns ?? 8,
    nestedCallBudget: 4,
    nowProvider: overrides.nowProvider,
    pagedExecution: overrides.pagedExecution ?? false,
    partialLimit: 64,
    partitionTopology: overrides.partitionTopology,
    reduceCoordinator: overrides.reduceCoordinator ?? createMemoryCoordinator(),
    routeResolver: overrides.routeResolver ?? createRouteResolver(),
    statementAdapter: overrides.statementAdapter,
    ...(overrides.activationLeases ?
      {activationLeases: overrides.activationLeases} :
      {}),
  });
}

test('edge 1: multi-shard sibling started + refused shard exhausts re-plan ' +
  '-> invocationExecutionStarted=true, outcome_uncertain, retrySafe=false, ' +
  'wait_bound_spent reported', async () => {
  const errorLogs = [];
  const logger = {
    debug: () => {},
    error: (message, payload) => errorLogs.push({message, payload}),
  };
  let p1Resolves = 0;
  let p1Dispatches = 0;
  let p2Dispatches = 0;

  const invoker = createInvoker({
    logger,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => {
        if (partitionId === 'orders-p1') {
          p1Resolves += 1;
          return makeTopology('orders-p1', 'node-1');
        }
        return makeTopology('orders-p2', 'node-7');
      },
    },
    shards: [{partitionId: 'orders-p1'}, {partitionId: 'orders-p2'}],
    statementAdapter: {
      invoke: async (req) => {
        if (req.partitionId === 'orders-p2') {
          p2Dispatches += 1;
          return {
            componentResult: '{"ok":true}',
            partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p2`, partial: '10'}],
            replicaId: 'rep-node-7',
          };
        }
        p1Dispatches += 1;
        throw makePartitionFenceError('p1 stale leader');
      },
    },
  });

  let caught = null;
  try {
    await invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught, 'invocation must fail');
  assert.equal(caught.code, CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE);
  assert.equal(caught.staleKind, CALL_CELL_STALE_KIND.PARTITION_FENCE);
  assert.equal(caught.invocationExecutionStarted, true);
  assert.deepEqual(publicCallOutcomeOf(caught), {
    message: 'Call target moved while the invocation was routed',
    outcomeClass: CALL_OUTCOME_CLASS.OUTCOME_UNCERTAIN,
    retrySafe: false,
  });
  assert.equal(p2Dispatches, 1, 'sibling ran once');
  assert.equal(p1Dispatches, 1, 'identical fence never re-dispatched');
  assert.equal(p1Resolves, 7, 'initial plan + poll 0 + 5 topology waits');
  const waitLog = errorLogs.find(
    (entry) => entry.payload?.event === 'wait_bound_spent',
  );
  assert.ok(waitLog, 'exhausted re-plan emits wait_bound_spent');
  assert.equal(waitLog.payload.scope.partitionId, 'orders-p1');
  assert.equal(waitLog.payload.lastObserved.waitsCompleted, 5);
});

test('edge 2: multi-shard sibling fails mid-wait -> wait aborts with zero ' +
  're-dispatch even after topology converges', async (t) => {
  let p1Leader = 'node-1';
  let p1Dispatches = 0;
  let releaseSiblingFailure;
  const siblingReady = new Promise((resolve) => {
    releaseSiblingFailure = resolve;
  });

  const invoker = createInvoker({
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => makeTopology(
        partitionId,
        partitionId === 'orders-p1' ? p1Leader : 'node-7',
      ),
    },
    shards: [{partitionId: 'orders-p1'}, {partitionId: 'orders-p2'}],
    statementAdapter: {
      invoke: async (req) => {
        if (req.partitionId === 'orders-p1') {
          p1Dispatches += 1;
          managedTimeout({teardown: (c) => t.after(c)}, () => {
            releaseSiblingFailure();
          }, 40);
          managedTimeout({teardown: (c) => t.after(c)}, () => {
            p1Leader = 'node-5';
          }, 90);
          throw makePartitionFenceError('p1 stale');
        }
        await siblingReady;
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
          'sibling guest crashed',
          {invoked: true},
        );
      },
    },
  });

  await assert.rejects(
    () => invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE ||
      err.code === CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
  );
  assert.equal(p1Leader, 'node-5', 'topology converged during wait');
  assert.equal(p1Dispatches, 1, 'aborted wait never re-dispatches p1');
});

test('edge 3: second PARTITION_FENCE from re-planned host fails closed at ' +
  'max 2 dispatches even if topology moves again', async () => {
  const leaders = ['node-1', 'node-5', 'node-7'];
  let resolveIndex = 0;
  const dispatchedHosts = [];

  const invoker = createInvoker({
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => {
        const host = leaders[Math.min(resolveIndex, leaders.length - 1)];
        resolveIndex += 1;
        return makeTopology(partitionId, host);
      },
    },
    statementAdapter: {
      invoke: async (req) => {
        dispatchedHosts.push(req.hostNodeId);
        throw makePartitionFenceError(`refused by ${req.hostNodeId}`);
      },
    },
  });

  await assert.rejects(
    () => invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      err.staleKind === CALL_CELL_STALE_KIND.PARTITION_FENCE &&
      err.message.includes('node-5'),
  );
  assert.deepEqual(dispatchedHosts, ['node-1', 'node-5'],
    'strictly 1 re-plan (2 dispatches max); node-7 never dispatched');
});

test('edge 4: transitional ROUTE_UNAVAILABLE from resolveShardHost waits ' +
  'within budget and succeeds once canonical leader reappears', async () => {
  let resolveCalls = 0;
  const dispatchedHosts = [];

  const invoker = createInvoker({
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => {
        resolveCalls += 1;
        if (resolveCalls === 1) {
          return makeTopology(partitionId, 'node-1');
        }
        if (resolveCalls === 2) {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
            'no canonical leader yet',
            {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
          );
        }
        return makeTopology(partitionId, 'node-5');
      },
    },
    statementAdapter: {
      invoke: async (req) => {
        if (req.exportName === 'reduce') {
          return {
            componentResult: '{"ok":true}',
            partials: [],
            replicaId: req.expectedReplicaId,
          };
        }
        dispatchedHosts.push(req.hostNodeId);
        if (req.hostNodeId === 'node-1') {
          throw makePartitionFenceError('leader moving');
        }
        return {
          componentResult: '{"ok":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '1'}],
          replicaId: 'rep-node-5',
        };
      },
    },
  });

  const result = await invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(result, '{"ok":true}');
  assert.equal(resolveCalls, 3, 'initial plan + poll 0 UNAVAILABLE + poll 1 node-5');
  assert.deepEqual(dispatchedHosts, ['node-1', 'node-5']);
});

test('edge 5: paged pageIndex === 0 re-plans and sends pageIndex === 1 to ' +
  're-planned host with page 0 readViewId; pageIndex === 1 PARTITION_FENCE ' +
  'fails fast with 0 retries', async () => {
  let currentLeader = 'node-1';
  const pageDispatches = [];
  const pagedInvoker = createInvoker({
    pagedExecution: true,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => makeTopology(
        partitionId, currentLeader,
      ),
    },
    routeResolver: createRouteResolver({
      pageKey: Object.freeze(['id']),
      pageRowBound: 1,
      statement: 'SELECT id FROM orders ORDER BY id ASC',
    }),
    statementAdapter: {
      invoke: async (req) => {
        if (req.exportName === 'reduce') {
          return {
            componentResult: '{"pages":2}',
            partials: [],
            replicaId: req.expectedReplicaId,
          };
        }
        pageDispatches.push({
          fenceHost: req.partitionFence.hostNodeId,
          hostNodeId: req.hostNodeId,
          pageIndex: req.pageRequest.pageIndex,
          readViewId: req.pageRequest.readViewId,
        });
        if (req.pageRequest.pageIndex === 0 && req.hostNodeId === 'node-1') {
          currentLeader = 'node-5';
          throw makePartitionFenceError('page 0 stale leader');
        }
        if (req.pageRequest.pageIndex === 0) {
          return {
            componentResult: JSON.stringify({
              __lagrangePagedOutcome: 'stepped',
              stateJson: '{"step":0}',
            }),
            pageMeta: {
              hasMore: true,
              inputDigest: 'd0',
              keyColumns: ['id'],
              nextCursor: buildKeysetPageCursor({
                keyColumns: ['id'],
                lastKeyTuple: [1],
                pageIndex: 0,
                readViewId: 'rv-node-5',
              }),
              pageBytes: 16,
              readViewId: 'rv-node-5',
              rowCount: 1,
            },
            partials: [],
            replicaId: 'rep-node-5',
          };
        }
        return {
          componentResult: JSON.stringify({
            __lagrangePagedOutcome: 'finished',
            stateJson: '{"step":1}',
          }),
          pageMeta: {
            hasMore: false,
            inputDigest: 'd1',
            keyColumns: ['id'],
            nextCursor: buildKeysetPageCursor({
              keyColumns: ['id'],
              lastKeyTuple: [2],
              pageIndex: 1,
              readViewId: 'rv-node-5',
            }),
            pageBytes: 16,
            readViewId: 'rv-node-5',
            rowCount: 1,
          },
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '2'}],
          replicaId: 'rep-node-5',
        };
      },
    },
  });

  const result = await pagedInvoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    pagedExecution: true,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(result, '{"pages":2}');
  assert.deepEqual(pageDispatches, [
    {fenceHost: 'node-1', hostNodeId: 'node-1', pageIndex: 0, readViewId: null},
    {fenceHost: 'node-5', hostNodeId: 'node-5', pageIndex: 0, readViewId: null},
    {fenceHost: 'node-5', hostNodeId: 'node-5', pageIndex: 1, readViewId: 'rv-node-5'},
  ]);

  // pageIndex === 1 PARTITION_FENCE must fail fast with 0 retries and 0 re-plan polls.
  let resolveCountPage1 = 0;
  let page1Attempts = 0;
  const page1FailInvoker = createInvoker({
    pagedExecution: true,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => {
        resolveCountPage1 += 1;
        return makeTopology(partitionId, resolveCountPage1 === 1 ? 'node-1' : 'node-5');
      },
    },
    routeResolver: createRouteResolver({
      pageKey: Object.freeze(['id']),
      pageRowBound: 1,
      statement: 'SELECT id FROM orders ORDER BY id ASC',
    }),
    statementAdapter: {
      invoke: async (req) => {
        if (req.pageRequest.pageIndex === 0) {
          return {
            componentResult: JSON.stringify({
              __lagrangePagedOutcome: 'stepped',
              stateJson: '{"step":0}',
            }),
            pageMeta: {
              hasMore: true,
              inputDigest: 'd0',
              keyColumns: ['id'],
              nextCursor: buildKeysetPageCursor({
                keyColumns: ['id'],
                lastKeyTuple: [1],
                pageIndex: 0,
                readViewId: 'rv-node-1',
              }),
              pageBytes: 16,
              readViewId: 'rv-node-1',
              rowCount: 1,
            },
            partials: [],
            replicaId: 'rep-node-1',
          };
        }
        page1Attempts += 1;
        throw makePartitionFenceError('page 1 fence moved');
      },
    },
  });

  await assert.rejects(
    () => page1FailInvoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      pagedExecution: true,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      err.staleKind === CALL_CELL_STALE_KIND.PARTITION_FENCE &&
      err.invocationExecutionStarted === true,
  );
  assert.equal(page1Attempts, 1, 'pageIndex === 1 never re-plans');
  assert.equal(resolveCountPage1, 1, 'no re-plan resolveShardHost poll on pageIndex === 1');
});

test('edge 6: keyed direct call (invocationKey) replays COMPLETED after ' +
  're-plan success and retries via RETRY_PINNED after re-plan exhaustion',
async () => {
  // 6a: re-plan success -> COMPLETED -> replay without additional dispatch.
  const coordSuccess = createMemoryCoordinator();
  let leaderA = 'node-1';
  const dispatchesA = [];
  const invokerA = createInvoker({
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => makeTopology(partitionId, leaderA),
    },
    reduceCoordinator: coordSuccess,
    statementAdapter: {
      invoke: async (req) => {
        if (req.exportName === 'reduce') {
          return {
            componentResult: '{"keyed":"ok"}',
            partials: [],
            replicaId: req.expectedReplicaId,
          };
        }
        dispatchesA.push(req.hostNodeId);
        if (req.hostNodeId === 'node-1') {
          leaderA = 'node-5';
          throw makePartitionFenceError('stale on keyed call');
        }
        return {
          componentResult: '{"ok":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '1'}],
          replicaId: 'rep-node-5',
        };
      },
    },
  });
  const firstResult = await invokerA.invoke({
    argumentsJson: '{}',
    invocationKey: 'key-replan-success',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(firstResult, '{"keyed":"ok"}');
  assert.deepEqual(dispatchesA, ['node-1', 'node-5']);

  const replayed = await invokerA.invoke({
    argumentsJson: '{}',
    invocationKey: 'key-replan-success',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(replayed, '{"keyed":"ok"}');
  assert.deepEqual(dispatchesA, ['node-1', 'node-5'],
    'replayed keyed call dispatches zero additional shards');

  // 6b: re-plan exhaustion -> RETRYABLE_FAILED -> RETRY_PINNED succeeds once leader converges.
  const coordRetry = createMemoryCoordinator();
  let leaderB = 'node-1';
  const dispatchesB = [];
  const invokerB = createInvoker({
    // Short window (< 250 ms) exhausts re-plan immediately without sleeping.
    activationWaitMs: 200,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => makeTopology(partitionId, leaderB),
    },
    reduceCoordinator: coordRetry,
    statementAdapter: {
      invoke: async (req) => {
        if (req.exportName === 'reduce') {
          return {
            componentResult: '{"pinned":"ok"}',
            partials: [],
            replicaId: req.expectedReplicaId,
          };
        }
        dispatchesB.push(req.hostNodeId);
        if (req.hostNodeId === 'node-1') {
          throw makePartitionFenceError('still stale');
        }
        return {
          componentResult: '{"ok":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '2'}],
          replicaId: 'rep-node-5',
        };
      },
    },
  });

  await assert.rejects(
    () => invokerB.invoke({
      argumentsJson: '{}',
      invocationKey: 'key-replan-exhaust',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      err.staleKind === CALL_CELL_STALE_KIND.PARTITION_FENCE &&
      publicCallOutcomeOf(err).retrySafe === true,
  );
  const storedRow = [...coordRetry.resultRows.values()][0];
  assert.equal(JSON.parse(storedRow.source_snapshot_json).admissionMeta.status,
    'retryable_failed');

  leaderB = 'node-5';
  const pinnedResult = await invokerB.invoke({
    argumentsJson: '{}',
    invocationKey: 'key-replan-exhaust',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(pinnedResult, '{"pinned":"ok"}');
  assert.deepEqual(dispatchesB, ['node-1', 'node-5']);
});

test('edge 7: HOST_CELL_UNAVAILABLE(n01) -> PARTITION_FENCE(n01) -> ' +
  're-plan(n05) -> HOST_CELL_UNAVAILABLE(n05) -> publishActivationLease(n05) ' +
  '-> success (C2 lease reset and custody update)', async () => {
  let currentLeader = 'node-1';
  const readyNodes = new Set();
  const leasePublishedHosts = [];
  const attemptTrace = [];

  const invoker = createInvoker({
    activationLeases: {
      publishActivationLease: async (serviceId, hostNodeId) => {
        leasePublishedHosts.push(hostNodeId);
        readyNodes.add(hostNodeId);
        return Object.freeze({
          leaseExpiresAt: Date.now() + 120_000,
          leaseId: `${serviceId}@${hostNodeId}`,
        });
      },
    },
    activationRetryIntervalMs: 10,
    activationWaitMs: 5_000,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => makeTopology(
        partitionId, currentLeader,
      ),
    },
    statementAdapter: {
      invoke: async (req) => {
        if (req.exportName === 'reduce') {
          return {
            componentResult: '{"activated":"n05"}',
            partials: [],
            replicaId: req.expectedReplicaId,
          };
        }
        attemptTrace.push(`${req.hostNodeId}:${readyNodes.has(req.hostNodeId) ? 'ready' : 'cold'}`);
        if (!readyNodes.has(req.hostNodeId)) {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
            `no ready cell on ${req.hostNodeId}`,
            {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
          );
        }
        if (req.hostNodeId === 'node-1') {
          currentLeader = 'node-5';
          throw makePartitionFenceError('n01 deposed after cold activation');
        }
        assert.equal(req.partitionFence.hostNodeId, 'node-5');
        return {
          componentResult: '{"ok":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '9'}],
          replicaId: 'rep-node-5',
        };
      },
    },
  });

  const request = {
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  };
  const result = await invoker.invoke(request);

  assert.equal(result, '{"activated":"n05"}');
  assert.deepEqual(leasePublishedHosts, ['node-1', 'node-5'],
    're-plan resets publishedActivationLease so cold n05 gets an immediate lease');
  assert.deepEqual(attemptTrace, [
    'node-1:cold',
    'node-1:ready',
    'node-5:cold',
    'node-5:ready',
  ]);
  assert.deepEqual(
    [...readInvokerExecutionCustody(request).childExecutingNodes],
    ['node-5'],
    'custody reflects the executing re-planned host',
  );
});

test('edge 8: unexpected non-routing error from resolveShardHost propagates ' +
  '(R11, zero silent catch)', async () => {
  let calls = 0;
  const invoker = createInvoker({
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => {
        calls += 1;
        if (calls === 1) return makeTopology(partitionId, 'node-1');
        throw new TypeError('unexpected topology bug');
      },
    },
    statementAdapter: {
      invoke: async () => {
        throw makePartitionFenceError('refused');
      },
    },
  });

  await assert.rejects(
    () => invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err instanceof TypeError && err.message === 'unexpected topology bug',
  );
});

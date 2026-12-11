/**
 * Service-layer witness suite for W1 single-shard ephemeral reduce fusion
 * (`call-cell-single-shard-ephemeral-reduce-fusion`):
 *   1. Zero-fallback fail-closed controls on missing, malformed, premature-defer,
 *      replica-mismatched, and digest-mismatched fusedReduce outcomes (both
 *      CallCellStatementAdapter and CallCellInvoker; 0 fallback reduce RPCs).
 *   2. Exact eligibility matrix: bridged single-shard ephemeral -> FUSED_SINGLE_SHARD
 *      (seedInvocation([1]), 0 separate reduce RPCs, 0 SQL writes); keyed,
 *      unbridged direct (including spoofed #call-), and multi-shard -> SEPARATE.
 *   3. Paged single-shard ephemeral 2-page flow (DEFERRED_NON_FINAL_PAGE on
 *      page 0, COMPLETED on page 1, 0 separate reduce RPCs).
 *   4. P0-B PARTITION_FENCE replan + cold-host activation handover preserve
 *      fusedReduce through buildShardDispatchPayload and bind replicaId to the
 *      re-planned executing replica.
 *   5. Optional string reason / pagedCode propagation across
 *      CallCellStatementAdapter.failureFromDelivery.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  CALL_CELL_REDUCE_INCOMPLETE_REASON,
  createCallCellReduceCoordinator,
} from '../../src/runtime/call-cell-reduce-coordinator.js';
import {
  CALL_CELL_FUSED_REDUCE_STATUS,
  CALL_CELL_REDUCE_MODE,
  computeResolvedPartialsDigest,
  prepareFusedReduceInputs,
} from '../../src/service/call-cell-fused-reduce-contract.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  createCallRoutingFailure,
} from '../../src/service/call-cell-routing-contract.js';
import {CallCellStatementAdapter} from '../../src/service/call-cell-statement-adapter.js';
import {
  PAGED_EXECUTION_ERROR_CODE,
  buildKeysetPageCursor,
} from '../../src/service/call-shard-read-view-cursor.js';
import {createRequestCellCallBridge} from '../../src/service/request-cell-call-bridge.js';

const SECURITY_CONTEXT = Object.freeze({
  authenticated: true,
  principal: 'principal-w1-service',
  roles: Object.freeze(['application']),
  tenantId: 'tenant-w1-service',
});

const COORDINATION_TABLE = 'call_cell_reduce_slots';
const RESULT_TABLE = 'call_cell_reduce_results';

function createDurableCoordinator(options = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ${COORDINATION_TABLE} (
      invocation_id TEXT NOT NULL,
      slot_id INTEGER NOT NULL,
      replica_id TEXT NOT NULL,
      lease_expires_at INTEGER NOT NULL,
      partial_json TEXT NOT NULL,
      computed_at INTEGER NOT NULL,
      PRIMARY KEY (invocation_id, slot_id)
    );
    CREATE TABLE ${RESULT_TABLE} (
      result_id TEXT PRIMARY KEY,
      result_json TEXT NOT NULL,
      computed_at INTEGER NOT NULL,
      source_snapshot_json TEXT NOT NULL
    );
  `);
  const now = options.startNow ?? Date.now();
  const sqlCalls = [];
  const seededSlotCalls = [];
  const executeInternal = async (sql, params = []) => {
    sqlCalls.push(sql);
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith('SELECT')) {
      return {results: db.prepare(sql).all(...params), success: true};
    }
    const info = db.prepare(sql).run(...params);
    return {affectedRows: info.changes, success: true};
  };
  const raw = createCallCellReduceCoordinator({
    coordinationTable: COORDINATION_TABLE,
    executeInternal,
    leaseMs: 10000,
    nowProvider: () => now,
    resultTable: RESULT_TABLE,
    slotCount: options.slotCount ?? 4,
  });
  const coordinator = Object.freeze({
    ...raw,
    seedInvocation(invocationId, expectedSlotIds, admissionMeta, coordinationOptions) {
      seededSlotCalls.push({expectedSlotIds: [...expectedSlotIds], invocationId});
      return raw.seedInvocation(invocationId, expectedSlotIds, admissionMeta, coordinationOptions);
    },
  });
  return {
    close: () => db.close(),
    coordinator,
    now: () => now,
    resetCounters: () => {
      seededSlotCalls.length = 0;
      sqlCalls.length = 0;
    },
    seededSlotCalls,
    sqlCalls,
  };
}

function createServiceHarness({
  activationLeases = undefined,
  adapterMaxAttempts = undefined,
  dispatchAnswer,
  nowProvider,
  pagedExecution = false,
  partialByteLimit = 65536,
  partialLimit = 16,
  reduceCoordinator,
  resolveShardHost = (_table, partitionId) => Object.freeze({
    activePartitionVersion: 1,
    hostNodeId: 'node-1',
    partitionId,
    partitionState: 'NORMAL',
    partitionVersion: 1,
  }),
  shards = [{partitionId: 'p1'}],
  statementAdapterOverride = null,
}) {
  const dispatchedEnvelopes = [];
  const routeResolver = {
    resolve: (req) => Object.freeze({
      bindingVersionId: 'bv-w1',
      name: req.name,
      nodeId: req.hostNodeId || 'node-1',
      ...(pagedExecution ? {pageKey: ['id'], pageRowBound: 1} : {}),
      parameters: [],
      replicaId: `rep-${req.hostNodeId || 'node-1'}`,
      serviceId: 'svc-w1',
      statement: 'SELECT id FROM items ORDER BY id ASC',
      targetAddress: `${req.hostNodeId || 'node-1'}/service/runtime-service-handler`,
      targetNodeId: req.hostNodeId || 'node-1',
      tenantId: SECURITY_CONTEXT.tenantId,
    }),
  };
  const adapter = statementAdapterOverride || new CallCellStatementAdapter({
    deadlineMs: 15000,
    ...(adapterMaxAttempts !== undefined ? {maxAttempts: adapterMaxAttempts} : {}),
    now: nowProvider,
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        dispatchedEnvelopes.push(envelope);
        return {answer: await dispatchAnswer(envelope, dispatchedEnvelopes.length)};
      },
    },
  });
  const invoker = new CallCellInvoker({
    ...(activationLeases ? {activationLeases} : {}),
    activationRetryIntervalMs: 5,
    activationWaitMs: 500,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({
        boundParameters: [],
        parametersDigest: null,
        shards,
        tableName: 'items',
      }),
    },
    batchRowBound: 64,
    emitBudget: 16,
    localNodeId: 'node-1',
    nestedCallBudget: 16,
    nowProvider,
    pagedExecution,
    partialByteLimit,
    partialLimit,
    partitionTopology: {resolveShardHost},
    reduceCoordinator,
    routeResolver,
    statementAdapter: adapter,
  });
  const bridge = createRequestCellCallBridge({
    callCellInvoker: invoker,
    nowProvider,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze(['op-w1']),
        status: 'resolved',
      }),
    },
  });
  return {adapter, bridge, dispatchedEnvelopes, invoker};
}

function makeBridgeCall(nowMs, id = 'outer-req-1') {
  return {
    argumentsJson: '{}',
    invocation: {
      deadlineMs: nowMs + 10000,
      invocationId: id,
      invocationServiceId: 'svc-caller',
      securityContext: SECURITY_CONTEXT,
    },
    name: 'op-w1',
    replicaContext: {},
  };
}

test('W1-service: eligibility matrix fuses single-shard ephemeral only; keyed, direct, and ' +
  'multi-shard stay strictly SEPARATE', async () => {
  const coord = createDurableCoordinator();
  try {
    const validPartials = [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k1`, partial: '42'}];
    const validDigest = computeResolvedPartialsDigest([['k1', 42]]);

    // 1. Bridged single-shard ephemeral -> FUSED_SINGLE_SHARD, seed([1]), 0 reduce RPCs, 0 SQL
    const single = createServiceHarness({
      dispatchAnswer: async (envelope) => {
        const exportName = envelope.payload.invocation.exportName;
        if (exportName === 'reduce') {
          throw new Error('separate reduce RPC must never be dispatched for fused single-shard');
        }
        assert.equal(envelope.payload.fusedReduce?.mode,
          CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD);
        assert.equal(envelope.payload.fusedReduce?.partialLimit, 16);
        assert.equal(envelope.payload.fusedReduce?.partialByteLimit, 65536);
        return {
          componentResult: '{"runOk":true}',
          fusedReduce: {
            componentResult: '{"reduced":42}',
            inputPartialsDigest: validDigest,
            replicaId: envelope.payload.route.replicaId,
            status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
          },
          handlerProcessed: true,
          partials: validPartials,
          processed: true,
          replicaId: envelope.payload.route.replicaId,
        };
      },
      nowProvider: coord.now,
      reduceCoordinator: coord.coordinator,
      shards: [{partitionId: 'p1'}],
    });
    const bridgedRes = await single.bridge.invoke(makeBridgeCall(coord.now(), 'outer-fused-1'));
    assert.equal(bridgedRes, '{"reduced":42}');
    assert.equal(single.dispatchedEnvelopes.length, 1);
    assert.equal(single.dispatchedEnvelopes[0].payload.invocation.exportName, 'run');
    assert.deepEqual(coord.seededSlotCalls[0].expectedSlotIds, [1],
      'fused single-shard ephemeral seeds only [1], not [1, 2]');
    assert.equal(coord.sqlCalls.length, 0, 'zero SQL calls for ephemeral single-shard');

    // 2. Unbridged direct call (even with spoofed #call- id) -> SEPARATE
    coord.resetCounters();
    const direct = createServiceHarness({
      dispatchAnswer: async (envelope) => {
        assert.equal(envelope.payload.fusedReduce, undefined,
          'direct unbridged call must never send fusedReduce');
        if (envelope.payload.invocation.exportName === 'reduce') {
          return {
            componentResult: '{"direct":42}',
            handlerProcessed: true,
            partials: [],
            processed: true,
            replicaId: envelope.payload.route.replicaId,
          };
        }
        return {
          componentResult: '{"run":true}',
          handlerProcessed: true,
          partials: validPartials,
          processed: true,
          replicaId: envelope.payload.route.replicaId,
        };
      },
      nowProvider: coord.now,
      reduceCoordinator: coord.coordinator,
      shards: [{partitionId: 'p1'}],
    });
    const directRes = await direct.invoker.invoke({
      argumentsJson: '{}',
      deadlineMs: coord.now() + 10000,
      invocationId: 'direct-spoof#call-1',
      name: 'op-w1',
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(directRes, '{"direct":42}');
    assert.deepEqual(
      direct.dispatchedEnvelopes.map((e) => e.payload.invocation.exportName),
      ['run', 'reduce'],
    );
    assert.deepEqual(coord.seededSlotCalls[0].expectedSlotIds, [1, 2]);
    assert.ok(coord.sqlCalls.length >= 6);

    // 3. Keyed direct call (invocationKey -> _admissionMeta) -> SEPARATE
    coord.resetCounters();
    const keyedRes = await direct.invoker.invoke({
      argumentsJson: '{}',
      deadlineMs: coord.now() + 10000,
      invocationKey: 'idem-key-w1',
      name: 'op-w1',
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(keyedRes, '{"direct":42}');
    assert.equal(direct.dispatchedEnvelopes.at(-1).payload.invocation.exportName, 'reduce');
    assert.equal(direct.dispatchedEnvelopes.at(-2).payload.fusedReduce, undefined);

    // 4. Multi-shard bridged ephemeral (2 shards) -> SEPARATE
    coord.resetCounters();
    const multi = createServiceHarness({
      dispatchAnswer: async (envelope) => {
        assert.equal(envelope.payload.fusedReduce, undefined,
          'multi-shard ephemeral call must stay on SEPARATE');
        if (envelope.payload.invocation.exportName === 'reduce') {
          return {
            componentResult: '{"multi":2}',
            handlerProcessed: true,
            partials: [],
            processed: true,
            replicaId: envelope.payload.route.replicaId,
          };
        }
        return {
          componentResult: '{"run":true}',
          handlerProcessed: true,
          partials: [{
            key: `${CALL_CELL_PARTIAL_KEY_PREFIX}${envelope.payload.partitionId}`,
            partial: '1',
          }],
          processed: true,
          replicaId: envelope.payload.route.replicaId,
        };
      },
      nowProvider: coord.now,
      reduceCoordinator: coord.coordinator,
      shards: [{partitionId: 'p1'}, {partitionId: 'p2'}],
    });
    const multiRes = await multi.bridge.invoke(makeBridgeCall(coord.now(), 'outer-multi-1'));
    assert.equal(multiRes, '{"multi":2}');
    assert.deepEqual(
      multi.dispatchedEnvelopes.map((e) => e.payload.invocation.exportName),
      ['run', 'run', 'reduce'],
    );
    assert.deepEqual(coord.seededSlotCalls[0].expectedSlotIds, [1, 2, 3]);
    assert.equal(coord.sqlCalls.length, 0);
  } finally {
    coord.close();
  }
});

test('W1-service: zero-fallback fail-closed on missing, malformed, premature-defer, ' +
  'mismatched-replica, and mismatched-digest fusedReduce (0 separate reduce RPCs)', async () => {
  const coord = createDurableCoordinator();
  try {
    const partials = [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k1`, partial: '7'}];
    const validDigest = computeResolvedPartialsDigest([['k1', 7]]);
    const wrongDigest = computeResolvedPartialsDigest([['k1', 999]]);

    const failureCases = [
      {
        answerFused: undefined,
        expectedCode: CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT,
        label: 'missing fusedReduce',
      },
      {
        answerFused: {status: 'bogus'},
        expectedCode: CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT,
        label: 'malformed fusedReduce status',
      },
      {
        answerFused: {
          componentResult: '{not-json',
          inputPartialsDigest: validDigest,
          replicaId: 'rep-node-1',
          status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
        },
        expectedCode: CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT,
        label: 'malformed fusedReduce componentResult JSON',
      },
      {
        answerFused: {status: CALL_CELL_FUSED_REDUCE_STATUS.DEFERRED_NON_FINAL_PAGE},
        expectedCode: CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT,
        label: 'DEFERRED_NON_FINAL_PAGE on non-paged delivery',
      },
      {
        answerFused: {
          componentResult: '{"ok":true}',
          inputPartialsDigest: validDigest,
          replicaId: 'rep-other-node',
          status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
        },
        expectedCode: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
        label: 'mismatched replicaId',
      },
      {
        answerFused: {
          componentResult: '{"ok":true}',
          inputPartialsDigest: wrongDigest,
          replicaId: 'rep-node-1',
          status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
        },
        expectedCode: CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE,
        expectedReason: CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT,
        label: 'mismatched inputPartialsDigest',
      },
    ];

    for (let idx = 0; idx < failureCases.length; idx += 1) {
      const tc = failureCases[idx];
      let reduceDispatches = 0;
      const harness = createServiceHarness({
        dispatchAnswer: async (envelope) => {
          if (envelope.payload.invocation.exportName === 'reduce') {
            reduceDispatches += 1;
          }
          return {
            componentResult: '{"run":true}',
            ...(tc.answerFused !== undefined ? {fusedReduce: tc.answerFused} : {}),
            handlerProcessed: true,
            partials,
            processed: true,
            replicaId: 'rep-node-1',
          };
        },
        nowProvider: coord.now,
        reduceCoordinator: coord.coordinator,
      });
      // Intercept invoker errors so we assert exact CallCellRoutingError codes
      // before bridge translation while also proving zero fallback reduce RPCs.
      let caughtError = null;
      const origInvoke = harness.invoker.invoke.bind(harness.invoker);
      harness.invoker.invoke = async (invokeReq) => {
        try {
          return await origInvoke(invokeReq);
        } catch (err) {
          caughtError = err;
          throw err;
        }
      };
      await assert.rejects(() => harness.bridge.invoke(makeBridgeCall(coord.now(), `zf-${idx}`)));
      assert.equal(caughtError?.code, tc.expectedCode, `${tc.label}: exact error code`);
      if (tc.expectedReason) {
        assert.equal(caughtError?.reason, tc.expectedReason, `${tc.label}: exact reason`);
      }
      assert.equal(reduceDispatches, 0,
        `${tc.label}: MUST NEVER fall back to _executeReducePhase`);
      assert.equal(harness.dispatchedEnvelopes.length, 1,
        `${tc.label}: exactly 1 dispatch, zero retries and zero reduce RPC`);
    }
  } finally {
    coord.close();
  }
});

test('W1-service: paged single-shard ephemeral defers on page 0 and completes fused on page 1 ' +
  '(0 separate reduce RPCs; rejects premature defer or unexpected completed)', async () => {
  const coord = createDurableCoordinator();
  try {
    const partials = [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}sum`, partial: '30'}];
    const digest = computeResolvedPartialsDigest([['sum', 30]]);
    const harness = createServiceHarness({
      dispatchAnswer: async (envelope) => {
        assert.notEqual(envelope.payload.invocation.exportName, 'reduce');
        assert.equal(envelope.payload.fusedReduce?.mode,
          CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD);
        assert.ok(envelope.payload.fusedReduce?.pagedLimits !== undefined);
        const pageIndex = envelope.payload.pageRequest.pageIndex;
        const isPage0 = pageIndex === 0;
        return {
          componentResult: JSON.stringify({
            __lagrangePagedOutcome: isPage0 ? 'stepped' : 'finished',
            stateJson: JSON.stringify({pageIndex}),
          }),
          fusedReduce: isPage0 ?
            {status: CALL_CELL_FUSED_REDUCE_STATUS.DEFERRED_NON_FINAL_PAGE} :
            {
              componentResult: '{"total":30}',
              inputPartialsDigest: digest,
              replicaId: 'rep-node-1',
              status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
            },
          handlerProcessed: true,
          pageMeta: {
            hasMore: isPage0,
            inputDigest: `d-${pageIndex}`,
            keyColumns: ['id'],
            nextCursor: buildKeysetPageCursor({
              keyColumns: ['id'],
              lastKeyTuple: [pageIndex + 1],
              pageIndex,
              readViewId: 'rv-w1',
            }),
            pageBytes: 16,
            readViewId: 'rv-w1',
            rowCount: 1,
          },
          partials: isPage0 ? [] : partials,
          processed: true,
          replicaId: 'rep-node-1',
        };
      },
      nowProvider: coord.now,
      pagedExecution: true,
      reduceCoordinator: coord.coordinator,
    });
    const res = await harness.bridge.invoke(makeBridgeCall(coord.now(), 'paged-fused-1'));
    assert.equal(res, '{"total":30}');
    assert.equal(harness.dispatchedEnvelopes.length, 2, 'page 0 + page 1, zero separate reduce');

    // Negative control: COMPLETED on hasMore=true fails closed in CallCellStatementAdapter
    const badPage0Harness = createServiceHarness({
      dispatchAnswer: async () => ({
        componentResult: JSON.stringify({
          __lagrangePagedOutcome: 'stepped',
          stateJson: '{"pageIndex":0}',
        }),
        fusedReduce: {
          componentResult: '{"premature":true}',
          inputPartialsDigest: digest,
          replicaId: 'rep-node-1',
          status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
        },
        handlerProcessed: true,
        pageMeta: {
          hasMore: true,
          inputDigest: 'd-0',
          keyColumns: ['id'],
          nextCursor: buildKeysetPageCursor({
            keyColumns: ['id'],
            lastKeyTuple: [1],
            pageIndex: 0,
            readViewId: 'rv-bad',
          }),
          pageBytes: 16,
          readViewId: 'rv-bad',
          rowCount: 1,
        },
        partials: [],
        processed: true,
        replicaId: 'rep-node-1',
      }),
      nowProvider: coord.now,
      pagedExecution: true,
      reduceCoordinator: coord.coordinator,
    });
    let page0Err = null;
    const origPagedInvoke = badPage0Harness.invoker.invoke.bind(badPage0Harness.invoker);
    badPage0Harness.invoker.invoke = async (req) => {
      try {
        return await origPagedInvoke(req);
      } catch (err) {
        page0Err = err;
        throw err;
      }
    };
    await assert.rejects(() =>
      badPage0Harness.bridge.invoke(makeBridgeCall(coord.now(), 'paged-bad-0')));
    assert.equal(page0Err?.code, CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT);
    assert.equal(badPage0Harness.dispatchedEnvelopes.length, 1);
  } finally {
    coord.close();
  }
});

test('W1-service: P0-B PARTITION_FENCE replan and cold-host activation handover preserve ' +
  'fusedReduce and bind replicaId to executing node', async () => {
  const coord = createDurableCoordinator();
  try {
    let currentLeader = 'node-1';
    let node2Cold = true;
    const publishedLeases = [];
    const partials = [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k1`, partial: '99'}];
    const digest = computeResolvedPartialsDigest([['k1', 99]]);

    const harness = createServiceHarness({
      activationLeases: {
        publishActivationLease: async (serviceId, hostNodeId) => {
          publishedLeases.push({hostNodeId, serviceId});
          node2Cold = false;
          return Object.freeze({
            leaseExpiresAt: coord.now() + 60_000,
            leaseId: `${serviceId}@${hostNodeId}`,
          });
        },
      },
      adapterMaxAttempts: 1,
      dispatchAnswer: async (envelope) => {
        const targetNode = envelope.payload.route.targetNodeId;
        assert.equal(envelope.payload.invocation.exportName, 'run',
          'no separate reduce RPC across replan + activation');
        assert.equal(envelope.payload.fusedReduce?.mode,
          CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD,
          `dispatch to ${targetNode} preserves fusedReduce spec`);
        if (targetNode === 'node-1') {
          currentLeader = 'node-2';
          return {
            handlerProcessed: true,
            invocationOutcome: {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
              invoked: false,
              message: 'partition leader moved to node-2',
              staleKind: CALL_CELL_STALE_KIND.PARTITION_FENCE,
            },
            partials: [],
            processed: false,
          };
        }
        if (targetNode === 'node-2' && node2Cold) {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
            'cold host node-2',
            {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
          );
        }
        return {
          componentResult: '{"run":true}',
          fusedReduce: {
            componentResult: '{"replannedAndFused":99}',
            inputPartialsDigest: digest,
            replicaId: 'rep-node-2',
            status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
          },
          handlerProcessed: true,
          partials,
          processed: true,
          replicaId: 'rep-node-2',
        };
      },
      nowProvider: coord.now,
      reduceCoordinator: coord.coordinator,
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: currentLeader,
        partitionId,
        partitionState: 'NORMAL',
        partitionVersion: 1,
      }),
    });

    const result = await harness.bridge.invoke(makeBridgeCall(coord.now(), 'replan-fused-1'));
    assert.equal(result, '{"replannedAndFused":99}');
    assert.deepEqual(
      harness.dispatchedEnvelopes.map((e) => e.payload.route.targetNodeId),
      ['node-1', 'node-2', 'node-2'],
      'node-1 PARTITION_FENCE -> replan to node-2 (cold) -> activate -> fused success on node-2',
    );
    assert.deepEqual(publishedLeases, [{hostNodeId: 'node-2', serviceId: 'svc-w1'}]);
    assert.equal(coord.sqlCalls.length, 0);
  } finally {
    coord.close();
  }
});

test('W1-service: CallCellStatementAdapter propagates optional string reason and pagedCode ' +
  'from receiver invocationOutcome', async () => {
  const coord = createDurableCoordinator();
  try {
    const harness = createServiceHarness({
      adapterMaxAttempts: 1,
      dispatchAnswer: async (_envelope, callNumber) => {
        if (callNumber === 1) {
          return {
            handlerProcessed: true,
            invocationOutcome: {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              code: CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE,
              invoked: true,
              message: 'partial limit exceeded',
              reason: CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
            },
            partials: [],
            processed: false,
          };
        }
        return {
          handlerProcessed: true,
          invocationOutcome: {
            classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
            code: CALL_CELL_ROUTE_ERROR_CODE.BATCH_BOUND_EXCEEDED,
            invoked: true,
            message: 'state schema mismatch',
            pagedCode: PAGED_EXECUTION_ERROR_CODE.STATE_BUDGET_EXCEEDED,
            reason: PAGED_EXECUTION_ERROR_CODE.STATE_BUDGET_EXCEEDED,
          },
          partials: [],
          processed: false,
        };
      },
      nowProvider: coord.now,
      reduceCoordinator: coord.coordinator,
    });

    await assert.rejects(
      () => harness.adapter.invoke({
        argumentsJson: '{}',
        batch: [],
        deadlineMs: coord.now() + 5000,
        name: 'op-w1',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED &&
        err.invoked === true,
    );

    await assert.rejects(
      () => harness.adapter.invoke({
        argumentsJson: '{}',
        batch: [],
        deadlineMs: coord.now() + 5000,
        name: 'op-w1',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.BATCH_BOUND_EXCEEDED &&
        err.pagedCode === PAGED_EXECUTION_ERROR_CODE.STATE_BUDGET_EXCEEDED &&
        err.reason === PAGED_EXECUTION_ERROR_CODE.STATE_BUDGET_EXCEEDED &&
        err.invoked === true,
    );
  } finally {
    coord.close();
  }
});

test('W1-service: prepareFusedReduceInputs sets invoked=true and preserveReplicaState=true ' +
  'on normalizeEmittedPartialEntries and parsePagedComponentOutcome errors', () => {
  const baseRoute = Object.freeze({replicaId: 'rep-direct-1'});
  const baseSpec = Object.freeze({mode: CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD});

  assert.throws(
    () => prepareFusedReduceInputs({
      formattedPartials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k1`, partial: '{bad-json'}],
      invocationId: 'direct-prep-1#call-1#slot-1',
      partitionId: 'p1',
      rawRunResult: '{"ok":true}',
      route: baseRoute,
      spec: baseSpec,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT &&
      err.invoked === true &&
      err.preserveReplicaState === true,
  );

  assert.throws(
    () => prepareFusedReduceInputs({
      formattedPartials: [],
      invocationId: 'direct-prep-2#call-1#slot-1',
      pageMeta: {hasMore: false},
      partitionId: 'p1',
      rawRunResult: '{"missingPagedEnvelope":true}',
      route: baseRoute,
      spec: baseSpec,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT &&
      err.pagedCode === PAGED_EXECUTION_ERROR_CODE.INVALID_STATE_SCHEMA &&
      err.invoked === true &&
      err.preserveReplicaState === true,
  );
});

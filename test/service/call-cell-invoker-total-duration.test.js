/**
 * The Call Cell invoker records its own end-to-end duration
 * (quest scenario-b-warm-path-phase-telemetry): totalMs covers route
 * resolution, shard dispatch and reduce, read from the telemetry clock, and
 * the telemetry owner stores exactly that value instead of dispatch + reduce.
 * Collaborators are the invoker's real seams; each advances the virtual
 * telemetry clock by a fixed amount per call, so the expected total is exact.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {createCallCellTelemetryStore} from '../../src/diagnostics/call-cell-telemetry.js';
import {configureSharedSyncSectionClock} from '../../src/diagnostics/event-loop-gap-watchdog.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallRoutingFailure,
} from '../../src/service/call-cell-routing-contract.js';

const RESOLVE_MS = 5;
const RUN_MS = 20;
const REDUCE_MS = 7;
const RESULT_JSON = '[{"key":"u1","score":8}]';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-total', roles: Object.freeze(['application']), tenantId: 'tenant-total',
});

function seams(clock, {failRun = false} = {}) {
  const counts = {reduce: 0, resolve: 0, run: 0};
  const route = Object.freeze({
    bindingVersionId: 'bv-total', name: 'total-top', replicaId: 'replica-total',
    serviceId: 'svc-total', statement: 'SELECT user_id, score FROM ratings',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  return {
    counts,
    options: {
      batchExecutor: {
        executeBatches: async () => [],
        planShards: () => ({shards: [{partitionId: 'p1'}], tableName: 'ratings'}),
      },
      batchRowBound: 100,
      partialLimit: 64,
      partitionTopology: {
        resolveShardHost: (_table, partitionId) => Object.freeze({
          activePartitionVersion: 1, hostNodeId: 'node-p1', partitionId,
          partitionReplicaId: `${partitionId}-r1`, partitionState: 'NORMAL', partitionVersion: 1,
        }),
      },
      reduceCoordinator: {
        acquireReduceLease: async (_id, _replica, slotId) => ({slot_id: slotId}),
        publishFinalSnapshot: async () => {},
        publishPartial: async () => {},
        resolveCompletePartialSet: async () => ({
          partials: [['u1', 8]], witness: {schemaVersion: 1, slots: []},
        }),
        seedInvocation: async (_id, slotIds) => ({slotIds}),
      },
      routeResolver: {
        resolve: () => {
          counts.resolve += 1;
          clock.advance(RESOLVE_MS);
          return route;
        },
      },
      statementAdapter: {
        invoke: async (req) => {
          if (req.exportName === 'reduce') {
            counts.reduce += 1;
            clock.advance(REDUCE_MS);
            return {componentResult: RESULT_JSON, replicaId: route.replicaId};
          }
          counts.run += 1;
          clock.advance(RUN_MS);
          if (failRun) {
            throw createCallRoutingFailure(CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED, 'trap');
          }
          return {
            componentResult: '{}',
            partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}u1`, partial: '8'}],
            replicaId: route.replicaId,
          };
        },
      },
    },
  };
}

function virtualClock() {
  let nowMs = 100;
  configureSharedSyncSectionClock(() => nowMs);
  return {advance: (ms) => {
    nowMs += ms;
  }};
}

function expectedTotalMs(counts) {
  return counts.resolve * RESOLVE_MS + counts.run * RUN_MS + counts.reduce * REDUCE_MS;
}

test('a successful and a failed invocation each record their end-to-end totalMs', async () => {
  const clock = virtualClock();
  try {
    const store = createCallCellTelemetryStore();
    const records = [];
    const onInvocationTelemetry = (record) => {
      records.push(record);
      store.recordInvocation(record);
    };
    const ok = seams(clock);
    const invoker = new CallCellInvoker({...ok.options, onInvocationTelemetry});
    const result = await invoker.invoke({
      argumentsJson: '{"topN":1}', name: 'total-top', securityContext: SECURITY_CONTEXT,
    });
    assert.equal(result, RESULT_JSON);
    assert.equal(ok.counts.reduce, 1);
    assert.equal(records[0].totalMs, expectedTotalMs(ok.counts));
    assert.ok(records[0].totalMs > records[0].shardDispatchMs + records[0].reduceMs,
      'route resolution is inside the total, outside dispatch and reduce');

    const failing = seams(clock, {failRun: true});
    const failingInvoker = new CallCellInvoker({...failing.options, onInvocationTelemetry});
    await assert.rejects(failingInvoker.invoke({
      argumentsJson: '{"topN":1}', name: 'total-top', securityContext: SECURITY_CONTEXT,
    }));
    assert.notEqual(records[1].failureCode, 'none');
    assert.equal(failing.counts.reduce, 0);
    assert.equal(records[1].totalMs, expectedTotalMs(failing.counts));

    const {invocations, recentInvocations} = store.snapshot({includeRaftDurability: false});
    assert.equal(invocations.histograms.totalMs.count, 2);
    assert.equal(invocations.histograms.totalMs.sumMs, records[0].totalMs + records[1].totalMs);
    assert.deepEqual(recentInvocations.entries.map((entry) => entry.totalMs),
      [records[0].totalMs, records[1].totalMs]);
  } finally {
    configureSharedSyncSectionClock(null);
  }
});

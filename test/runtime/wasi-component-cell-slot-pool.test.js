/**
 * Production warm component slot pool and canonical exchange buffer sizing
 * witnesses for WasiComponentCellRuntime and invokeCallCell:
 *   1. Concurrent invocations scale across warm slots and queue without
 *      throwing CONCURRENT_INVOCATION or stopping the replica, then scale
 *      idle extra slots back down to minWarmSlots.
 *   2. Per-invocation state is isolated across successive invocations on a
 *      slot, and a fault on one slot terminates only that slot while
 *      active sibling slots and subsequent invocations succeed.
 *   3. Component version change / stop(serviceId) retires all active and
 *      spawning slots and rejects queued waiters cleanly.
 *   4. Deadline expiration, AbortSignal cancellation, and queue-depth
 *      exhaustion while waiting for a slot reject with BUDGET_EXHAUSTED and
 *      preserveReplicaState: true without killing the running replica.
 *   5. Exchange buffers are sized from cell.budgets.context_bytes (64 KiB
 *      instead of 16 MiB) in invokeCallCell and WasiComponentCellRuntime
 *      and reused per slot with zeroed headers across invocations.
 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {before, describe, it} from 'node:test';

import {componentize} from '@bytecodealliance/componentize-js';
import {invokeCallCell} from '../../src/runtime/call-cell-driver-invoke.js';
import {toCellBatch} from '../../src/runtime/call-cell-value-mapping.js';
import {
  WASI_COMPONENT_CELL_ERROR_CODE,
} from '../../src/runtime/wasi-component-cell-errors.js';
import {
  DEFAULT_CELL_EMIT_BUFFER_BYTES,
} from '../../src/runtime/wasi-component-cell-pressure-tracker.js';
import {
  WasiComponentCellRuntime,
} from '../../src/runtime/wasi-component-cell-runtime.js';
import {
  STARTUP_WITNESS_CELL_BUDGETS,
  STARTUP_WITNESS_COMPONENT_BYTES,
  STARTUP_WITNESS_SECOND_COMPONENT_BYTES,
} from './wasi-component-startup-witness-fixture.js';

const CANONICAL_WIT_DIRECTORY = new URL('../../wit', import.meta.url);
const CALL_WORLD_NAME = 'call-cell';
const EXPORT_RUN = 'run';
const EXPORT_REDUCE = 'reduce';
const DISABLED_ENGINE_FEATURES = [
  'random',
  'stdio',
  'clocks',
  'http',
  'fetch-event',
];
const CONTEXT_BYTES_64_KIB = 65_536;
const EMIT_BUDGET_THREE = 3;
const EMIT_BUDGET_ONE = 1;
const NESTED_CALL_BUDGET_ONE = 1;
const MIN_WARM_SLOTS_ONE = 1;
const MIN_WARM_SLOTS_TWO = 2;
const MAX_SLOTS_TWO = 2;
const MAX_SLOTS_THREE = 3;
const MAX_QUEUE_DEPTH_ONE = 1;
const MAX_QUEUE_DEPTH_EIGHT = 8;
const SHORT_IDLE_TTL_MS = 40;
const IDLE_SETTLE_WAIT_MS = 120;
const SHORT_WAIT_DEADLINE_OFFSET_MS = 35;
const CONCURRENT_FANOUT_COUNT = 6;
const BATCH_ROWS = Object.freeze([
  Object.freeze({id: 1, label: null, score: 4.5}),
  Object.freeze({id: 2, label: null, score: 3.5}),
  Object.freeze({id: 3, label: null, score: 4.9}),
]);

let callComponentBytes = null;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, reject, resolve};
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function buildRequestCell(serviceId, overrides = {}) {
  return Object.freeze({
    budgets: {
      ...STARTUP_WITNESS_CELL_BUDGETS,
      ...(overrides.budgets || {}),
    },
    bytes: overrides.bytes || STARTUP_WITNESS_COMPONENT_BYTES,
    capabilities: overrides.capabilities || [],
    exportName: EXPORT_RUN,
    maxQueueDepth: overrides.maxQueueDepth,
    maxSlotsPerService: overrides.maxSlotsPerService,
    minWarmSlots: overrides.minWarmSlots,
    serviceId,
    slotIdleTtlMs: overrides.slotIdleTtlMs,
  });
}

function buildCallCell(serviceId, overrides = {}) {
  return Object.freeze({
    budgets: {
      ...STARTUP_WITNESS_CELL_BUDGETS,
      context_bytes: CONTEXT_BYTES_64_KIB,
      ...(overrides.budgets || {}),
    },
    bytes: new Uint8Array(callComponentBytes),
    capabilities: [],
    exportName: EXPORT_RUN,
    maxQueueDepth: overrides.maxQueueDepth,
    maxSlotsPerService: overrides.maxSlotsPerService,
    minWarmSlots: overrides.minWarmSlots,
    serviceId,
    slotIdleTtlMs: overrides.slotIdleTtlMs,
    world: CALL_WORLD_NAME,
  });
}

before(async () => {
  const guestSource = await readFile(
    new URL(
      '../wasm-service/fixtures/call-cell-world/guest.js',
      import.meta.url,
    ),
    'utf8',
  );
  const {component} = await componentize(guestSource, {
    disableFeatures: DISABLED_ENGINE_FEATURES,
    witPath: CANONICAL_WIT_DIRECTORY.pathname,
    worldName: CALL_WORLD_NAME,
  });
  callComponentBytes = component;
});

describe('WasiComponentCellRuntime warm component slot pool', () => {
  it('scales concurrent invocations across warm slots and drains queued ' +
    'callers without CONCURRENT_INVOCATION, then evicts idle extra slots',
  async () => {
    const serviceId = 'slot-pool-concurrent-scale';
    const runtime = new WasiComponentCellRuntime({
      maxQueueDepth: MAX_QUEUE_DEPTH_EIGHT,
      maxSlotsPerService: MAX_SLOTS_THREE,
      minWarmSlots: MIN_WARM_SLOTS_ONE,
      slotIdleTtlMs: SHORT_IDLE_TTL_MS,
    });
    const gate = deferred();
    let activeReads = 0;
    let peakActiveReads = 0;
    try {
      await runtime.start(buildRequestCell(serviceId));
      const pool = runtime.cells.get(serviceId);
      assert.equal(pool.slots.length, MIN_WARM_SLOTS_ONE);

      const tasks = Array.from({length: CONCURRENT_FANOUT_COUNT}, (_, idx) =>
        runtime.invoke(
          serviceId,
          [idx],
          async () => {
            activeReads += 1;
            peakActiveReads = Math.max(peakActiveReads, activeReads);
            await gate.promise;
            activeReads -= 1;
            return [];
          },
          () => {},
        ),
      );

      while (pool.slots.length < MAX_SLOTS_THREE || activeReads < MAX_SLOTS_THREE) {
        await sleep(10);
      }
      assert.equal(
        pool.slots.length,
        MAX_SLOTS_THREE,
        'pool scales on demand up to maxSlotsPerService',
      );
      assert.equal(
        await runtime.health(serviceId),
        true,
        'health() succeeds immediately while slots are busy within deadline',
      );

      gate.resolve();
      const results = await Promise.all(tasks);
      assert.equal(results.length, CONCURRENT_FANOUT_COUNT);
      assert.equal(peakActiveReads, MAX_SLOTS_THREE);
      assert.equal(
        runtime.witness(serviceId).componentInvocationCount,
        CONCURRENT_FANOUT_COUNT,
      );

      await sleep(IDLE_SETTLE_WAIT_MS);
      assert.equal(
        pool.slots.length,
        MIN_WARM_SLOTS_ONE,
        'extra scale-up slots beyond minWarmSlots are evicted after idle TTL',
      );
      assert.equal(await runtime.health(serviceId), true);
    } finally {
      await runtime.shutdown();
    }
  });

  it('isolates per-invocation state and isolates a faulted slot without ' +
    'killing active sibling slots or marking the replica unhealthy',
  async () => {
    const serviceId = 'slot-pool-fault-isolation';
    const runtime = new WasiComponentCellRuntime({
      maxSlotsPerService: MAX_SLOTS_THREE,
      minWarmSlots: MIN_WARM_SLOTS_TWO,
    });
    const siblingEntered = deferred();
    const releaseSibling = deferred();
    try {
      await runtime.start(buildCallCell(serviceId));
      const pool = runtime.cells.get(serviceId);
      assert.equal(pool.slots.length, MIN_WARM_SLOTS_TWO);
      const initialGeneration = runtime.witness(serviceId).generation;
      const batch = toCellBatch(BATCH_ROWS, BATCH_ROWS.length);

      // Healthy invocation 1 sits in flight on slot A
      const siblingPromise = runtime.invoke(
        serviceId,
        [batch, JSON.stringify({topN: 2})],
        async () => {
          siblingEntered.resolve();
          await releaseSibling.promise;
          return [];
        },
        () => {},
        () => {},
        {
          callContext: {
            emitBudget: EMIT_BUDGET_THREE,
            nestedCallBudget: NESTED_CALL_BUDGET_ONE,
          },
          exportName: EXPORT_RUN,
        },
      );
      await siblingEntered.promise;

      // Invocation 2 runs concurrently on slot B and faults (missing callContext
      // causes guest emit host import failure in the worker)
      let faultError = null;
      try {
        await runtime.invoke(
          serviceId,
          [batch, JSON.stringify({topN: 2})],
          () => [],
          () => {},
          () => {},
          {exportName: EXPORT_RUN},
        );
      } catch (error) {
        faultError = error;
      }
      assert.ok(faultError, 'faulted invocation must reject');
      assert.equal(
        faultError.preserveReplicaState,
        true,
        'fault on one slot while sibling slot is active preserves replica state',
      );

      // Release sibling slot A and verify it completes with isolated partials
      releaseSibling.resolve();
      const siblingOutcome = await siblingPromise;
      assert.equal(siblingOutcome.partials.length, EMIT_BUDGET_THREE);

      // Subsequent invocation on the surviving pool succeeds with clean state
      const followUpOutcome = await runtime.invoke(
        serviceId,
        [batch, JSON.stringify({topN: 1})],
        () => [],
        () => {},
        () => {},
        {
          callContext: {
            emitBudget: EMIT_BUDGET_ONE,
            nestedCallBudget: NESTED_CALL_BUDGET_ONE,
          },
          exportName: EXPORT_RUN,
        },
      );
      assert.equal(
        followUpOutcome.partials.length,
        EMIT_BUDGET_ONE,
        'subsequent invocation sees clean emit buffer state with no leftover partials',
      );
      assert.equal(await runtime.health(serviceId), true);
      assert.equal(runtime.witness(serviceId).generation, initialGeneration);
    } finally {
      await runtime.shutdown();
    }
  });

  it('retires all slots and rejects queued waiters on stop(serviceId) and ' +
    'component version replacement',
  async () => {
    const serviceId = 'slot-pool-version-retirement';
    const runtime = new WasiComponentCellRuntime({
      maxQueueDepth: MAX_QUEUE_DEPTH_EIGHT,
      maxSlotsPerService: MIN_WARM_SLOTS_ONE,
      minWarmSlots: MIN_WARM_SLOTS_ONE,
    });
    const slotEntered = deferred();
    const holdSlot = deferred();
    try {
      await runtime.start(buildRequestCell(serviceId));
      const v1Witness = runtime.witness(serviceId);
      assert.ok(v1Witness);

      const activeInvocation = runtime.invoke(
        serviceId,
        [0],
        async () => {
          slotEntered.resolve();
          await holdSlot.promise;
          return [];
        },
        () => {},
      );
      await slotEntered.promise;

      const queuedWaiter = runtime.invoke(
        serviceId,
        [0],
        () => [],
        () => {},
      );

      const stopPromise = runtime.stop(serviceId);
      await assert.rejects(
        () => queuedWaiter,
        (error) =>
          error?.code === WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE &&
          error?.preserveReplicaState === true,
      );
      holdSlot.resolve();
      await Promise.allSettled([activeInvocation, stopPromise]);
      assert.equal(runtime.instanceCount, 0);
      assert.equal(runtime.witness(serviceId), null);

      // Start new component version under the same serviceId
      await runtime.start(buildRequestCell(serviceId, {
        bytes: STARTUP_WITNESS_SECOND_COMPONENT_BYTES,
        capabilities: ['cap-0'],
      }));
      const v2Witness = runtime.witness(serviceId);
      assert.ok(v2Witness);
      assert.notEqual(v2Witness.generation, v1Witness.generation);
      assert.equal(await runtime.health(serviceId), true);
    } finally {
      await runtime.shutdown();
    }
  });

  it('rejects queued waiters on deadline expiration, AbortSignal cancellation, ' +
    'and queue saturation with BUDGET_EXHAUSTED and preserveReplicaState: true',
  async () => {
    const serviceId = 'slot-pool-queue-cancellation';
    const runtime = new WasiComponentCellRuntime({
      maxQueueDepth: MAX_QUEUE_DEPTH_ONE,
      maxSlotsPerService: MIN_WARM_SLOTS_ONE,
      minWarmSlots: MIN_WARM_SLOTS_ONE,
    });
    const slotEntered = deferred();
    const releaseSlot = deferred();
    try {
      await runtime.start(buildRequestCell(serviceId));
      const activeInvocation = runtime.invoke(
        serviceId,
        [0],
        async () => {
          slotEntered.resolve();
          await releaseSlot.promise;
          return [];
        },
        () => {},
      );
      await slotEntered.promise;

      // 1. Deadline expiration while waiting in queue
      let deadlineCancelledReason = null;
      const deadlineWaiter = runtime.invoke(
        serviceId,
        [0],
        () => [],
        () => {},
        (reason) => {
          deadlineCancelledReason = reason;
        },
        {deadlineMs: Date.now() + SHORT_WAIT_DEADLINE_OFFSET_MS},
      );
      await assert.rejects(
        () => deadlineWaiter,
        (error) =>
          error?.code === WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED &&
          error?.preserveReplicaState === true,
      );
      assert.match(deadlineCancelledReason, /wall_time_ms/u);

      // 2. AbortSignal cancellation while waiting in queue + queue depth saturation
      const abortController = new AbortController();
      const abortWaiter = runtime.invoke(
        serviceId,
        [0],
        () => [],
        () => {},
        () => {},
        {signal: abortController.signal},
      );

      // Queue depth is 1 and abortWaiter occupies it -> next caller gets queue depth exhausted
      await assert.rejects(
        () => runtime.invoke(serviceId, [0], () => [], () => {}),
        (error) =>
          error?.code === WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED &&
          error?.preserveReplicaState === true,
      );

      abortController.abort();
      await assert.rejects(
        () => abortWaiter,
        (error) =>
          error?.code === WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED &&
          error?.preserveReplicaState === true,
      );

      // Release the active invocation and verify replica remains completely healthy
      releaseSlot.resolve();
      await activeInvocation;
      assert.equal(await runtime.health(serviceId), true);
      await runtime.invoke(serviceId, [0], () => [], () => {});
      assert.equal(runtime.witness(serviceId).componentInvocationCount, 2);
    } finally {
      await runtime.shutdown();
    }
  });

  it('sizes exchange buffers from cell.budgets.context_bytes (64 KiB instead ' +
    'of 16 MiB) and reuses the slot SharedArrayBuffer across invocations',
  async () => {
    const serviceId = 'slot-pool-canonical-buffer-size';
    const runtime = new WasiComponentCellRuntime({
      maxSlotsPerService: MAX_SLOTS_TWO,
      minWarmSlots: MIN_WARM_SLOTS_ONE,
    });
    const cell = buildCallCell(serviceId, {
      budgets: {
        ...STARTUP_WITNESS_CELL_BUDGETS,
        context_bytes: CONTEXT_BYTES_64_KIB,
      },
    });
    try {
      await runtime.start(cell);
      const batch = toCellBatch(BATCH_ROWS, BATCH_ROWS.length);
      let capturedOptions = null;

      const firstOutcome = await invokeCallCell(
        {
          cell,
          failLifecycle: (cause) => {
            throw cause;
          },
          invokeComponent: (id, args, read, write, options) => {
            capturedOptions = options;
            return runtime.invoke(id, args, read, write, () => {}, options);
          },
          stopComponent: (id) => runtime.stop(id),
        },
        {
          args: [batch, JSON.stringify({topN: 2})],
          callCell: {
            emitBudget: EMIT_BUDGET_THREE,
            nestedCallBudget: NESTED_CALL_BUDGET_ONE,
          },
          exportName: EXPORT_RUN,
        },
        serviceId,
        cell,
      );

      assert.equal(
        capturedOptions?.callContext?.emitBufferBytes,
        CONTEXT_BYTES_64_KIB,
        'invokeCallCell threads emitBufferBytes from cell.budgets.context_bytes',
      );
      assert.equal(firstOutcome.partials.length, EMIT_BUDGET_THREE);

      const telemetryAfterFirst = runtime.getRuntimePressureTelemetry();
      assert.equal(
        telemetryAfterFirst.peakEmitBufferBytes,
        CONTEXT_BYTES_64_KIB,
        'peak emit buffer allocation is 64 KiB, never the 16 MiB maximum cap',
      );
      assert.ok(
        telemetryAfterFirst.peakEmitBufferBytes <
          DEFAULT_CELL_EMIT_BUFFER_BYTES,
      );
      assert.equal(telemetryAfterFirst.activeEmitBufferBytes, 0);

      const pool = runtime.cells.get(serviceId);
      const firstBuffer = pool.slots[0].reusableEmitBuffer;
      assert.ok(firstBuffer instanceof SharedArrayBuffer);
      assert.equal(firstBuffer.byteLength, CONTEXT_BYTES_64_KIB);

      // Direct runtime.invoke without explicit emitBufferBytes also defaults
      // from state.cell.budgets.context_bytes and reuses the slot buffer
      const secondOutcome = await runtime.invoke(
        serviceId,
        [[...firstOutcome.partials.map((p) => [p.key.slice(8), p.partial])],
          JSON.stringify({topN: 2})],
        () => [],
        () => {},
        () => {},
        {
          callContext: {
            emitBudget: EMIT_BUDGET_THREE,
            nestedCallBudget: NESTED_CALL_BUDGET_ONE,
          },
          exportName: EXPORT_REDUCE,
        },
      );
      assert.ok(secondOutcome.value);
      assert.equal(
        pool.slots[0].reusableEmitBuffer,
        firstBuffer,
        'slot reuses its cached SharedArrayBuffer across invocations',
      );
      assert.equal(
        runtime.getRuntimePressureTelemetry().peakEmitBufferBytes,
        CONTEXT_BYTES_64_KIB,
      );
    } finally {
      await runtime.shutdown();
    }
  });
});

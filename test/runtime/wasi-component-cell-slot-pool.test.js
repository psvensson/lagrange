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
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {before, describe, it} from 'node:test';

import {componentize} from '@bytecodealliance/componentize-js';
import {UNIFIED_SERVICE_TYPE} from '../../src/constants/index.js';
import {RUNTIME_KIND} from '../../src/constants/runtime.js';
import {
  bindDeploymentArtifact,
  buildBindingRow,
  canonicalJson,
  normalizeDeploymentBinding,
  projectBinding,
} from '../../src/control-plane/owners/deployment-binding-contract.js';
import {
  buildActivatedRequestBindingServiceDefinition,
  buildRequestBindingServiceDefinition,
} from '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {invokeCallCell} from '../../src/runtime/call-cell-driver-invoke.js';
import {
  HOST_CALL_ERROR_CODE,
} from '../../src/runtime/cell-host-call-protocol.js';
import {toCellBatch} from '../../src/runtime/call-cell-value-mapping.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from '../../src/runtime/service-runtime-lifecycle.js';
import {
  WASI_COMPONENT_CELL_ERROR_CODE,
  WasiComponentCellError,
} from '../../src/runtime/wasi-component-cell-errors.js';
import {
  DEFAULT_CELL_EMIT_BUFFER_BYTES,
  createInvocationSignalWatcher,
} from '../../src/runtime/wasi-component-cell-pressure-tracker.js';
import {
  WasiComponentCellRuntime,
} from '../../src/runtime/wasi-component-cell-runtime.js';
import {
  handlePoolSlotFault,
} from '../../src/runtime/wasi-component-cell-slot-pool.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  CallCellRoutingError,
} from '../../src/service/call-cell-routing-contract.js';
import {
  mapCallHandlerNonRoutingErrorCode,
} from '../../src/service/call-nested-invocation-custody.js';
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

function createCallCellAbortFixture({
  digestChar,
  maxSlotsPerService,
  minWarmSlots,
  name,
  nodeId,
  packageChar,
  tenantId,
}) {
  const sha256 = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
  const bytes = new Uint8Array(callComponentBytes);
  const manifest = {
    artifact: {
      digest: `sha256:${digestChar.repeat(64)}`,
      media_type: 'application/wasm',
      ref: `registry.example.test/acme/${name}:1.0.0`,
      type: 'oci',
    },
    capabilities: [],
    exports: [{interface: 'call_v1', name: EXPORT_RUN}],
    name,
    runtime: {kind: RUNTIME_KIND.WASM_COMPONENT},
    schema_version: 3,
    version: '1.0.0',
  };
  const artifact = {
    artifactDigest: manifest.artifact.digest,
    bytes,
    manifest,
    manifestDigest: sha256(canonicalJson(manifest)),
    packageId: `service-package-${packageChar.repeat(64)}`,
    payloadDigest: sha256(bytes),
  };
  const declaration = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      budgets: {
        ...STARTUP_WITNESS_CELL_BUDGETS,
        context_bytes: CONTEXT_BYTES_64_KIB,
        wall_time_ms: 10_000,
      },
      name: `${name}-op`,
      schema_version: 2,
      source: {kind: 'call', name: `${name}-op`, statement: 'SELECT id FROM items'},
      target: {
        export_name: EXPORT_RUN,
        manifest_digest: artifact.manifestDigest,
        package_id: artifact.packageId,
      },
    }),
    artifact,
  );
  const bindingRow = buildBindingRow(
    declaration,
    {principal: 'app-user', roles: ['application'], tenantId},
    1,
  );
  const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
  const definition = buildActivatedRequestBindingServiceDefinition(
    compiled, projectBinding(bindingRow),
  );
  const replicaId = `${definition.service_id}-r1`;
  const handle = {
    ...definition,
    entityId: definition.service_id,
    nodeId,
    replicaId,
    serviceId: replicaId,
    serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    tenantId,
  };
  const state = {blockBridge: false, bridgeEnteredCount: 0, bridgeWaiter: null};
  const projectedStatuses = [];
  const cellRuntime = new WasiComponentCellRuntime({maxSlotsPerService, minWarmSlots});
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact,
    componentRuntime: cellRuntime,
  });
  driver.setRequestCallBridge(async () => {
    if (state.blockBridge) {
      state.bridgeEnteredCount += 1;
      state.bridgeWaiter?.(state.bridgeEnteredCount);
      await new Promise(() => {});
    }
    return JSON.stringify({ok: true});
  });
  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  lifecycle.setStateProjectionWriter(async (_serviceId, stateRow) => {
    projectedStatuses.push(stateRow.status);
  });
  const batch = toCellBatch(BATCH_ROWS, BATCH_ROWS.length);
  const invokeCell = (signal = null) => lifecycle.invoke(handle, {
    args: [batch, JSON.stringify({topN: 2})],
    callCell: {emitBudget: EMIT_BUDGET_THREE, nestedCallBudget: NESTED_CALL_BUDGET_ONE},
    durableFence: false,
    exportName: EXPORT_RUN,
    ...(signal ? {signal} : {}),
  });
  return {
    batch, cellRuntime, driver, handle, invokeCell, lifecycle, projectedStatuses, replicaId, state,
  };
}

async function waitForPoolReadyCount(pool, expectedCount) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (pool.slots.filter((slot) => slot.ready && !slot.busy).length >= expectedCount) {
      return;
    }
    await sleep(10);
  }
  assert.fail(`Timed out waiting for ${expectedCount} ready warm slots`);
}

function spySlotPostMessages(slots) {
  let invokeCount = 0;
  const originals = slots.map((slot) => {
    const original = slot.worker.postMessage.bind(slot.worker);
    slot.worker.postMessage = (message, ...rest) => {
      if (message?.type === 'invoke') invokeCount += 1;
      return original(message, ...rest);
    };
    return {original, slot};
  });
  return {
    getInvokeCount: () => invokeCount,
    restore: () => {
      for (const {original, slot} of originals) slot.worker.postMessage = original;
    },
  };
}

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

  it('preserves healthy minWarmSlots:1 Call Cell replica on mid-flight caller ' +
    'AbortSignal cancellation and respawns the aborted slot cleanly',
  async () => {
    const sha256 = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
    const bytes = new Uint8Array(callComponentBytes);
    const manifest = {
      artifact: {
        digest: `sha256:${'3'.repeat(64)}`,
        media_type: 'application/wasm',
        ref: 'registry.example.test/acme/abort-call-cell:1.0.0',
        type: 'oci',
      },
      capabilities: [],
      exports: [{interface: 'call_v1', name: EXPORT_RUN}],
      name: 'abort-call-cell',
      runtime: {kind: RUNTIME_KIND.WASM_COMPONENT},
      schema_version: 3,
      version: '1.0.0',
    };
    const artifact = {
      artifactDigest: manifest.artifact.digest,
      bytes,
      manifest,
      manifestDigest: sha256(canonicalJson(manifest)),
      packageId: `service-package-${'4'.repeat(64)}`,
      payloadDigest: sha256(bytes),
    };
    const declaration = bindDeploymentArtifact(
      normalizeDeploymentBinding({
        budgets: {
          ...STARTUP_WITNESS_CELL_BUDGETS,
          context_bytes: CONTEXT_BYTES_64_KIB,
          wall_time_ms: 10_000,
        },
        name: 'abort-witness-call-op',
        schema_version: 2,
        source: {
          kind: 'call',
          name: 'abort-witness-call-op',
          statement: 'SELECT id FROM items',
        },
        target: {
          export_name: EXPORT_RUN,
          manifest_digest: artifact.manifestDigest,
          package_id: artifact.packageId,
        },
      }),
      artifact,
    );
    const bindingRow = buildBindingRow(
      declaration,
      {principal: 'app-user', roles: ['application'], tenantId: 'tenant-abort'},
      1,
    );
    const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
    const definition = buildActivatedRequestBindingServiceDefinition(
      compiled,
      projectBinding(bindingRow),
    );
    const replicaId = `${definition.service_id}-r1`;
    const handle = {
      ...definition,
      entityId: definition.service_id,
      nodeId: 'abort-witness-node-1',
      replicaId,
      serviceId: replicaId,
      serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      tenantId: 'tenant-abort',
    };

    let blockBridge = false;
    let hostCallEntered = deferred();
    const projectedStatuses = [];
    const cellRuntime = new WasiComponentCellRuntime({
      maxSlotsPerService: MIN_WARM_SLOTS_ONE,
      minWarmSlots: MIN_WARM_SLOTS_ONE,
    });
    const driver = new WasmComponentDriver({
      artifactLoader: async () => artifact,
      componentRuntime: cellRuntime,
    });
    driver.setRequestCallBridge(async () => {
      if (blockBridge) {
        hostCallEntered.resolve();
        await new Promise(() => {});
      }
      return JSON.stringify({ok: true});
    });
    const registry = new RuntimeDriverRegistry();
    registry.register(driver);
    registry.freeze();
    const lifecycle = new ServiceRuntimeLifecycle(registry);
    lifecycle.setStateProjectionWriter(async (_serviceId, stateRow) => {
      projectedStatuses.push(stateRow.status);
    });

    const batch = toCellBatch(BATCH_ROWS, BATCH_ROWS.length);
    const invokeCell = (signal = null) => lifecycle.invoke(handle, {
      args: [batch, JSON.stringify({topN: 2})],
      callCell: {
        emitBudget: EMIT_BUDGET_THREE,
        nestedCallBudget: NESTED_CALL_BUDGET_ONE,
      },
      durableFence: false,
      exportName: EXPORT_RUN,
      ...(signal ? {signal} : {}),
    });

    const abortReasons = [
      {
        label: 'CallCellRoutingError(DEADLINE_EXHAUSTED) with preserveReplicaState:false',
        expectedCode: CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
        reason: () => new CallCellRoutingError(
          CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          'sibling fan-out branch failed',
          {preserveReplicaState: false},
        ),
      },
      {
        label: 'custom Error abort reason',
        expectedCode: undefined,
        reason: () => new Error('caller cancelled fan-out branch'),
      },
      {
        label: 'frozen Error abort reason',
        expectedCode: undefined,
        reason: () => Object.freeze(new Error('frozen caller abort reason')),
      },
    ];

    try {
      await lifecycle.prepare(handle, {nodeId: handle.nodeId});
      await lifecycle.start(handle);
      assert.deepEqual(projectedStatuses, ['created', 'active']);
      const pool = cellRuntime.cells.get(replicaId);
      assert.equal(pool.slots.length, MIN_WARM_SLOTS_ONE);

      for (const scenario of abortReasons) {
        const slotBefore = pool.slots[0];
        assert.ok(slotBefore && slotBefore.ready, `warm slot ready before ${scenario.label}`);
        blockBridge = true;
        hostCallEntered = deferred();
        const controller = new AbortController();
        const invokePromise = invokeCell(controller.signal);
        await hostCallEntered.promise;

        const reason = scenario.reason();
        const hadPreserveProp = Object.hasOwn(reason, 'preserveReplicaState');
        const initialPreserveValue = reason.preserveReplicaState;
        controller.abort(reason);
        let caughtError = null;
        try {
          await invokePromise;
        } catch (error) {
          caughtError = error;
        }
        assert.ok(caughtError, `aborted invoke must reject (${scenario.label})`);
        assert.notEqual(
          caughtError,
          reason,
          `caller abort must return a fresh wrapper without mutating signal.reason (${scenario.label})`,
        );
        assert.equal(Object.hasOwn(reason, 'preserveReplicaState'), hadPreserveProp);
        assert.equal(reason.preserveReplicaState, initialPreserveValue);
        assert.equal(Object.getOwnPropertySymbols(reason).length, 0);
        assert.equal(
          caughtError.preserveReplicaState,
          true,
          `caller abort must mark preserveReplicaState:true (${scenario.label})`,
        );
        if (scenario.expectedCode) {
          assert.equal(
            caughtError.cause?.code ?? caughtError.code,
            scenario.expectedCode,
            `must preserve routing error code (${scenario.label})`,
          );
          assert.equal(
            mapCallHandlerNonRoutingErrorCode(caughtError),
            scenario.expectedCode,
            `wrapped abort error must map cleanly to ${scenario.expectedCode} (${scenario.label})`,
          );
        }
        assert.equal(
          slotBefore.terminated,
          true,
          `aborted worker slot must terminate rather than return idle (${scenario.label})`,
        );
        assert.deepEqual(
          projectedStatuses,
          ['created', 'active'],
          `caller abort must never project FAILED to SERVICES (${scenario.label})`,
        );
        assert.deepEqual(
          await driver.health(handle),
          {status: HEALTH_STATUS.HEALTHY},
          `driver.health() must stay healthy after abort (${scenario.label})`,
        );
        assert.equal(pool.slots.length, MIN_WARM_SLOTS_ONE);
        assert.notEqual(
          pool.slots[0],
          slotBefore,
          `replacement warm slot must replace aborted slot (${scenario.label})`,
        );

        blockBridge = false;
        const followUp = await invokeCell();
        assert.equal(
          followUp.partials.length,
          EMIT_BUDGET_THREE,
          `very next invoke() must succeed cleanly (${scenario.label})`,
        );
      }

      // Raw slot fault path: caller-signal abort and CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED
      // terminate ONLY that raw slot, mark preserveReplicaState:true, and never call runtime.stop.
      for (const makeFault of [
        () => {
          const ac = new AbortController();
          ac.abort(new Error('raw slot caller abort'));
          const watcher = createInvocationSignalWatcher(ac.signal, () => {});
          return watcher.promise.catch((error) => error);
        },
        () => Promise.resolve(new CallCellRoutingError(
          CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          'raw slot deadline exhausted',
          {preserveReplicaState: false},
        )),
      ]) {
        const fault = await makeFault();
        let stopCalls = 0;
        const terminatedSlots = [];
        const rawSlot = {busy: true, draining: false};
        const fakeRuntime = {
          async stop() {
            stopCalls += 1;
          },
          async terminateCellState(slot) {
            terminatedSlots.push(slot);
          },
        };
        let thrown = null;
        try {
          await handlePoolSlotFault(
            fakeRuntime, 'raw-slot-service', null, rawSlot, fault, () => {},
          );
        } catch (error) {
          thrown = error;
        }
        assert.ok(thrown);
        assert.equal(thrown.preserveReplicaState, true);
        assert.deepEqual(terminatedSlots, [rawSlot]);
        assert.equal(stopCalls, 0);
      }
    } finally {
      await lifecycle.shutdown().catch(() => {});
    }
  });

  it('terminates all concurrent slots on a shared AbortController (including pre-marked ' +
    'preserveReplicaState:true reason) without mutating signal.reason, and fails fast ' +
    'without posting INVOKE on pre-aborted signals',
  async () => {
    const fixture = createCallCellAbortFixture({
      digestChar: '5',
      maxSlotsPerService: MAX_SLOTS_TWO,
      minWarmSlots: MIN_WARM_SLOTS_TWO,
      name: 'shared-abort-call-cell',
      nodeId: 'shared-abort-node-1',
      packageChar: '6',
      tenantId: 'tenant-shared-abort',
    });
    const {
      batch, cellRuntime, driver, handle, invokeCell, lifecycle,
      projectedStatuses, replicaId, state,
    } = fixture;
    try {
      await lifecycle.prepare(handle, {nodeId: handle.nodeId});
      await lifecycle.start(handle);
      assert.deepEqual(projectedStatuses, ['created', 'active']);
      const pool = cellRuntime.cells.get(replicaId);
      assert.equal(pool.slots.length, MIN_WARM_SLOTS_TWO);

      for (const preserveBefore of [true, false]) {
        await waitForPoolReadyCount(pool, MIN_WARM_SLOTS_TWO);
        const [slotA, slotB] = [...pool.slots];
        const bothEntered = deferred();
        state.blockBridge = true;
        state.bridgeEnteredCount = 0;
        state.bridgeWaiter = (count) => {
          if (count >= 2) bothEntered.resolve();
        };

        const sharedController = new AbortController();
        const sharedReason = new CallCellRoutingError(
          CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          `shared fan-out abort (preserve=${preserveBefore})`,
          {preserveReplicaState: preserveBefore},
        );
        const p1 = invokeCell(sharedController.signal).catch((err) => err);
        const p2 = invokeCell(sharedController.signal).catch((err) => err);
        await bothEntered.promise;

        sharedController.abort(sharedReason);
        const [err1, err2] = await Promise.all([p1, p2]);
        for (const err of [err1, err2]) {
          assert.ok(err instanceof Error);
          assert.notEqual(err, sharedReason);
          assert.notEqual(err.cause, sharedReason);
          assert.equal(err.cause?.cause, sharedReason);
          assert.equal(err.preserveReplicaState, true);
          assert.equal(err.cause?.preserveReplicaState, true);
          assert.equal(err.cause?.code, CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED);
          assert.equal(
            mapCallHandlerNonRoutingErrorCode(err),
            CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          );
          assert.equal(
            mapCallHandlerNonRoutingErrorCode(err.cause),
            CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          );
        }
        assert.notEqual(err1.cause, err2.cause, 'each concurrent invocation receives its own wrapper');
        assert.equal(
          sharedReason.preserveReplicaState,
          preserveBefore,
          'shared signal.reason must never be mutated in place',
        );
        assert.equal(Object.getOwnPropertySymbols(sharedReason).length, 0);
        assert.equal(slotA.terminated, true, 'first aborted slot worker must terminate');
        assert.equal(slotB.terminated, true, 'second aborted slot worker must terminate');
        assert.equal(pool.slots.includes(slotA), false);
        assert.equal(pool.slots.includes(slotB), false);
        assert.deepEqual(projectedStatuses, ['created', 'active']);
        assert.deepEqual(await driver.health(handle), {status: HEALTH_STATUS.HEALTHY});

        await waitForPoolReadyCount(pool, MIN_WARM_SLOTS_TWO);
        state.blockBridge = false;
        const [ok1, ok2] = await Promise.all([invokeCell(), invokeCell()]);
        assert.equal(ok1.partials.length, EMIT_BUDGET_THREE);
        assert.equal(ok2.partials.length, EMIT_BUDGET_THREE);
      }

      // Pre-aborted AbortSignal (both before invoke() and right before worker send())
      // fails fast without posting INVOKE to any worker or killing a warm healthy slot.
      await waitForPoolReadyCount(pool, MIN_WARM_SLOTS_TWO);
      const warmSlotsBefore = [...pool.slots];
      const spy = spySlotPostMessages(warmSlotsBefore);
      try {
        const preAbortedController = new AbortController();
        const preReason = new CallCellRoutingError(
          CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          'already aborted before invoke',
          {preserveReplicaState: false},
        );
        preAbortedController.abort(preReason);
        await assert.rejects(
          () => invokeCell(preAbortedController.signal),
          (error) => error?.preserveReplicaState === true,
        );
        assert.equal(preReason.preserveReplicaState, false);
        assert.equal(Object.getOwnPropertySymbols(preReason).length, 0);

        const preSendController = new AbortController();
        const preSendReason = new CallCellRoutingError(
          CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          'aborted right before worker send',
          {preserveReplicaState: false},
        );
        const preSendError = await cellRuntime.invoke(
          replicaId,
          [batch, JSON.stringify({topN: 2})],
          () => [],
          () => {},
          () => {},
          {
            beforeComponentInvoke: () => preSendController.abort(preSendReason),
            callContext: {
              emitBudget: EMIT_BUDGET_THREE,
              nestedCallBudget: NESTED_CALL_BUDGET_ONE,
            },
            exportName: EXPORT_RUN,
            signal: preSendController.signal,
          },
        ).catch((err) => err);
        assert.ok(preSendError instanceof Error);
        assert.notEqual(preSendError, preSendReason);
        assert.equal(preSendError.cause, preSendReason);
        assert.equal(preSendError.preserveReplicaState, true);
        assert.equal(preSendError.code, CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED);
        assert.equal(
          mapCallHandlerNonRoutingErrorCode(preSendError),
          CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
        );
        assert.equal(preSendReason.preserveReplicaState, false);
        assert.equal(Object.getOwnPropertySymbols(preSendReason).length, 0);
        assert.equal(
          spy.getInvokeCount(),
          0,
          'pre-aborted signals must never post CELL_MESSAGE.INVOKE to a worker',
        );
        for (const slot of warmSlotsBefore) {
          assert.equal(slot.terminated, false, 'pre-aborted signal must not kill warm slot');
          assert.equal(pool.slots.includes(slot), true);
        }
      } finally {
        spy.restore();
      }

      const afterPreAbort = await invokeCell();
      assert.equal(afterPreAbort.partials.length, EMIT_BUDGET_THREE);
      assert.deepEqual(projectedStatuses, ['created', 'active']);
    } finally {
      await lifecycle.shutdown().catch(() => {});
    }
  });

  it('fences and stops single-slot pools and raw slots on UNFINISHED_CHILD_WORK ' +
    'instead of preserving replica state',
  async () => {
    const serviceId = 'unfinished-child-work-fence-svc';
    const makeFault = () => new WasiComponentCellError(
      HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK,
      'request returned with unfinished child work',
    );

    // 1. Single-slot pool path (minWarmSlots: 1, no surviving sibling activity)
    const poolSlot = {
      busy: true,
      draining: false,
      hostCallSeq: 0,
      idleTimer: null,
      ready: true,
      terminated: false,
      waitingOnHostCall: false,
    };
    const pool = {
      cell: {serviceId, world: 'request-cell'},
      compiledComponent: {},
      drainWaiters: [],
      draining: false,
      isSlotPool: true,
      maxParentHoldExpansionSlots: 0,
      maxQueueDepth: 0,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
      serviceGeneration: 1,
      slots: [poolSlot],
      startingSlots: new Set(),
      stopped: false,
      waiters: [],
    };
    const poolStops = [];
    const poolTerminated = [];
    let spawnCalls = 0;
    const poolRuntime = {
      isCurrentServiceGeneration: () => true,
      spawnPoolSlotWorker() {
        spawnCalls += 1;
        throw new Error('must not respawn a slot on UNFINISHED_CHILD_WORK');
      },
      async stop(id, opts) {
        poolStops.push({id, opts});
      },
      async terminateCellState(slot) {
        poolTerminated.push(slot);
      },
    };
    let poolThrown = null;
    try {
      await handlePoolSlotFault(
        poolRuntime, serviceId, pool, poolSlot, makeFault(), () => {},
      );
    } catch (error) {
      poolThrown = error;
    }
    assert.ok(poolThrown);
    assert.equal(poolThrown.code, HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK);
    assert.notEqual(poolThrown.preserveReplicaState, true);
    assert.equal(spawnCalls, 0);
    assert.deepEqual(poolTerminated, [poolSlot]);
    assert.deepEqual(poolStops, [{id: serviceId, opts: {force: true}}]);

    // 2. Raw slot path
    const rawSlot = {busy: true, draining: false};
    const rawStops = [];
    const rawTerminated = [];
    const rawRuntime = {
      async stop(id, opts) {
        rawStops.push({id, opts});
      },
      async terminateCellState(slot) {
        rawTerminated.push(slot);
      },
    };
    let rawThrown = null;
    try {
      await handlePoolSlotFault(
        rawRuntime, serviceId, null, rawSlot, makeFault(), () => {},
      );
    } catch (error) {
      rawThrown = error;
    }
    assert.ok(rawThrown);
    assert.equal(rawThrown.code, HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK);
    assert.notEqual(rawThrown.preserveReplicaState, true);
    assert.deepEqual(rawTerminated, []);
    assert.deepEqual(rawStops, [{id: serviceId, opts: {force: true}}]);
  });
});

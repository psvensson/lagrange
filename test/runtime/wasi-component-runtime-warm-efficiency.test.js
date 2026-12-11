/**
 * Quest wasi-component-runtime-warm-efficiency (W2) deterministic witnesses:
 *   1. Shared compiled WebAssembly.Module per (derivation, memory_bytes) across
 *      concurrent workers and scale-up slots with 100% isolated linear memory,
 *      zero derivedFiles cloning, pre-spawn bad memory_bytes refusal without
 *      cache poisoning, transient compile error eviction, bounded LRU (8), and
 *      R13 release on pool stop, derivation retention eviction, and shutdown.
 *   2. CPU budget monitor pauses worker.cpuUsage() polling during host-call
 *      Atomics.wait (0 polls while blocked), skips polling on <250 ms warm
 *      calls, resumes on host-call return and kills post-host-call runaway
 *      loops within budget + <= 15 ms, kills 50 ms direct runaway loops
 *      accurately in <= 4 polls, and refreshes lastKnownCpuUsage via PONG.
 *   3. HEALTH_CHECK_MODE.ADMISSION skips idle-slot PING within the 5 s
 *      freshness window across post-start #startRequestCell, Request Cell
 *      handler, and Call Cell handler, while failing closed immediately on
 *      drain/stop/worker-exit, falling back to PING on freshness expiry or
 *      clock-backward skew, rejecting invalid modes, keeping non-error
 *      INVOKE_RESULT/PONG freshness updates distinct from error replies, and
 *      preserving active PING for default/ACTIVE_PROBE callers.
 *   4. DEFAULT_SLOT_IDLE_TTL_MS === 300_000 with DEFAULT_MIN_WARM_SLOTS === 1
 *      and immediate idle-slot eviction under memory pressure preserved.
 */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {before, describe, it} from 'node:test';

import {componentize} from '@bytecodealliance/componentize-js';
import {
  RUNTIME_KIND,
  UNIFIED_SERVICE_TYPE,
} from '../../src/constants/index.js';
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
import {RuntimeServiceHandler} from '../../src/node/runtime-service-handler.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  HEALTH_CHECK_MODE,
  HEALTH_STATUS,
} from '../../src/runtime/runtime-driver.js';
import {RuntimeDriverRegistry} from
  '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {
  resolveSlotPoolConfig,
} from '../../src/runtime/wasi-component-cell-slot-pool-admission.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_ROUTE_OPERATION,
} from '../../src/service/call-cell-routing-contract.js';
import {
  REQUEST_CELL_ROUTE_MESSAGE_TYPE,
} from '../../src/service/request-cell-routing-contract.js';
import {
  MemoryInvocationJournal,
  MutableSystemTableCache,
  createActualRow,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';
import {
  STARTUP_WITNESS_CELL_BUDGETS,
  STARTUP_WITNESS_COMPONENT_BYTES,
} from './wasi-component-startup-witness-fixture.js';

const CANONICAL_WIT_DIRECTORY = new URL('../../wit', import.meta.url);
const DISABLED_ENGINE_FEATURES = [
  'random',
  'stdio',
  'clocks',
  'http',
  'fetch-event',
];
const REQUEST_WORLD = 'request-cell';
const CALL_WORLD = 'call-cell';
const EXPORT_RUN = 'run';
const NODE_ID = 'w2-warm-efficiency-node';
const TENANT_ID = 'tenant-w2';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});
const DEFAULT_MEMORY_BYTES = 64 * 1024 * 1024;
const SMALL_MEMORY_BYTES = 64 * 1024;
const ALTERNATE_MEMORY_BYTES = 32 * 1024 * 1024;
const EXPECTED_IDLE_TTL_MS = 300_000;
const EXPECTED_MIN_WARM_SLOTS = 1;
const MAX_COMPILED_VARIANTS = 8;
const FRESHNESS_EXPIRED_OFFSET_MS = 5_500;
const CLOCK_SKEW_FUTURE_OFFSET_MS = 2_000;
const RUNAWAY_CPU_BUDGET_MS = 50;
const RUNAWAY_KILL_TOLERANCE_MS = 15;
const RUNAWAY_LOWER_BOUND_MS = 35;
const HOST_CALL_HOLD_MS = 220;
const LONG_HOST_CALL_HOLD_MS = 260;
const OVER_RETENTION_BYTES = 300 * 1024 * 1024;
const SMALL_EMIT_PRESSURE_LIMIT_BYTES = 256 * 1024;
const DEFAULT_DEADLINE_OFFSET_MS = 25_000;
const WAIT_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 5;

const REQUEST_GUEST_SOURCE = `
import {callBinding} from 'lagrange:cell/context';

let callCount = 0;
const memoryScratch = new Int32Array(4);

export function run(requestJson) {
  const req = JSON.parse(requestJson);
  if (req.op === 'state') {
    const prevTag = memoryScratch[0];
    const prevCount = callCount;
    memoryScratch[0] = req.tag;
    callCount += 1;
    let bridgeReply = null;
    if (req.holdHostCall) {
      bridgeReply = callBinding('sync-barrier', JSON.stringify({tag: req.tag}));
    }
    return JSON.stringify({
      afterCount: callCount,
      afterTag: memoryScratch[0],
      bridgeReply,
      prevCount,
      prevTag,
    });
  }
  if (req.op === 'spin') {
    let acc = 0;
    while (true) {
      acc = (acc + 1) | 0;
    }
  }
  if (req.op === 'host-call') {
    const reply = callBinding('host-wait', JSON.stringify({id: req.id || 'wait'}));
    if (req.spinAfter) {
      let acc = 0;
      while (true) {
        acc = (acc + 1) | 0;
      }
    }
    return JSON.stringify({ok: true, reply});
  }
  if (req.op === 'throw') {
    throw new Error('deliberate-guest-error');
  }
  return JSON.stringify({
    body: JSON.stringify({echo: req}),
    headers: [['content-type', 'application/json']],
    status: 200,
  });
}
`;

let requestGuestComponentBytes = null;
let callGuestComponentBytes = null;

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
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, description, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(POLL_INTERVAL_MS);
  }
  assert.fail(`Timed out waiting for: ${description}`);
}

function sha256Hex(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function buildRequestCell(serviceId, overrides = {}) {
  return Object.freeze({
    budgets: {
      ...STARTUP_WITNESS_CELL_BUDGETS,
      ...(overrides.budgets || {}),
    },
    bytes: overrides.bytes || new Uint8Array(requestGuestComponentBytes),
    capabilities: [],
    exportName: EXPORT_RUN,
    maxQueueDepth: overrides.maxQueueDepth,
    maxSlotsPerService: overrides.maxSlotsPerService,
    minWarmSlots: overrides.minWarmSlots,
    serviceId,
    slotIdleTtlMs: overrides.slotIdleTtlMs,
    world: REQUEST_WORLD,
  });
}

function createDeploymentRowsForComponent({
  bytes,
  cellKind,
  digestChar,
  name,
  packageChar,
}) {
  const isCall = cellKind === CALL_WORLD;
  const manifest = {
    artifact: {
      digest: `sha256:${digestChar.repeat(64)}`,
      media_type: 'application/wasm',
      ref: `registry.example.test/acme/${name}:1.0.0`,
      type: 'oci',
    },
    capabilities: [],
    exports: [{interface: isCall ? 'call_v1' : 'request_v1', name: EXPORT_RUN}],
    name,
    runtime: {kind: RUNTIME_KIND.WASM_COMPONENT},
    schema_version: 3,
    version: '1.0.0',
  };
  const artifact = {
    artifactDigest: manifest.artifact.digest,
    bytes: new Uint8Array(bytes),
    manifest,
    manifestDigest: sha256Hex(canonicalJson(manifest)),
    packageId: `service-package-${packageChar.repeat(64)}`,
    payloadDigest: sha256Hex(bytes),
  };
  const declaration = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      budgets: {
        ...STARTUP_WITNESS_CELL_BUDGETS,
        memory_bytes: DEFAULT_MEMORY_BYTES,
        wall_time_ms: 30_000,
      },
      name: `${name}-op`,
      schema_version: 2,
      source: isCall ?
        {kind: 'call', name: `${name}-op`, statement: 'SELECT id FROM items'} :
        {kind: 'request', method: 'POST', path: '/w2'},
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
    SECURITY_CONTEXT,
    1,
  );
  const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
  const definition = buildActivatedRequestBindingServiceDefinition(
    compiled,
    projectBinding(bindingRow),
  );
  return {artifact, bindingRow, definition};
}

function spySlotWorkerPings(cellRuntime) {
  let pingCount = 0;
  const realSpawn = cellRuntime.spawnCellWorker.bind(cellRuntime);
  cellRuntime.spawnCellWorker = (...args) => {
    const state = realSpawn(...args);
    const realPostMessage = state.worker.postMessage.bind(state.worker);
    state.worker.postMessage = (message, ...rest) => {
      if (message?.type === 'ping') pingCount += 1;
      return realPostMessage(message, ...rest);
    };
    return state;
  };
  return {
    getPingCount: () => pingCount,
  };
}

function spySlotCpuUsage(slot) {
  let calls = 0;
  const realCpuUsage = slot.worker.cpuUsage.bind(slot.worker);
  slot.worker.cpuUsage = (...args) => {
    calls += 1;
    return realCpuUsage(...args);
  };
  return {
    getCalls: () => calls,
  };
}

before(async () => {
  const {component: requestComponent} = await componentize(
    REQUEST_GUEST_SOURCE,
    {
      disableFeatures: DISABLED_ENGINE_FEATURES,
      witPath: CANONICAL_WIT_DIRECTORY.pathname,
      worldName: REQUEST_WORLD,
    },
  );
  requestGuestComponentBytes = requestComponent;

  const callGuestSource = await readFile(
    new URL(
      '../wasm-service/fixtures/call-cell-world/guest.js',
      import.meta.url,
    ),
    'utf8',
  );
  const {component: callComponent} = await componentize(callGuestSource, {
    disableFeatures: DISABLED_ENGINE_FEATURES,
    witPath: CANONICAL_WIT_DIRECTORY.pathname,
    worldName: CALL_WORLD,
  });
  callGuestComponentBytes = callComponent;
});

describe('W2: WasiComponentCellRuntime warm efficiency', () => {
  it('compiles once per (derivation, memoryBytes), shares WebAssembly.Module ' +
    'without derivedFiles cloning, and isolates linear memory across workers',
  async () => {
    const runtime = new WasiComponentCellRuntime({
      maxSlotsPerService: 3,
      minWarmSlots: 2,
    });
    const observedWorkerData = [];
    const realWorkerDataForCell = runtime.workerDataForCell.bind(runtime);
    runtime.workerDataForCell = (...args) => {
      const data = realWorkerDataForCell(...args);
      observedWorkerData.push(data);
      return data;
    };
    let wasmCompileCalls = 0;
    const realCompile = globalThis.WebAssembly.compile;
    globalThis.WebAssembly.compile = (...args) => {
      wasmCompileCalls += 1;
      return realCompile.apply(globalThis.WebAssembly, args);
    };
    try {
      await Promise.all([
        runtime.start(buildRequestCell('shared-compile-a', {
          maxSlotsPerService: 3,
          minWarmSlots: 2,
        })),
        runtime.start(buildRequestCell('shared-compile-b', {
          maxSlotsPerService: 1,
          minWarmSlots: 1,
        })),
      ]);
      const poolA = runtime.cells.get('shared-compile-a');
      const poolB = runtime.cells.get('shared-compile-b');
      assert.equal(poolA.slots.length, 2);
      assert.equal(poolB.slots.length, 1);
      assert.equal(observedWorkerData.length, 3);
      for (const data of observedWorkerData) {
        assert.equal('derivedFiles' in data, false,
          'raw derivedFiles bytes are never cloned into workerData');
        assert.match(data.glueModuleUrl, /^data:text\/javascript;base64,/u);
        const modules = Object.values(data.compiledModules);
        assert.ok(modules.length >= 1);
        for (const mod of modules) {
          assert.ok(mod instanceof globalThis.WebAssembly.Module);
        }
      }
      const coreModuleCount = Object.keys(
        poolA.compiledComponent.compiledModules,
      ).length;
      assert.equal(wasmCompileCalls, coreModuleCount,
        'WebAssembly.compile runs once per core module across all 3 workers');
      assert.equal(runtime.getDerivationTelemetry().runs, 1);
      assert.equal(runtime.getDerivationTelemetry().compiles, 1);
      assert.equal(poolA.compiledComponent, poolB.compiledComponent,
        'sibling pools share the same compiled component bundle');

      // Prove linear memory isolation across two concurrent workers sharing
      // the same compiled WebAssembly.Module.
      const entered1 = deferred();
      const entered2 = deferred();
      const release1 = deferred();
      const release2 = deferred();
      const invokeWithBarrier = (tag, entered, release) => runtime.invoke(
        'shared-compile-a',
        [JSON.stringify({holdHostCall: true, op: 'state', tag})],
        () => [],
        () => {},
        () => {},
        {
          bindingCallDelegate: async () => {
            entered.resolve();
            await release.promise;
            return JSON.stringify({released: tag});
          },
        },
      );

      const p1 = invokeWithBarrier(1001, entered1, release1);
      await entered1.promise;
      const p2 = invokeWithBarrier(2002, entered2, release2);
      await entered2.promise;
      release1.resolve();
      release2.resolve();
      const [raw1, raw2] = await Promise.all([p1, p2]);
      const res1 = JSON.parse(raw1);
      const res2 = JSON.parse(raw2);
      assert.equal(res1.prevTag, 0);
      assert.equal(res1.prevCount, 0);
      assert.equal(res1.afterTag, 1001);
      assert.equal(res1.afterCount, 1);
      assert.equal(res2.prevTag, 0);
      assert.equal(res2.prevCount, 0);
      assert.equal(res2.afterTag, 2002);
      assert.equal(res2.afterCount, 1);

      // Scale-up beyond initial minWarmSlots still reuses the single compiled module.
      const thirdGate = deferred();
      const holds = [deferred(), deferred(), deferred()];
      const scaleInvokes = holds.map((entered, index) => runtime.invoke(
        'shared-compile-a',
        [JSON.stringify({holdHostCall: true, op: 'state', tag: 3000 + index})],
        () => [],
        () => {},
        () => {},
        {
          bindingCallDelegate: async () => {
            entered.resolve();
            await thirdGate.promise;
            return JSON.stringify({scaled: index});
          },
        },
      ));
      try {
        await Promise.all(holds.map((gate) => gate.promise));
        assert.ok(poolA.slots.length >= 3,
          `expected scale-up to >= 3 slots, got ${poolA.slots.length}`);
      } finally {
        thirdGate.resolve();
        await Promise.allSettled(scaleInvokes);
      }
      await Promise.all(scaleInvokes);
      assert.equal(wasmCompileCalls, coreModuleCount,
        'scale-up slot reuses precompiled module without recompiling');
      assert.equal(runtime.getDerivationTelemetry().compiles, 1);
    } finally {
      globalThis.WebAssembly.compile = realCompile;
      await runtime.shutdown();
    }
  });

  it('rejects bad memory_bytes before worker spawn without poisoning cache, ' +
    'evicts rejected compiles, bounds LRU, and releases cache on retention/shutdown',
  async () => {
    const runtime = new WasiComponentCellRuntime();
    const realCompile = globalThis.WebAssembly.compile;
    try {
      await assert.rejects(
        () => runtime.start(buildRequestCell('bad-mem-svc', {
          budgets: {memory_bytes: SMALL_MEMORY_BYTES},
          bytes: STARTUP_WITNESS_COMPONENT_BYTES,
        })),
        /memory_bytes budget exhausted/u,
      );
      assert.equal(runtime.nextGeneration, 1,
        'no Cell worker spawned when memory_bytes fails');
      assert.equal(runtime.instanceCount, 0);
      assert.equal(runtime.getDerivationTelemetry().compiledRetained, 0,
        'bad memory_bytes is never cached');

      await runtime.start(buildRequestCell('good-mem-svc', {
        budgets: {memory_bytes: DEFAULT_MEMORY_BYTES},
        bytes: STARTUP_WITNESS_COMPONENT_BYTES,
      }));
      assert.equal(runtime.instanceCount, 1);
      assert.equal(runtime.getDerivationTelemetry().runs, 1);
      assert.equal(runtime.getDerivationTelemetry().compiles, 1);
      assert.equal(runtime.getDerivationTelemetry().compiledRetained, 1);

      const derivation = await runtime.prepareComponent(
        buildRequestCell('good-mem-svc', {
          budgets: {memory_bytes: DEFAULT_MEMORY_BYTES},
          bytes: STARTUP_WITNESS_COMPONENT_BYTES,
        }),
      );
      // Transient WebAssembly.compile failure must reject and self-evict.
      let failedOnce = false;
      globalThis.WebAssembly.compile = async (...args) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error('transient compile oom');
        }
        return realCompile.apply(globalThis.WebAssembly, args);
      };
      await assert.rejects(
        () => runtime.derivations.compileForMemoryBudget(
          derivation,
          ALTERNATE_MEMORY_BYTES,
          REQUEST_WORLD,
        ),
        /transient compile oom/u,
      );
      const entry = runtime.derivations.entries.get(derivation.key);
      assert.equal(entry.compiledByMemoryBytes.has(ALTERNATE_MEMORY_BYTES), false,
        'rejected compile promise is evicted from cache');
      const retried = await runtime.derivations.compileForMemoryBudget(
        derivation,
        ALTERNATE_MEMORY_BYTES,
        REQUEST_WORLD,
      );
      assert.ok(Object.keys(retried.compiledModules).length >= 1);
      assert.equal(entry.compiledByMemoryBytes.has(ALTERNATE_MEMORY_BYTES), true);

      // Bounded LRU cap (MAX_COMPILED_BUDGET_VARIANTS_PER_ENTRY = 8).
      for (let i = 1; i <= 10; i += 1) {
        await runtime.derivations.compileForMemoryBudget(
          derivation,
          (i + 2) * 1024 * 1024,
          REQUEST_WORLD,
        );
      }
      assert.equal(entry.compiledByMemoryBytes.size, MAX_COMPILED_VARIANTS,
        'per-entry compiled cache stays strictly bounded under R13');

      const poolRef = runtime.cells.get('good-mem-svc');
      await runtime.stop('good-mem-svc');
      assert.equal(poolRef.compiledComponent, null,
        'pool stop releases compiledComponent reference');

      // Derivation retention eviction releases compiled WebAssembly.Module refs.
      runtime.releaseComponent('bad-mem-svc');
      runtime.releaseComponent('good-mem-svc');
      entry.filesBytes = OVER_RETENTION_BYTES;
      runtime.derivations.enforceRetention();
      assert.equal(entry.compiledByMemoryBytes.size, 0,
        'enforceRetention clears compiledByMemoryBytes upon eviction');
      assert.equal(runtime.derivations.entries.size, 0);
      assert.equal(runtime.getDerivationTelemetry().compiledRetained, 0);

      // Shutdown releases retained compiled caches as well.
      await runtime.start(buildRequestCell('shutdown-mem-svc', {
        budgets: {memory_bytes: DEFAULT_MEMORY_BYTES},
        bytes: STARTUP_WITNESS_COMPONENT_BYTES,
      }));
      const retainedEntry = [...runtime.derivations.entries.values()][0];
      assert.equal(retainedEntry.compiledByMemoryBytes.size, 1);
      await runtime.shutdown();
      assert.equal(retainedEntry.compiledByMemoryBytes.size, 0,
        'shutdown clears compiledByMemoryBytes');
      assert.equal(runtime.derivations.entries.size, 0);
      assert.equal(runtime.getDerivationTelemetry().compiledRetained, 0);
    } finally {
      globalThis.WebAssembly.compile = realCompile;
      await runtime.shutdown();
    }
  });

  it('pauses CPU monitor during Atomics.wait host calls, skips polling on ' +
    'fast warm calls, kills runaway loops accurately, and refreshes CPU on PONG',
  async () => {
    const runtime = new WasiComponentCellRuntime({
      maxSlotsPerService: 1,
      minWarmSlots: 1,
    });
    try {
      // 1. Fast warm call (<250 ms) with 5s budget performs 0 cpuUsage polls.
      await runtime.start(buildRequestCell('cpu-warm-fast', {
        budgets: {cpu_time_ms: 5_000, wall_time_ms: 10_000},
      }));
      const warmSlot = runtime.cells.get('cpu-warm-fast').slots[0];
      const warmSpy = spySlotCpuUsage(warmSlot);
      const fastReply = await runtime.invoke(
        'cpu-warm-fast',
        [JSON.stringify({op: 'state', tag: 7})],
        () => [],
        () => {},
      );
      assert.equal(JSON.parse(fastReply).afterTag, 7);
      assert.equal(warmSpy.getCalls(), 0,
        'fast warm invocation (<250 ms) performs zero worker.cpuUsage() polls');

      // 2. Worker PONG carries totalCpuUsage and refreshes lastKnownCpuUsage.
      warmSlot.lastKnownCpuUsage = null;
      assert.equal(await runtime.health('cpu-warm-fast'), true);
      assert.equal(typeof warmSlot.lastKnownCpuUsage?.user, 'number');
      assert.equal(typeof warmSlot.lastKnownCpuUsage?.system, 'number');

      // 3. Host call Atomics.wait pauses CPU polling (0 polls while blocked).
      await runtime.start(buildRequestCell('cpu-host-pause', {
        budgets: {cpu_time_ms: 80, wall_time_ms: 10_000},
      }));
      const pauseSlot = runtime.cells.get('cpu-host-pause').slots[0];
      const pauseSpy = spySlotCpuUsage(pauseSlot);
      let callsAtWaitStart = 0;
      let callsAtWaitEnd = 0;
      const pauseReply = await runtime.invoke(
        'cpu-host-pause',
        [JSON.stringify({id: 'pause-1', op: 'host-call', spinAfter: false})],
        () => [],
        () => {},
        () => {},
        {
          bindingCallDelegate: async () => {
            callsAtWaitStart = pauseSpy.getCalls();
            await sleep(LONG_HOST_CALL_HOLD_MS);
            callsAtWaitEnd = pauseSpy.getCalls();
            return JSON.stringify({waited: true});
          },
        },
      );
      assert.equal(JSON.parse(pauseReply).ok, true);
      assert.equal(callsAtWaitEnd - callsAtWaitStart, 0,
        'zero worker.cpuUsage() polls occur while blocked in Atomics.wait');

      // 4. Post-host-call runaway loop is killed within budget + <= 15 ms.
      await runtime.start(buildRequestCell('cpu-post-call-spin', {
        budgets: {cpu_time_ms: RUNAWAY_CPU_BUDGET_MS, wall_time_ms: 10_000},
      }));
      const postSpinSlot = runtime.cells.get('cpu-post-call-spin').slots[0];
      const postSpinSpy = spySlotCpuUsage(postSpinSlot);
      let monitorDetectedAtMs = null;
      const realMonitor = runtime.monitorCpuBudget.bind(runtime);
      runtime.monitorCpuBudget = (...args) => {
        const monitor = realMonitor(...args);
        monitor.promise.catch(() => {
          monitorDetectedAtMs = performance.now();
        });
        return monitor;
      };
      let waitCallsStart = 0;
      let waitCallsEnd = 0;
      let resumedAtMs = 0;
      await assert.rejects(
        () => runtime.invoke(
          'cpu-post-call-spin',
          [JSON.stringify({id: 'spin-after', op: 'host-call', spinAfter: true})],
          () => [],
          () => {},
          () => {},
          {
            bindingCallDelegate: async () => {
              waitCallsStart = postSpinSpy.getCalls();
              await sleep(HOST_CALL_HOLD_MS);
              waitCallsEnd = postSpinSpy.getCalls();
              resumedAtMs = performance.now();
              return JSON.stringify({go: true});
            },
          },
        ),
        /cpu_time_ms budget exhausted/u,
      );
      assert.equal(waitCallsEnd - waitCallsStart, 0,
        'zero cpuUsage polls during host-call pause before runaway loop');
      assert.ok(monitorDetectedAtMs !== null);
      const postResumeDetectMs = monitorDetectedAtMs - resumedAtMs;
      assert.ok(
        postResumeDetectMs <= RUNAWAY_CPU_BUDGET_MS + RUNAWAY_KILL_TOLERANCE_MS,
        `post-host-call runaway kill latency ${postResumeDetectMs.toFixed(1)} ms ` +
          `must be <= ${RUNAWAY_CPU_BUDGET_MS + RUNAWAY_KILL_TOLERANCE_MS} ms`,
      );

      // 5. Direct 50 ms runaway loop is killed accurately in <= 4 polls.
      await runtime.start(buildRequestCell('cpu-direct-spin', {
        budgets: {cpu_time_ms: RUNAWAY_CPU_BUDGET_MS, wall_time_ms: 10_000},
      }));
      const directSpinSlot = runtime.cells.get('cpu-direct-spin').slots[0];
      const directSpinSpy = spySlotCpuUsage(directSpinSlot);
      monitorDetectedAtMs = null;
      const directStartedAtMs = performance.now();
      await assert.rejects(
        () => runtime.invoke(
          'cpu-direct-spin',
          [JSON.stringify({op: 'spin'})],
          () => [],
          () => {},
        ),
        /cpu_time_ms budget exhausted/u,
      );
      assert.ok(monitorDetectedAtMs !== null);
      const directDetectMs = monitorDetectedAtMs - directStartedAtMs;
      assert.ok(
        directDetectMs >= RUNAWAY_LOWER_BOUND_MS &&
          directDetectMs <= RUNAWAY_CPU_BUDGET_MS + RUNAWAY_KILL_TOLERANCE_MS,
        `direct 50 ms runaway detection ${directDetectMs.toFixed(1)} ms outside ` +
          `[${RUNAWAY_LOWER_BOUND_MS}, ${RUNAWAY_CPU_BUDGET_MS + RUNAWAY_KILL_TOLERANCE_MS}] ms`,
      );
      assert.ok(
        directSpinSpy.getCalls() >= 1 && directSpinSpy.getCalls() <= 4,
        `adaptive monitor should kill in 1-4 polls, got ${directSpinSpy.getCalls()}`,
      );
    } finally {
      await runtime.shutdown();
    }
  });

  it('enforces HEALTH_CHECK_MODE.ADMISSION freshness window, fail-closed ' +
    'exit/drain/stop guards, expiry PING, and ACTIVE_PROBE default',
  async () => {
    const reqRows = createDeploymentRowsForComponent({
      bytes: requestGuestComponentBytes,
      cellKind: REQUEST_WORLD,
      digestChar: 'a',
      name: 'w2-health-req',
      packageChar: 'b',
    });
    const callRows = createDeploymentRowsForComponent({
      bytes: callGuestComponentBytes,
      cellKind: CALL_WORLD,
      digestChar: 'c',
      name: 'w2-health-call',
      packageChar: 'd',
    });
    const journal = new MemoryInvocationJournal();
    const cellRuntime = new WasiComponentCellRuntime({
      maxSlotsPerService: 2,
      minWarmSlots: 1,
    });
    const pingSpy = spySlotWorkerPings(cellRuntime);
    const artifactsById = new Map([
      [reqRows.artifact.packageId, reqRows.artifact],
      [callRows.artifact.packageId, callRows.artifact],
    ]);
    const driver = new WasmComponentDriver({
      artifactLoader: async (target) => artifactsById.get(target.packageId),
      componentRuntime: cellRuntime,
    });
    const registry = new RuntimeDriverRegistry();
    registry.register(driver);
    registry.freeze();
    const lifecycle = new ServiceRuntimeLifecycle(registry);
    lifecycle.setQueryExecutorFactory(() => ({
      executeInternal: (sql, params) => journal.execute(sql, params),
      executeRequest: async () => ({rows: [], success: true}),
      getRuntimeAccessPolicy: async () => ({policy: {tables: []}, status: 'resolved'}),
    }));
    const systemTableCache = new MutableSystemTableCache(reqRows);
    const handler = new RuntimeServiceHandler({
      cdcIntegrationService: {},
      nodeId: NODE_ID,
      serviceRuntimeLifecycle: lifecycle,
      systemTableCache,
    });

    const startReplica = async (rows, suffix) => {
      const entityId = rows.definition.service_id;
      const replicaId = `${entityId}-${suffix}`;
      const handle = {
        ...rows.definition,
        entityId,
        nodeId: NODE_ID,
        replicaId,
        serviceId: replicaId,
        serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        tenantId: TENANT_ID,
      };
      await lifecycle.prepare(handle, {nodeId: NODE_ID});
      await lifecycle.start(handle);
      systemTableCache.set(
        'services',
        replicaId,
        createActualRow(rows.definition, replicaId, NODE_ID),
      );
      handler.localReplicas.set(replicaId, {
        entityId,
        replicaHandle: handle,
        replicaId,
        status: ReplicaStatus.ACTIVE,
      });
      return handle;
    };

    try {
      const reqHandle = await startReplica(reqRows, 'r1');
      assert.equal(pingSpy.getPingCount(), 0,
        '#startRequestCell post-start health uses ADMISSION and skips PING');

      const admHealth = await lifecycle.health(
        reqHandle,
        {mode: HEALTH_CHECK_MODE.ADMISSION},
      );
      assert.equal(admHealth.status, HEALTH_STATUS.HEALTHY);
      assert.equal(pingSpy.getPingCount(), 0);

      // Request Cell handler uses ADMISSION mode (0 PINGs).
      const reqRoute = handler.requestBindingRouteResolver.resolve({
        expectedNodeId: NODE_ID,
        expectedReplicaId: reqHandle.replicaId,
        method: 'POST',
        path: '/w2',
        securityContext: SECURITY_CONTEXT,
      });
      const reqResponse = await handler.handleRequestCellInvocation({
        metadata: {roles: ['application']},
        payload: {
          invocation: {
            deadlineMs: Date.now() + DEFAULT_DEADLINE_OFFSET_MS,
            id: 'w2-req-adm-1',
            intentDigest: sha256Hex('w2-req-adm-1'),
            kind: 'request',
          },
          request: {
            body: JSON.stringify({op: 'echo'}),
            headers: {'content-type': 'application/json'},
            method: 'POST',
            path: '/w2',
            query: {},
          },
          route: reqRoute,
        },
        principal: SECURITY_CONTEXT.principal,
        tenantId: TENANT_ID,
        type: REQUEST_CELL_ROUTE_MESSAGE_TYPE,
      });
      assert.equal(reqResponse.processed, true);
      assert.equal(pingSpy.getPingCount(), 0,
        'Request Cell handler admission health skips PING within freshness window');

      // Call Cell handler uses ADMISSION mode (0 PINGs).
      const callCache = new MutableSystemTableCache(callRows);
      const callHandler = new RuntimeServiceHandler({
        cdcIntegrationService: {},
        nodeId: NODE_ID,
        serviceRuntimeLifecycle: lifecycle,
        systemTableCache: callCache,
      });
      const callHandle = {
        ...callRows.definition,
        entityId: callRows.definition.service_id,
        nodeId: NODE_ID,
        replicaId: `${callRows.definition.service_id}-r1`,
        serviceId: `${callRows.definition.service_id}-r1`,
        serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        tenantId: TENANT_ID,
      };
      await lifecycle.prepare(callHandle, {nodeId: NODE_ID});
      await lifecycle.start(callHandle);
      callCache.set(
        'services',
        callHandle.replicaId,
        createActualRow(callRows.definition, callHandle.replicaId, NODE_ID),
      );
      callHandler.localReplicas.set(callHandle.replicaId, {
        entityId: callHandle.entityId,
        replicaHandle: callHandle,
        replicaId: callHandle.replicaId,
        status: ReplicaStatus.ACTIVE,
      });
      const callRoute = callHandler.callBindingRouteResolver.resolve({
        expectedNodeId: NODE_ID,
        expectedReplicaId: callHandle.replicaId,
        invocationId: 'w2-call-adm-1',
        name: 'w2-health-call-op',
        securityContext: SECURITY_CONTEXT,
      });
      const callResponse = await callHandler.handleCallCellInvocation({
        metadata: {roles: ['application']},
        operation: CALL_CELL_ROUTE_OPERATION,
        payload: {
          batch: [],
          call: {
            arguments: JSON.stringify({topN: 2}),
            name: 'w2-health-call-op',
          },
          invocation: {
            callCell: {emitBudget: 2, nestedCallBudget: 1},
            deadlineMs: Date.now() + DEFAULT_DEADLINE_OFFSET_MS,
            exportName: EXPORT_RUN,
            id: 'w2-call-adm-1',
            intentDigest: sha256Hex('w2-call-adm-1'),
          },
          route: callRoute,
          type: CALL_CELL_ROUTE_MESSAGE_TYPE,
        },
        principal: SECURITY_CONTEXT.principal,
        tenantId: TENANT_ID,
      });
      assert.equal(callResponse.processed, true);
      assert.equal(pingSpy.getPingCount(), 0,
        'Call Cell handler admission health skips PING within freshness window');

      // Default health() and explicit ACTIVE_PROBE always PING.
      assert.equal((await lifecycle.health(reqHandle)).status, HEALTH_STATUS.HEALTHY);
      assert.equal(pingSpy.getPingCount(), 1, 'default health() actively PINGs');
      assert.equal(
        (await lifecycle.health(reqHandle, {mode: HEALTH_CHECK_MODE.ACTIVE_PROBE})).status,
        HEALTH_STATUS.HEALTHY,
      );
      assert.equal(pingSpy.getPingCount(), 2, 'ACTIVE_PROBE actively PINGs');

      // Freshness expiry forces active PING and refreshes lastHealthyAtMs.
      const reqSlot = cellRuntime.cells.get(reqHandle.replicaId).slots[0];
      reqSlot.lastHealthyAtMs = Date.now() - FRESHNESS_EXPIRED_OFFSET_MS;
      assert.equal(
        await cellRuntime.health(reqHandle.replicaId, {mode: HEALTH_CHECK_MODE.ADMISSION}),
        true,
      );
      assert.equal(pingSpy.getPingCount(), 3, 'expired freshness window triggers PING');
      assert.equal(
        await cellRuntime.health(reqHandle.replicaId, {mode: HEALTH_CHECK_MODE.ADMISSION}),
        true,
      );
      assert.equal(pingSpy.getPingCount(), 3, 'refreshed timestamp skips subsequent PING');

      // Backward clock skew fails safe to PING.
      reqSlot.lastHealthyAtMs = Date.now() + CLOCK_SKEW_FUTURE_OFFSET_MS;
      assert.equal(
        await cellRuntime.health(reqHandle.replicaId, {mode: HEALTH_CHECK_MODE.ADMISSION}),
        true,
      );
      assert.equal(pingSpy.getPingCount(), 4, 'future lastHealthyAtMs fails safe to PING');

      // Error INVOKE_RESULT does NOT stamp lastHealthyAtMs; non-error DOES.
      const agedMs = Date.now() - (FRESHNESS_EXPIRED_OFFSET_MS * 2);
      reqSlot.lastHealthyAtMs = agedMs;
      await assert.rejects(
        () => cellRuntime.send(
          reqSlot,
          'invoke',
          {
            args: [JSON.stringify({op: 'echo'})],
            deadlineMs: Date.now() + 5_000,
            exportName: 'nonexistent-export',
            tableReads: [],
            tables: [],
          },
          5_000,
        ),
        /is unavailable/u,
      );
      assert.equal(reqSlot.lastHealthyAtMs, agedMs,
        'error INVOKE_RESULT never refreshes lastHealthyAtMs');
      await cellRuntime.invoke(
        reqHandle.replicaId,
        [JSON.stringify({op: 'echo'})],
        () => [],
        () => {},
      );
      assert.ok(reqSlot.lastHealthyAtMs > agedMs,
        'non-error INVOKE_RESULT refreshes lastHealthyAtMs');

      // Unsupported health check mode fails closed with RangeError.
      await assert.rejects(
        () => cellRuntime.health(reqHandle.replicaId, {mode: 'unknown_mode'}),
        RangeError,
      );

      // Fail closed immediately on drain, stop, and unexpected worker exit
      // even when lastHealthyAtMs is fresh.
      reqSlot.lastHealthyAtMs = Date.now();
      cellRuntime.beginDrain(reqHandle.replicaId);
      assert.equal(
        await cellRuntime.health(reqHandle.replicaId, {mode: HEALTH_CHECK_MODE.ADMISSION}),
        false,
        'ADMISSION fails closed immediately on draining pool',
      );
      await cellRuntime.stop(reqHandle.replicaId);
      assert.equal(
        await cellRuntime.health(reqHandle.replicaId, {mode: HEALTH_CHECK_MODE.ADMISSION}),
        false,
        'ADMISSION fails closed immediately on stopped pool',
      );

      const callPool = cellRuntime.cells.get(callHandle.replicaId);
      const callSlot = callPool.slots[0];
      callSlot.lastHealthyAtMs = Date.now();
      await callSlot.worker.terminate();
      await waitFor(
        () => !callPool.slots.includes(callSlot),
        'crashed call worker removed from pool.slots',
      );
      assert.equal(
        await cellRuntime.health(callHandle.replicaId, {mode: HEALTH_CHECK_MODE.ADMISSION}),
        false,
        'ADMISSION fails closed immediately after worker crash/exit',
      );
    } finally {
      await driver.shutdown();
    }
  });

  it('defaults slot idle TTL to 300_000 ms while preserving minWarmSlots=1 ' +
    'and immediate eviction under memory pressure',
  async () => {
    const defaultConfig = resolveSlotPoolConfig({}, {});
    assert.equal(defaultConfig.slotIdleTtlMs, EXPECTED_IDLE_TTL_MS);
    assert.equal(defaultConfig.minWarmSlots, EXPECTED_MIN_WARM_SLOTS);

    const runtime = new WasiComponentCellRuntime({
      maxAggregateEmitBufferBytes: SMALL_EMIT_PRESSURE_LIMIT_BYTES,
    });
    try {
      await runtime.start(buildRequestCell('ttl-pressure-svc'));
      const pool = runtime.cells.get('ttl-pressure-svc');
      assert.equal(pool.slotIdleTtlMs, EXPECTED_IDLE_TTL_MS);
      assert.equal(pool.minWarmSlots, EXPECTED_MIN_WARM_SLOTS);
      assert.equal(pool.slots.length, EXPECTED_MIN_WARM_SLOTS);

      // Scale up to 2 warm slots under normal memory conditions.
      const entered1 = deferred();
      const entered2 = deferred();
      const releaseBoth = deferred();
      const runHeld = (entered) => runtime.invoke(
        'ttl-pressure-svc',
        [JSON.stringify({op: 'echo'})],
        async () => {
          entered.resolve();
          await releaseBoth.promise;
          return [];
        },
        () => {},
      );
      const p1 = runHeld(entered1);
      await entered1.promise;
      const p2 = runHeld(entered2);
      await entered2.promise;
      assert.equal(pool.slots.length, 2);
      releaseBoth.resolve();
      await Promise.all([p1, p2]);
      assert.equal(pool.slots.length, 2,
        'extra warm slot stays warm under 300_000 ms TTL without memory pressure');

      // Under memory pressure, releasing an extra slot evicts it immediately.
      const pressureBuffer = runtime.pressureTracker.acquireEmitBuffer(
        SMALL_EMIT_PRESSURE_LIMIT_BYTES,
        () => new Error('pressure'),
      );
      assert.equal(runtime.pressureTracker.isMemoryPressured(), true);
      try {
        await runtime.invoke(
          'ttl-pressure-svc',
          [JSON.stringify({op: 'echo'})],
          () => [],
          () => {},
        );
        assert.equal(pool.slots.length, EXPECTED_MIN_WARM_SLOTS,
          'extra warm slot is evicted immediately under memory pressure');
        assert.equal(await runtime.health('ttl-pressure-svc'), true);
      } finally {
        runtime.pressureTracker.releaseEmitBuffer(pressureBuffer);
      }
    } finally {
      await runtime.shutdown();
    }
  });
});

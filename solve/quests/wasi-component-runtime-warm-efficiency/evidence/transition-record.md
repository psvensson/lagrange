# Transition Record: `wasi-component-runtime-warm-efficiency` (W2)

- **Quest**: `solve/quests/wasi-component-runtime-warm-efficiency/quest.json` (`class: fix`, epic `scenario-b-nested-query-scaleout`)
- **Base / Sealed Head**: `fc4642888459a988766f34e69a93b4c897648fc6`
- **Worktree / Branch**: `/mnt/data/peter/projects/.worktrees/w2-runtime-warm-efficiency-20261211` (`work/w2-runtime-warm-efficiency-20261211`)
- **Governing Contracts / Rules**: R01-R08, R11-R16, R18-R19, R28-R29 (`docs/steering/rules.md`), `architecture/contracts/authority-and-recovery.md`, `docs/steering/workflow-guidelines/solver-quests.md#contract-first-transition-record-checklist`

---

## 1. Bounded Claim and Scope

This Quest eliminates three measured warm-execution overheads in `WasiComponentCellRuntime` while preserving strict per-worker linear memory isolation, service-generation cancellation fencing, CPU budget enforcement, fail-closed liveness/drain guarantees, and R13 resource bounds:

1. **Shared Compiled `WebAssembly.Module` + `DEFAULT_SLOT_IDLE_TTL_MS = 300_000`**:
   - Compile each derived WASI component once per `(derivation, memoryBytes)` in `WasiComponentDerivationOwner` (`compileForMemoryBudget`), caching a bounded single-flight `Promise<{compiledModules, glueModuleUrl}>` per derivation entry with immediate rejection eviction and automatic release on retention eviction / shutdown.
   - Pass `{compiledModules, glueModuleUrl}` into `workerData` (eliminating 12.5 MiB raw `derivedFiles` structured cloning and redundant per-worker `capComponentCoreMemory` + `WebAssembly.compile`).
   - Raise `DEFAULT_SLOT_IDLE_TTL_MS` from `30_000` to `300_000` ms while preserving `DEFAULT_MIN_WARM_SLOTS = 1` and immediate idle-slot eviction under `runtime.pressureTracker.isMemoryPressured()`.
2. **Host-Call Paused Adaptive CPU Monitor + PONG CPU Refresh**:
   - Extract `src/runtime/wasi-component-cell-cpu-monitor.js` (also restoring headroom in `wasi-component-cell-runtime.js`, previously at 798/800 lines).
   - Pause `worker.cpuUsage()` polling while a slot is blocked in `Atomics.wait` on a host call and resume on host-call completion under the per-slot `hostCallSeq` fence.
   - Replace fixed 2 ms polling with adaptive remaining-budget scheduling clamped to `[2, 250]` ms while keeping exact post-invocation `result.cpuDeltaUs` enforcement.
   - Include `totalCpuUsage: process.threadCpuUsage()` in worker `PONG` replies.
3. **Admission Health Freshness Mode (`HEALTH_CHECK_MODE.ADMISSION`)**:
   - Export `HEALTH_CHECK_MODE = Object.freeze({ACTIVE_PROBE: 'active_probe', ADMISSION: 'admission'})` from canonical owner `src/runtime/runtime-driver.js`.
   - Stamp `slot.lastHealthyAtMs = Date.now()` on `READY` and non-error `INVOKE_RESULT`/`PONG` (cleared on failure/termination).
   - Thread optional `options` (`{mode}`) through `ServiceRuntimeLifecycle.health` -> `WasmComponentDriver.health` -> `WasiComponentCellRuntime.health` -> `checkPoolHealth`.
   - Default mode stays `HEALTH_CHECK_MODE.ACTIVE_PROBE` (all admin, reconcile, and `W4g` idempotent-start checks continue active PING).
   - Under `HEALTH_CHECK_MODE.ADMISSION` (Call Cell handler, Request Cell handler, and `#startRequestCell` post-`start()` verification), run all synchronous pool/drain/stop/expired-busy/ready-slot guards and skip idle-slot `PING` iff an idle ready slot was proven healthy within `5_000` ms.

What this claim is NOT: this Quest does not claim full Scenario B distributed benchmark readiness, does not alter routing/placement/rebalancer policy, and does not raise `maxSlotsPerService`, `maxParentHoldExpansionSlots`, `maxQueueDepth`, or any ratchet baseline.

---

## 2. Contract-First Transition Record (8-Item Checklist)

### Item 1: Producer and Consumer Symbols

| Role | Module and Symbols | Role in Transition |
| --- | --- | --- |
| **Derivation and compile cache owner** | `src/runtime/wasi-component-derivation.js`: `WasiComponentDerivationOwner`, `acquire`, `compileForMemoryBudget`, `release`, `forget`, `enforceRetention`, `shutdown`, `telemetry`; imports `capComponentCoreMemory` from `src/runtime/wasi-component-core-memory-budget.js` | Single canonical owner of component derivation, memory-budget capping, `WebAssembly.compile`, glue data URL construction, and bounded cache lifecycle. |
| **CPU budget monitor owner** | `src/runtime/wasi-component-cell-cpu-monitor.js`: `CPU_MONITOR_IDLE`, `assertCellCpuBudget`, `clearActiveCpuMonitor`, `enforceCellCpuResult`, `monitorCellCpuBudget`, `resetActiveCpuMonitor` | Single canonical owner of per-invocation worker CPU budget enforcement, inert idle monitor variant, and adaptive host-call-pausable sampling. |
| **Cell runtime lifecycle owner** | `src/runtime/wasi-component-cell-runtime.js`: `WasiComponentCellRuntime._start`, `workerDataForCell`, `spawnPoolSlotWorker`, `spawnCellWorker`, `handleCellReadyMessage`, `onOperationMessage`, `onWorkerFailure`, `health`, `invokeComponent`, `assertCpuBudget`, `monitorCpuBudget`, `terminateCellState` | Orchestrates generation-fenced derive -> compile -> pool start, worker spawning with `{compiledModules, glueModuleUrl}`, `lastHealthyAtMs` stamping, and `activeCpuMonitor` binding. |
| **Cell worker consumer** | `src/runtime/wasi-component-cell-worker.js`: `instantiateComponent`, `parentPort.on('message')` (`PING` -> `PONG` with `totalCpuUsage`) | Single canonical instantiation path from `workerData.glueModuleUrl` + `workerData.compiledModules[path]`; removes `capComponentCoreMemory` import; preserves exact `const moduleUrl = workerData.glueModuleUrl; const generated = await import(moduleUrl);` contract checked by `test/integration/lagrange-server-npm-package.integration.test.js:70`. |
| **Slot pool and health owner** | `src/runtime/wasi-component-cell-slot-pool.js`: `createCellSlotPool`, `startCellSlotPool`, `handlePoolHostCallRequest`, `checkPoolHealth`, `checkRawSlotHealth`, `terminatePoolEntry`; `src/runtime/wasi-component-cell-slot-pool-admission.js`: `DEFAULT_SLOT_IDLE_TTL_MS = 300_000`, `resolveSlotPoolConfig` | Holds `pool.compiledComponent` (cleared on `terminatePoolEntry`), pauses/resumes `state.activeCpuMonitor` around host calls, evaluates `HEALTH_CHECK_MODE.ADMISSION` 5 s freshness window after synchronous guards, and enforces 300 s idle TTL with immediate pressure eviction. |
| **Driver health contract owner** | `src/runtime/runtime-driver.js`: `HEALTH_CHECK_MODE`, `RuntimeDriver.health(_replicaContext, _options)` | Canonical vocabulary owner for `HEALTH_STATUS` and `HEALTH_CHECK_MODE`. |
| **Lifecycle and driver plumbing** | `src/runtime/service-runtime-lifecycle-operation-methods.js`: `health(replicaContext, options)`; `src/runtime/wasm-component-driver.js`: `#startRequestCell`, `#probeRunningHealth(serviceId, options)`, `health(replicaContext, options)` | Threads optional `{mode}` without changing 1-arg default calls; `#startRequestCell` passes `{mode: HEALTH_CHECK_MODE.ADMISSION}`. |
| **Node handler consumers** | `src/node/runtime-service-call-cell-handler.js`: `admitCallCellInvocation`; `src/node/runtime-service-request-cell-handler.js`: `handleRequestCellInvocation` | Pass `{mode: HEALTH_CHECK_MODE.ADMISSION}` to `handler.serviceRuntimeLifecycle.health(...)`. |

### Item 2: Owner-Defined Shape

1. **Derivation `DERIVED` outcome** (owned by `wasi-component-derivation.js`):
   `Object.freeze({files, key, outcome: DERIVATION_OUTCOME.DERIVED})`.
2. **Compiled component bundle** (owned by `wasi-component-derivation.js`):
   `Object.freeze({compiledModules: Object.freeze({[coreWasmName]: WebAssembly.Module}), glueModuleUrl: string})`.
3. **Worker bootstrap `workerData`** (owned by `wasi-component-cell-runtime.js`):
   `{capabilities, compiledModules, contextBytes, exportName, glueModuleUrl, memoryBytes, requestCellWorker: true, world}` -- no raw `derivedFiles`.
4. **CPU monitor handle** (owned by `wasi-component-cell-cpu-monitor.js`):
   `{cancel(): void, pause(): void, resume(): void, promise: Promise<never>}`.
5. **Health check mode enum** (owned by `runtime-driver.js`):
   `HEALTH_CHECK_MODE = Object.freeze({ACTIVE_PROBE: 'active_probe', ADMISSION: 'admission'})`.
6. **Worker `PONG` message** (owned by `wasi-component-cell-worker.js`):
   `{id, totalCpuUsage: process.threadCpuUsage(), type: WORKER_MESSAGE.PONG}`.

### Item 3: Identity and Generation

- **Derivation + Compile identity**: `entry.key = sha256(bytes, DERIVATION_TOOLCHAIN, world, DERIVATION_INSTANTIATION)`. Within each `entry`, `entry.compiledByMemoryBytes` is keyed by positive safe integer `memoryBytes`, bounded at `MAX_COMPILED_BUDGET_VARIANTS_PER_ENTRY = 8` (LRU eviction).
- **Start generation fence**: `WasiComponentCellRuntime._start` verifies `assertCurrentServiceGeneration(cell.serviceId, effectiveGen)` BOTH after `await this.prepareComponent(cell)` AND after `await this.derivations.compileForMemoryBudget(...)`, before `startCellSlotPool` spawns any worker. Stopping or superseding a service during compilation aborts start with `COMPONENT_UNAVAILABLE` without spawning workers or poisoning sibling callers (preserving `wasi-component-derivation.test.js` Witnesses 1-4).
- **Host-call pause/resume fence**: `handlePoolHostCallRequest` binds each host call to monotonic `hostCallToken = ++state.hostCallSeq`. Pause runs on token acquisition; resume runs in `.finally()` ONLY when `state.hostCallSeq === hostCallToken`. `releasePoolSlot` and `handlePoolSlotFault` advance `slot.hostCallSeq`, and `invokeComponent`'s `finally` cancels `cpuMonitor` and resets `state.activeCpuMonitor` to `CPU_MONITOR_IDLE` via `clearActiveCpuMonitor` only when `state.activeCpuMonitor === cpuMonitor`.
- **Health freshness identity**: `slot.lastHealthyAtMs` is strictly per-slot instance state, initialized to `SLOT_HEALTH_UNPROVEN_AT_MS` (`Number.NaN`), stamped with `Date.now()` on `READY` and non-error `INVOKE_RESULT`/`PONG`, and cleared to `SLOT_HEALTH_UNPROVEN_AT_MS` on `onWorkerFailure` and `terminateCellState`.

### Item 4: Ordering

1. **Cold/warm start**: `prepareComponent` (single-flight transpile) -> `assertCurrentServiceGeneration` -> `compileForMemoryBudget` (synchronous `capComponentCoreMemory` + single-flight `WebAssembly.compile`) -> `assertCurrentServiceGeneration` -> `startCellSlotPool` -> spawn workers with `{compiledModules, glueModuleUrl}` -> `READY` stamps `lastHealthyAtMs` -> `#startRequestCell` checks `health(serviceId, {mode: ADMISSION})`.
2. **Invocation CPU monitoring**: `invokeComponent` reads `initialCpu` -> creates `cpuMonitor` -> attaches `state.activeCpuMonitor = cpuMonitor` -> sends `INVOKE`. On host call request, `handlePoolHostCallRequest` pauses `activeCpuMonitor` before awaiting delegate and resumes on `.finally()` if token matches. On invocation settlement, `finally` cancels `cpuMonitor`, clears `state.activeCpuMonitor`, and retires host-call responder; post-invocation `result.cpuDeltaUs` check enforces exact CPU budget.
3. **Admission health check**: `checkPoolHealth` runs `!entry` -> `isPoolStoppedOrDraining` -> `evictExpiredBusyPoolSlots` -> `isPoolStoppedOrDraining` -> `resolveReadyPoolSlots` -> `isPoolStoppedOrDraining` -> `readySlots.length === 0` (`_stop` + `false`) -> `readySlots.some(isCellBusyWithinDeadline)` (`true`) -> idle ready slots check. Only then, if `mode === HEALTH_CHECK_MODE.ADMISSION` and an idle ready slot satisfies `0 <= (nowMs - slot.lastHealthyAtMs) <= 5_000`, returns `true` without PING; otherwise runs `probeIdlePoolSlotHealth` PING.

### Item 5: Absent Versus Unavailable

- Missing/invalid derivation or evicted entry in `compileForMemoryBudget`: explicit `WasiComponentCellError` (`START_FAILED` / `UNAVAILABLE`), never falls back to raw worker compilation.
- Bad `memory_bytes` in `compileForMemoryBudget`: synchronous `capComponentCoreMemory` failure rejects immediately with `request_cell_budget_exhausted` (`/memory_bytes budget exhausted/u`) before worker spawn and never inserts or retains a poisoned promise in `compiledByMemoryBytes`.
- Missing `WebAssembly.Module` in `workerData.compiledModules[path]`: explicit `ComponentPolicyError` (`START_FAILED` via `startWorker` catch), zero fallback to `derivedFiles`.
- Unknown `options.mode` in `checkPoolHealth`: explicit `RangeError`, zero silent default guess; omitted `options` or `mode === undefined` resolves to `HEALTH_CHECK_MODE.ACTIVE_PROBE`.
- Absent or expired `slot.lastHealthyAtMs` (or backward clock skew `nowMs < lastHealthyAtMs`): fails safe to active `probeIdlePoolSlotHealth` PING.
- Missing `result.cpuDeltaUs`: falls through to exact `assertCellCpuBudget(state, initialCpu, cpuBudget)`.

### Item 6: Durable Commit

Not applicable: all three changes operate strictly in transient per-node runtime memory (compiled Wasm module cache, per-invocation CPU monitor timer, and in-memory slot freshness timestamp). No durable metadata, Raft log, SQLite schema, or invocation journal state is modified or bypassed.

### Item 7: Retained Obligations

- **In-flight compilation**: single-flight promise shared by concurrent starters on the same `(derivation, memoryBytes)`; failed compilation rejects all current waiters and self-evicts from `compiledByMemoryBytes`.
- **In-flight invocations during host calls**: `pause()` suspends CPU polling while preserving accumulated `activeWallMs` and `lastMeasuredCpuMs`; `resume()` schedules the remaining budget immediately on return; `cancel()` on settlement/abort/drain clears all timers unconditionally.
- **In-flight invocations during graceful drain/stop**: `isPoolStoppedOrDraining` remains checked synchronously at every step of `checkPoolHealth` regardless of `HEALTH_CHECK_MODE`, and `W4g` idempotent-start checks remain `ACTIVE_PROBE`.

### Item 8: Canonical Wake and Cleanup

- **Compiled module release (R13)**: bounded per-entry LRU (`MAX_COMPILED_BUDGET_VARIANTS_PER_ENTRY = 8`); cleared in `forget(entry)`, `enforceRetention()` upon entry eviction, and `shutdown()`; `terminatePoolEntry` sets `entry.compiledComponent = null`.
- **Idle warm slots (R13)**: extra slots above `minWarmSlots` (`1`) are terminated immediately on release when `runtime.pressureTracker.isMemoryPressured()` is true, or after `slotIdleTtlMs` (`DEFAULT_SLOT_IDLE_TTL_MS = 300_000`) via unref'd timer cleared on reuse, fault, drain, or termination.
- **CPU monitor cleanup**: unref'd `setTimeout` cleared on `pause()`, `cancel()`, `invokeComponent` `finally`, and `terminateCellState`; in-flight `worker.cpuUsage()` rejections after `cancel()` are ignored cleanly without unhandled rejections.

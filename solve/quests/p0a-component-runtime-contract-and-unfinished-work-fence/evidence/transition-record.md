# Transition Record: `p0a-component-runtime-contract-and-unfinished-work-fence`

- **Quest**: `solve/quests/p0a-component-runtime-contract-and-unfinished-work-fence/quest.json` (`class: fix`)
- **Base / Sealed Head**: `fc4642888459a988766f34e69a93b4c897648fc6` (`fc4642888`)
- **Worktree / Branch**: `/mnt/data/peter/projects/.worktrees/integrate-scenariob-p0-p1-20261211` (`work/integrate-scenariob-p0-p1-20261211`)
- **Governing Rules**: R01-R04, R06-R08, R11, R13, R15-R19 (`docs/steering/rules.md`), `docs/steering/workflow-guidelines/solver-quests.md#contract-first-transition-record-checklist`, `docs/development/code-style.md`

---

## 1. Problem Statement And Causal Scope

Three deterministic `change-proof` failures appeared on `fc4642888`:

1. **Failures 1 & 3 (componentRuntime contract drift)**:
   - `WasmComponentDriver` (`src/runtime/wasm-component-driver.js:204-205`) accepts `options.componentRuntime` without validating the 10-method collaborator contract it consumes across `wasm-component-driver.js` and `wasm-component-driver-shutdown-methods.js`.
   - When `isDriverServiceDraining` (`src/runtime/wasm-component-driver-shutdown-methods.js:57-60`) called `driver._componentRuntime.isDraining(serviceId)`, the repository's two hand-rolled test doubles (`TableQueryingComponentRuntime` in `test/integration/minimal-deployment-runtime-access-policy-live-validation.integration.test.js:268-315` and `createPlacementComponentRuntime` in `test/rebalancer/formation-runtime-service-create-lane-budget-starvation.test.js:237-256`) failed deep inside `start()` because they omitted `isDraining` (and also omitted `beginDrain`, `shutdown`, `witness`, and `invoke` in the placement double).
   - Following `d28cdcb9c` precedent and `code-style.md` (`owner_port_feature_detection` / zero-fallback policy), we do NOT add duck-typing or optional fallbacks in `isDriverServiceDraining`. Instead, we validate the complete 10-method `componentRuntime` contract fail-fast once at `WasmComponentDriver` construction and bring the repository's only two hand-rolled doubles into full conformance.

2. **Failure 2 (`UNFINISHED_CHILD_WORK` fencing and cause-chain preservation)**:
   - `PRESERVABLE_HOST_FAULT_CODES` (`src/runtime/wasi-component-cell-slot-pool.js:26-42`) erroneously included `HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK` (line 40).
   - When a guest returned with an unawaited child call, `handlePoolSlotFault` (`wasi-component-cell-slot-pool.js:470-493`) treated the fault as preservable (`keepReplica = true`), spawned a replacement slot in the same generation, and marked `preserveReplicaState = true` instead of fencing/stopping the instance via `runtime.stop(serviceId, {force: true})`. This violated section 5.1 (instances with dangling child work must be fenced and stopped) and broke `test/service/h3-fetch-ingress-and-scoped-client.test.js:924-958` (`runtime.witness(SERVICE_ID) === null` and fresh generation `'request-cell-generation-2'` after restart).
   - Once `UNFINISHED_CHILD_WORK` is no longer marked `preserveReplicaState: true`, the full production call stack wraps the fault as `LifecycleOrchestrationError` -> `DriverLifecycleError` -> `WasiComponentCellError({code: 'unfinished_child_work'})`. `resolveFailureCode` in `src/node/runtime-service-request-cell-handler.js:94-107` checked only depth-0 `error?.code`, which downgraded wrapped production faults to `request_cell_component_failed` instead of preserving `unfinished_child_work` (HTTP 502).

---

## 2. Contract-First Transition Record (8-Point Checklist)

### Item 1: Producer and Consumer Symbols

| Role | Module and Exact Symbols | Current / Cap Lines | Interaction Role |
| --- | --- | ---: | --- |
| **Collaborator contract enforcer** | `src/runtime/wasm-component-driver-shutdown-methods.js`: `REQUIRED_COMPONENT_RUNTIME_METHODS`, `assertComponentRuntimeContract`, `isDriverServiceDraining`, `createWasmComponentDriverShutdownMethods`, `stopDriverRequestCell` | 121 / 800 | Single owner validating the 10-method `componentRuntime` collaborator contract and invoking `isDraining`, `stop`, and `shutdown` without duck-typing. |
| **Driver boundary** | `src/runtime/wasm-component-driver.js`: `WasmComponentDriver` constructor (`:173-213`), `beginDrain` (`:229-234`), `#prepareRequestCell` (`:337-388`), `#startRequestCell` (`:484-509`), `#probeRunningHealth` (`:638-649`), `invoke` (`:695-753`), `#invokeCallCell` (`:755-782`), `requestCellWitness` (`:785-788`) | 795 / 800 (strictly <= 796) | Calls `assertComponentRuntimeContract(...)` once at construction; consumes all 10 required methods (`beginDrain`, `health`, `invoke`, `isDraining`, `prepareComponent`, `releaseComponent`, `shutdown`, `start`, `stop`, `witness`). Adds zero prototype methods. |
| **Canonical production runtime** | `src/runtime/wasi-component-cell-runtime.js`: `WasiComponentCellRuntime` (`prepareComponent`, `releaseComponent`, `start`, `health`, `witness`, `invoke`, `beginDrain`, `isDraining`, `stop`, `shutdown`) | 798 / 800 | Canonical producer implementing all 10 contract methods; unchanged. |
| **Slot-pool fault fencing owner** | `src/runtime/wasi-component-cell-slot-pool.js`: `PRESERVABLE_HOST_FAULT_CODES` (`:26-42`), `isPreservableSlotFault` (`:44-46`), `hasSurvivingPoolActivity` (`:448-457`), `handleRawSlotFault` (`:459-468`), `handlePoolSlotFault` (`:470-493`), `buildPoolWitness` (`:641-660`) | 749 / 800 | Removes `HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK` from `PRESERVABLE_HOST_FAULT_CODES` so single-slot pools and raw slots fence via `runtime.stop(serviceId, {force: true})` and do not mark `preserveReplicaState: true`. |
| **Worker / bridge fault producers** | `src/runtime/wasi-component-cell-worker.js`: `assertNoGuestLifecycleViolation` (`:505-523`); `src/service/request-cell-call-bridge.js`: `completeInvocation` (`:402-429`), `assertPostCallState` (`:466-473`); `src/runtime/cell-host-call-protocol.js`: `HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK` (`:47`) | unchanged | Emit `unfinished_child_work` error code when guest returns with pending child calls. |
| **Lifecycle / driver wrappers** | `src/runtime/wasm-component-driver.js`: `invoke` catch (`:729-749`, wraps in `DriverLifecycleError(..., {cause})`); `src/runtime/service-runtime-lifecycle-operation-methods.js`: `wrapInvokeOrchestrationError` (`:141-154`, wraps in `LifecycleOrchestrationError(..., {cause: error})`) | unchanged | Preserve `.cause` chain and project `FAILED` replica state because `preserveReplicaState !== true`. |
| **Request-Cell handler consumer** | `src/node/runtime-service-request-cell-handler.js`: `hasCauseChainErrorCode`, `isTransientTargetUnavailable` (`:89-92`), `resolveFailureCode` (`:94-107`), `buildInvocationFailure` (`:109-142`), `handleRequestCellInvocation` (`:592-665`) | 670 / 800 | Walks bounded cycle-safe `.cause` chain (max depth 8) for `REQUEST_CELL_ROUTE_ERROR_CODE.UNFINISHED_CHILD_WORK` (and `TARGET_UNAVAILABLE_CODE`), preserving HTTP 502 `unfinished_child_work` via `REQUEST_CELL_ROUTE_HTTP_STATUS` (`src/service/request-cell-routing-contract.js:58`). |
| **Hand-rolled test doubles (complete repo census)** | `test/integration/minimal-deployment-runtime-access-policy-live-validation.integration.test.js`: `TableQueryingComponentRuntime`; `test/rebalancer/formation-runtime-service-create-lane-budget-starvation.test.js`: `createPlacementComponentRuntime` | 591 / 693 (cap 1500) | Only two hand-rolled `componentRuntime` doubles across `src/` and `test/`; upgraded to full 10-method contract with per-service draining tracking. |

### Item 2: Owner-Defined Shape

1. **`componentRuntime` collaborator contract (owned by `wasm-component-driver-shutdown-methods.js`):**
   - Non-null object (`typeof componentRuntime === 'object' && componentRuntime !== null`) exposing functions for every entry in `REQUIRED_COMPONENT_RUNTIME_METHODS`:
     `['beginDrain', 'health', 'invoke', 'isDraining', 'prepareComponent', 'releaseComponent', 'shutdown', 'start', 'stop', 'witness']`.
   - Validation throws `TypeError` immediately at construction if `componentRuntime` is not a non-null object or if any required method is not a function, listing every missing method name in deterministic sorted order. Returns `componentRuntime` on success.
   - `WasmComponentDriver` constructor constructs `new WasiComponentCellRuntime()` ONLY when `options.componentRuntime === undefined`; any explicitly supplied value (including `null` or non-object) is passed directly to `assertComponentRuntimeContract(...)` (zero silent fallback).
   - No new prototype methods on `WasmComponentDriver` (preserves `test/runtime/wasm-driver-contract-conformance.test.js:320-354`).

2. **`UNFINISHED_CHILD_WORK` failure shape (owned by `cell-host-call-protocol.js` and `request-cell-routing-contract.js`):**
   - Canonical code: `REQUEST_CELL_ROUTE_ERROR_CODE.UNFINISHED_CHILD_WORK` (`'unfinished_child_work'`), HTTP status 502 (`REQUEST_CELL_ROUTE_HTTP_STATUS`), classification `REQUEST_CELL_ROUTE_CLASSIFICATION.TERMINAL`, `invoked: true`, `preserveReplicaState` absent (not `true`).
   - `hasCauseChainErrorCode(error, expectedCode)` inspects `cursor.code === expectedCode` along `cursor = cursor.cause` for at most `MAX_FAILURE_CAUSE_DEPTH = 8` hops with a `Set` cycle guard so cyclic `.cause` graphs terminate cleanly and never hang.

### Item 3: Identity and Generation

- **Pool and worker generation**: `WasiComponentCellRuntime` assigns each pool `generation = 'request-cell-generation-' + this.nextGeneration` (`wasi-component-cell-slot-pool.js:675`) and increments `this.nextGeneration` on every worker spawn (`wasi-component-cell-runtime.js:316`).
- On `UNFINISHED_CHILD_WORK` in a single-slot pool (such as H3's default `minWarmSlots: 1` pool), `handlePoolSlotFault` calls `runtime.stop(serviceId, {force: true})`, which calls `runtime.advanceServiceGeneration(serviceId)`, marks `pool.stopped = true`, removes the entry from `runtime.cells`, and terminates the worker. `runtime.witness(serviceId)` immediately returns `null`.
- A subsequent `runtime.start(...)` allocates a fresh pool with incremented `serviceGenerations` and a new generation string (`'request-cell-generation-2'`), proving no stale instance survived fencing.
- In `WasmComponentDriver`, `#serviceGenerations`, `_running`, `_draining`, `_requestCells`, and `_replicaContexts` remain keyed by `serviceId`; construction-time contract validation does not alter any generation counter.

### Item 4: Ordering

1. **Construction boundary**: `assertComponentRuntimeContract` executes synchronously inside `WasmComponentDriver` constructor before any lifecycle method (`prepare`, `start`, `health`, `invoke`, `beginDrain`, `stop`, `shutdown`) can run.
2. **Unfinished child work fault sequence**:
   - Guest handler returns with pending child call -> generated service entry / worker emits `unfinished_child_work` -> `WasiComponentCellRuntime.invoke` catch enters `handlePoolSlotFault` -> `isPreservableSlotFault(error)` returns `false` -> `removePoolSlot(pool, slot)` -> `await runtime.terminateCellState(slot)` -> `notifyEntryDrainProgress(pool)` -> `await runtime.stop(serviceId, {force: true})` (deleting pool from `runtime.cells` and advancing `serviceGenerations`) -> rethrows `WasiComponentCellError('unfinished_child_work')` without `preserveReplicaState: true`.
   - `WasmComponentDriver.invoke` catch runs `completeRequestCallSafely(..., abortOnly=true)` -> sees `cause.preserveReplicaState !== true` -> forces `stop(serviceId, {force: true})` and deletes `serviceId` from `_running` -> throws `DriverLifecycleError(..., {cause})`.
   - `ServiceRuntimeLifecycle.invoke` catch sees `error.preserveReplicaState !== true` -> projects `FAILED` -> wraps in `LifecycleOrchestrationError(..., {cause})`.
   - `handleRequestCellInvocation` catch calls `translateRequestCellDrainFailure` (untranslated) -> `buildInvocationFailure` -> `resolveFailureCode` walks `.cause` chain -> returns `REQUEST_CELL_ROUTE_ERROR_CODE.UNFINISHED_CHILD_WORK` -> `RequestCellHttpAdapter` returns HTTP 502 with `{code: 'unfinished_child_work'}`.

### Item 5: Absent Versus Unavailable

- Absent `options.componentRuntime` (`=== undefined`) constructs the canonical production runtime `new WasiComponentCellRuntime()`.
- Explicitly supplied `null`, primitive, or partial `componentRuntime` throws `TypeError` immediately at construction naming the contract violation or missing methods; zero silent fallback to a default runtime and zero duck-typing fallback at call sites (`isDriverServiceDraining` calls `driver._componentRuntime.isDraining(serviceId)` unconditionally).
- After `UNFINISHED_CHILD_WORK` fencing, `runtime.witness(serviceId)` returns `null` (fenced/stopped); `resolveFailureCode` never guesses `unfinished_child_work` unless a node in the bounded `.cause` chain carries exact code `'unfinished_child_work'`.

### Item 6: Durable Commit

- No durable store schema or commit point changes.
- In the full production stack (`ServiceRuntimeLifecycle.invoke` + `RequestCellInvocationOwner`), because `UNFINISHED_CHILD_WORK` does not set `preExecution: true` or `preserveReplicaState: true`, the invocation's durable fence row settles terminally `FAILED` (`safeToRetry: false`) and the replica state projects `FAILED` via the existing `RuntimeReplicaStateProjectionOwner` path.

### Item 7: Retained Obligations

- **Dangling child work**: Aborted by `request-cell-call-bridge.js:completeInvocation` (aborting all `state.activeControllers`) and terminated at the worker boundary by `runtime.terminateCellState(slot)` and `runtime.stop(serviceId, {force: true})`.
- **Multi-slot pools**: If other sibling slots are concurrently busy/starting/waiting or `minWarmSlots > 1`, `handlePoolSlotFault` still removes and terminates the faulting slot (`removePoolSlot` + `terminateCellState(slot)`) so the guest instance with unfinished child work is unconditionally fenced and never reused, while unaffected sibling slots finish cleanly.
- **Test double draining state**: Both `TableQueryingComponentRuntime` and `createPlacementComponentRuntime` track per-service `draining` state (`beginDrain` sets draining for running services; `health` and `witness` observe draining; `stop` and `shutdown` clear `running` and `draining`).

### Item 8: Canonical Wake and Cleanup

- `handlePoolSlotFault` terminates the faulting worker (`terminateCellState(slot)`), notifies drain waiters (`notifyEntryDrainProgress(pool)`), and for unfenced single-slot pools executes `runtime.stop(serviceId, {force: true})` which rejects any queued waiters, clears idle timers, releases derivations, and deletes the pool entry from `runtime.cells`.
- `WasmComponentDriver.shutdown` invokes `this._componentRuntime.shutdown()`, which is now guaranteed present by construction-time contract validation.
- Out-of-scope sibling finding recorded per R17: `mapCallHandlerNonRoutingErrorCode` (`src/service/call-nested-invocation-custody.js:86`) inspects only depth 0 and depth 1 (`error?.code ? error : error?.cause`) rather than walking a bounded cause chain; recorded in quest log for its owner without widening this bounded fix.

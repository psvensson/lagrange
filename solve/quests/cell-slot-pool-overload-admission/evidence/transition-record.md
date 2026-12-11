# Transition Record: `cell-slot-pool-overload-admission` (P0-A)

- **Quest**: `solve/quests/cell-slot-pool-overload-admission/quest.json` (`class: fix`, epic `scenario-b-nested-query-scaleout`)
- **Base / Sealed Head**: `19a9f218d21289edd0a51914a680f2c419dd2eb5` (`19a9f218d`)
- **Worktree / Branch**: `/mnt/data/peter/projects/.worktrees/p0a-slot-pool-admission-20261211` (`work/p0a-slot-pool-admission-20261211`)
- **Status**: Phase 2 active (independent design review `subagent:8f2aebcf-c3ca-4033-bfaf-56ed02682cfd` issued **APPROVE-WITH-CONDITIONS**; mandatory conditions **B1-B5** incorporated below)
- **Prior Investigation**: [`r5-slot-pool-investigation.md`](r5-slot-pool-investigation.md)
- **Governing Contracts / Rules**: R01-R04, R06-R08, R10-R16, R18-R19 (`docs/steering/rules.md`), `architecture/contracts/authority-and-recovery.md`, `docs/steering/workflow-guidelines/solver-quests.md#contract-first-transition-record-checklist`, `docs/development/verification-templates/{design-note-template,admission-gating,concurrency-serialization,owner-interaction}.md`

---

## 1. Claim, Scope, And Current Evidence

### 1.1 Bounded Repair Claim (Distinct from Service Milestone & Release Acceptance)

**Invariant (R12, R01, R07, R08, R11, R13):** Slot-pool capacity pressure in `WasiComponentCellRuntime` never corrupts a decision, invents terminal execution, leaks workers/waiters, or turns waiting into an arbitrary 502. Before guest entry (`beforeComponentInvoke` / `readInvocationContexts` / worker `INVOKE`), an invocation the WASI Cell slot pool cannot immediately admit onto a ready slot receives either:

1. **Bounded, deadline- and cancellation-aware queueing** (bounded by `maxQueueDepth`, invocation `wallBudget.deadlineMs`, and `AbortSignal`), or
2. **A typed pre-execution refusal** through the single canonical pre-execution vocabulary owned by `src/runtime/wasi-component-cell-drain.js`: `invoked: false`, `preserveReplicaState: true`, truthful refusal cause (queue depth / overload, deadline exhausted, cancelled, memory pressure, parent-hold reserve exhausted, generation stale, draining, stopped, or not ready), zero terminal `COMPONENT_FAILED`, zero `FAILED`-terminal `wasm_operations` settlement (`CANCELLED` with `safeToRetry: true` for Request Cells), and intact replica state.

Specifically, across the two Cell worlds:
- **Request-Cell pool (`CELL_WORLD.REQUEST`, non-reentrant):** Call routing resolves only `source_kind === 'call'` (`src/service/call-binding-route-resolver.js:215, 260`), so no descendant can re-enter a request-cell pool. When all base + parent-hold reserve slots are parent-held, arrivals queue within `maxQueueDepth` / deadline / `AbortSignal` instead of refusing synchronously. When queue depth is exhausted, refusal is typed `REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED` (`classification: retryable`, `invoked: false`, HTTP 429, journal `CANCELLED` + `safeToRetry: true`), enabling `RequestCellHttpAdapter` / `CellDispatchAttemptOwner` to exclude the saturated replica and fail over to an idle replica.
- **Call-Cell pool (`CELL_WORLD.CALL`, potentially reentrant):** Same-pool self-calls and cross-pool cycles can re-enter a call-cell pool. The pool preserves its zero-reserve cycle breaker (R4), protects parent-hold reserve slots for descendant progress so unrelated arrivals cannot starve descendants, prioritizes descendant waiters over unrelated waiters during slot handoff, queues unrelated arrivals bounded by `maxQueueDepth` / deadline / `AbortSignal`, fires the cycle breaker truthfully (naming memory pressure vs generation staleness vs reserve exhaustion) both at arrival and when a running slot becomes parent-held, and types every pre-execution refusal as `CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE` with `staleKind: CALL_CELL_STALE_KIND.REPLICA`, `classification: retryable`, `invoked: false` (mapping to `HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE` at the parent bridge, never `TARGET_FAILED`), or `DEADLINE_EXHAUSTED` with `invoked: false` on queue deadline expiry.
- **Generation fidelity & pre-execution cancellation (B1, B2):** Idempotent `WasiComponentCellRuntime.start()` on an already-live non-draining, non-stopped pool with no queued `STOP` keeps `existing`'s generation unchanged across `await this.health(cell.serviceId)` and advances `serviceGenerations` only when actually starting/restarting (closing both `W4g` and the concurrent-traffic `GENERATION_STALE` window during async health probe). `handlePoolSlotFault` evaluates `keepReplica` and calls `spawnScaleUpSlot` synchronously *before* `await runtime.terminateCellState(slot)` so `startingSlots.size >= 1` holds with zero empty-pool gap (B2). Cancelling a Request Cell invocation queued in `pool.waiters` via `lifecycle.cancelInvocation` or caller `AbortSignal` removes the waiter synchronously before slot handoff, records `entry.preExecutionAbortSettled = true` on the in-flight entry so both `raceWithInvocationSignal` and `onWaiterAbort` settle `CANCELLED` with `invoked: false` and `safeToRetry: true` matching the durable journal, and never executes guest code (`C1`, `C1b`), while cancellation *after* execution starts remains strictly `invoked: true`, `AMBIGUOUS`, `safeToRetry: false` (`C2` control and H4).

**What this claim is NOT:** This bounded repair does not claim Scenario B distributed benchmark readiness, does not alter placement, rebalancer, activation-lease, or hash-routing policy, does not touch stale partition-fence re-planning (owned by P0-B `call-cell-partition-fence-replan`), and does not substitute for full release qualification.

### 1.2 Observed Evidence vs Source Analysis vs Remaining Hypotheses

- **Observed on GCP r5 (`19a9f218d`, [`r5-slot-pool-investigation.md`](r5-slot-pool-investigation.md)):** All 9 `"Binding slot pool parent-hold reserve exhausted"` HTTP 502 terminal failures (`r002` 1x, `r003` 8x) came from the root Request Cell pool (`r2`/`r3`) at production defaults (`4 base + 4 reserve = 8 slots`, `maxQueueDepth: 64`). Every held slot was waiting on a call-cell invocation that later committed. Eleven identical peer arrivals that landed while a reserve slot was still starting (`startingSlots.size > 0`) were queued 2.8-20.6 s and committed; arrivals landing once `startingSlots.size === 0` were terminally refused with 502 `request_cell_component_failed`, `invoked: true`, blocking failover to idle `r1`.
- **Observed on `19a9f218d` in Phase-1 deterministic witnesses (real workers through production seams):**
  - `test/runtime/wasi-component-cell-slot-pool-overload-admission.test.js`: **10 RED** (`W1`, `W1b`, `W2` 1+1, `W2` 4+4 defaults, `W2` queue+deadline, `W3`, `W4g`, `C1`, `D1b`, `R1`) and **2 GREEN controls** (`C2` post-entry cancel stays `invoked: true / AMBIGUOUS / safeToRetry: false`; `D1a` drain behind starting reserve slot).
  - `test/runtime/wasi-component-call-cell-slot-pool-admission.test.js`: **6 RED** (`W5a`, `W5b`, `W6a reserveTaken`, `W6a reserveStarting`, `W4a`, `W4b`) and **1 GREEN control** (`W6b` zero-reserve cycle breaker).
  - Existing controls (`test/service/scenario-b-native-nested-call-custody.test.js`, `test/runtime/wasi-component-cell-slot-pool.test.js`, `test/runtime/runtime-graceful-drain-edge-contracts.test.js`): **18/18 GREEN** (including R4 zero-reserve self-nesting cycle breaker and F1-F6 drain contracts).
- **Established by source inspection (all line numbers verified on `19a9f218d`):**
  1. `acquirePoolSlotSync` (`src/runtime/wasi-component-cell-slot-pool.js:464-471`) refuses unconditionally whenever `entry.slots.length > 0 && countParentHeldSlots(entry) === entry.slots.length && entry.startingSlots.size === 0`, ignoring cell world (`request-cell` vs `call-cell`), `maxQueueDepth`, arrival lineage, and the actual reason `spawnScaleUpSlot` returned without spawning.
  2. `createQueueBudgetExhaustedError` (`slot-pool.js:187-196`) sets `preserveReplicaState: true` without `preExecution: true` or a typed reason. Consequently `translateDrainFailureError` (`wasi-component-cell-drain.js:392-430`) ignores it, `settleFailedInvocation` (`request-cell-invocation-owner.js:632-651`) settles `wasm_operations` to `FAILED` (`safeToRetry: false`), `wrapInvokeOrchestrationError` (`service-runtime-lifecycle-operation-methods.js:141-160`) drops `.code`, `handleRequestCellInvocation` (`runtime-service-request-cell-handler.js:611, 91-144`) reports `{code: request_cell_component_failed, classification: terminal, invoked: true}`, and `handleCallCellInvocation` (`runtime-service-call-cell-handler.js:725-765`) reports `{code: call_cell_component_failed, classification: terminal, invoked: true}` (mapping to `TARGET_FAILED` at the parent).
  3. `WasiComponentCellRuntime.start()` (`wasi-component-cell-runtime.js:244-253, 334-352`) increments `serviceGenerations` unconditionally before `_start` checks `if (existing && await this.health(cell.serviceId)) return;`, leaving `pool.serviceGeneration` stale; `spawnScaleUpSlot` (`:307-310`) then silently declines and `releasePoolSlot` (`:488-499`) calls `removePoolSlot` without terminating the worker (leaking a live thread and emptying the pool).
  4. `executeClaimedInvocation` (`request-cell-invocation-owner.js:653-671`) sets `entry.driverStarted = true` before `invokeDriver()`, never passes `entry.invocationController.signal` into `driver.invoke` -> `WasiComponentCellRuntime.invoke` (`wasm-component-driver.js:723-729` omits `signal`), and `raceWithInvocationSignal` rejects immediately as `AMBIGUOUS`/`invoked: true` while leaving the waiter inside `pool.waiters` to execute guest code once a worker becomes ready (`C1`).
  5. `REQUEST_CELL_INGRESS_KIT.isReplicaExclusionFailure` (`request-cell-http-adapter.js:405-407`) excludes only `TARGET_STALE` and `ROUTE_UNAVAILABLE`, not `OVERLOADED`, preventing ingress failover on pre-execution pool overload (`W1b`).
  6. `handlePoolHostCallRequest` (`slot-pool.js:346-355`) resets `state.waitingOnHostCall = false` in `.finally()` without a per-request sequence guard (latent undercount race if a stale delegate settles after slot reuse).
- **Remaining hypothesis / outside scope:** Why `r003` child calls took 9-45 s (attributed to concurrent `CREATE_REPLICA` cold starts and non-load-aware hash routing in `r5-slot-pool-investigation.md`) is outside P0-A's scope. No default limits (`maxSlotsPerService=4`, `maxParentHoldExpansionSlots=4`, `maxQueueDepth=64`, `slotIdleTtlMs=30_000`, `DEFAULT_REQUEST_CELL_DEADLINE_MS=90_000`) are raised.

### 1.3 Authorized Writable Scope & Non-Goals

- **Writable (`quest.json` constraint `scope`):**
  - `src/runtime/`: `wasi-component-cell-slot-pool.js` (and optional extracted sibling helper if required by the 800-line cap), `wasi-component-cell-drain.js`, `wasi-component-cell-runtime.js`, `wasi-component-cell-pressure-tracker.js`, `wasi-component-cell-errors.js`, `wasm-component-driver.js`, `call-cell-driver-invoke.js`, `service-runtime-lifecycle-operation-methods.js`, `request-cell-invocation-owner.js`.
  - `src/node/`: `runtime-service-request-cell-handler.js`, `runtime-service-call-cell-handler.js`.
  - `src/service/`: `request-cell-http-adapter.js`, `cell-ingress-transport.js` (only if required to preserve `OVERLOADED` across all-excluded exhaustion), `call-nested-invocation-custody.js` (only if needed for non-routing error mapping).
  - Tests & contracts: `test/runtime/`, `test/service/`, `test/shards/`, `docs/execution-semantics.md`.
- **Forbidden / out of scope:** No placement, rebalancer, activation-lease, or route-hashing changes; no default limit increases; no second scheduler, queue, or retry owner; no changes to P0-B (`call-cell-partition-fence-replan`).

---

## 2. Contract-First Transition Record (8-Point Checklist)

### Item 1: Producer and Consumer Symbols (Verified Against `src/` at `19a9f218d`)

| Role | Module & Exact Symbols (Line Numbers) | Current Lines / 800 Cap | Interaction Role |
| --- | --- | ---: | --- |
| **Production wiring** | `src/runtime/runtime-startup-wiring.js`: `createRuntimeStartupWiring` (`:90-98`) -> `new WasmComponentDriver({wasmServiceLifecycle})` -> `src/runtime/wasm-component-driver.js`: `constructor` (`:200-201`) -> `new WasiComponentCellRuntime()` (uses defaults `4/4/64/1/30s`). `src/bootstrap/bootstrap-api.js`: `DEFAULT_REQUEST_CELL_DEADLINE_MS = 90_000` (`:39, :238-239`). `src/runtime/request-cell-runtime-contract.js`: `projectRequestCellRuntime` (`:269-305`) projects no pool overrides. | 142 / 797 | Unchanged wiring; defaults stay `4/4/64/1/30s` (verified by W1 & W2 4+4). |
| **Pre-execution refusal vocabulary owner** | `src/runtime/wasi-component-cell-drain.js`: `createPreExecutionDrainingError` (`:122-131`), `createPreExecutionStoppedError` (`:133-142`), `createPreExecutionNotReadyError` (`:144-153`), `isPreExecutionDrainError` (`:195-204`), `copyPreExecutionErrorMetadata` (`:384-390`), `translateDrainFailureError` (`:392-430`), `createDriverPreExecutionError` (`:432-444`), `beginEntryDrain` (`:278-308`), `waitForEntryDrain` (`:310-370`), `scheduleRuntimeCellStop` (`:487-521`), `executeRuntimeCellStop` (`:538-566`). | 692 / 800 | **Single semantic owner** of pre-execution error markers, `preExecutionReason`, metadata propagation, and translation to Request/Call routing errors. |
| **Slot-pool admission owner** | `src/runtime/wasi-component-cell-slot-pool.js`: `DEFAULT_*` (`:15-19`), `resolveSlotPoolConfig` (`:74-108`), `createCellSlotPool` (`:110-139`), `countParentHeldSlots` (`:145-154`), `effectivePoolSlotLimit` (`:156-162`), `shouldRefuseConcurrentInvocation` (`:164-171`), `createQueueBudgetExhaustedError` (`:187-196`), `assertWaiterNotCancelled` (`:202-214`), `handOffSlotOrIdle` (`:272-301`), `spawnScaleUpSlot` (`:303-344`), `handlePoolHostCallRequest` (`:346-355`), `enqueueSlotWaiter` (`:357-398`), `assertPoolAcquirable` (`:419-429`), `acquirePoolSlotSync` (`:431-476`), `releasePoolSlot` (`:478-501`), `handlePoolSlotFault` (`:525-544`), `startCellSlotPool` (`:702-743`). | **789 / 800** | **Single admission & queueing owner.** (11 lines headroom: Phase 2 extracts pure admission classification / priority helpers into a cohesive sibling module `src/runtime/wasi-component-cell-slot-pool-admission.js` owned by the same runtime boundary to stay under 800 lines cleanly.) |
| **Cell runtime lifecycle owner** | `src/runtime/wasi-component-cell-runtime.js`: `CELL_WORLD` (`:60-63`), `cellWorld` (`:158-160`), `advanceServiceGeneration` / `isCurrentServiceGeneration` (`:228-236`), `start` (`:244-253`), `_start` (`:334-352`), `onMessage` (`:354-375`), `invokeComponent` (`:539-612`), `invoke` (`:649-681`), `beginDrain` / `stop` (`:749-760`), `terminateCellState` (`:768-787`). | **796 / 800** | Owns per-service generation adoption on idempotent `_start` and `invoke` execution boundary. |
| **Memory pressure owner** | `src/runtime/wasi-component-cell-pressure-tracker.js`: `WasiComponentCellPressureTracker.isMemoryPressured` (`:122-129`), `acquireEmitBuffer` (`:143-171`), `markCellBusy` / `clearCellBusy` (`:54-64`), `isCallerSignalAbortError` (`:288-292`), `createInvocationSignalWatcher` (`:358-386`). | 402 / 800 | Supplies emit-buffer pressure truth and `activeInvocationId` cleanup on `clearCellBusy`. |
| **Driver & call-mode invoke** | `src/runtime/wasm-component-driver.js`: `invoke` (`:694-755`), `#invokeCallCell` (`:757-784`); `src/runtime/call-cell-driver-invoke.js`: `buildCallComponentInvokeOptions` (`:124-148`), `runCallCellComponent` (`:195-216`). | 797 / 247 | Threads `invocationId`, `signal`, and pre-execution abort witness hook into `WasiComponentCellRuntime.invoke`; preserves `preserveReplicaState` errors without stopping replica. |
| **Durable fence & lifecycle invoke** | `src/runtime/service-runtime-lifecycle-operation-methods.js`: `wrapInvokeOrchestrationError` (`:141-160`), `unpublishAndStopDriver` (`:162-182`), `invoke` (`:716-779`), `cancelInvocation` (`:781-783`); `src/runtime/request-cell-invocation-owner.js`: `buildInvocationCancelledError` (`:333-345`), `rearmSafeInvocation` (`:392-406`), `createInvocationClaim` (`:408-443`), `rethrowJournaledFailedOperation` (`:445-461`), `resolveInvocationClaimState` (`:463-488`), `attachWaiterToInFlightInvocation` (`:543-586`), `raceWithInvocationSignal` (`:588-622`), `shouldSettleAsCancelled` (`:624-630`), `settleFailedInvocation` (`:632-651`), `executeClaimedInvocation` (`:653-686`), `cancelInvocation` (`:698-707`), `invokeWithDurableFence` (`:732-771`). | 793 / 780 | Translates pre-execution pool refusals BEFORE `settleFailedInvocation`, settles `CANCELLED` + `safeToRetry: true`, threads `entry.invocationController.signal` into `invokeDriver`, and preserves post-start `AMBIGUOUS`. |
| **Node handlers (consumers)** | `src/node/runtime-service-request-cell-handler.js`: `resolveFailureCode` / `buildInvocationFailure` / `resolveInvocationFailureStarted` (`:91-144`), `handleRequestCellInvocation` (`:574-651`). `src/node/runtime-service-call-cell-handler.js`: `buildInvocationFailure` / `resolveInvocationFailureStarted` (`:109-159`), `finalizeHandlerFailure` (`:725-749`), `handleCallCellInvocation` (`:751-791`). | 656 / 793 | Consumes `translateDrainFailureError` outcomes; sets `invoked: false` and `staleKind: REPLICA` (Call Cell) or `OVERLOADED`/`DEADLINE_EXHAUSTED`/`CANCELLED`/`TARGET_STALE` (Request Cell). |
| **Ingress failover & bridge consumers** | `src/service/request-cell-http-adapter.js`: `failureFromDelivery` (`:377-394`), `REQUEST_CELL_INGRESS_KIT.isReplicaExclusionFailure` (`:405-407`). `src/service/cell-ingress-transport.js`: `isAttemptRetryable` (`:79-90`), `CellDispatchAttemptOwner._runAttempt` (`:163-196`). `src/service/call-cell-statement-adapter.js`: `CALL_CELL_INGRESS_KIT.isReplicaExclusionFailure` (`:240-243`). `src/service/call-invoker-retry-policy.js`: `canRetryHostCellReplicaStale` (`:166-185`), `isPreExecutionReduceFailoverError` (`:482-493`). `src/service/request-cell-fanout-contract.js`: `CALL_CELL_TO_HOST_CALL_CODE` (`:85-116`), `mapCallErrorCodeToHostCode` (`:137-143`). `src/service/call-cell-routing-contract.js`: `parseCallInvocationIdentity` (`:443-465`), `parseNestedCallLineage` (`:393-411`), `callFailureProvesNoExecution` (`:270-278`), `publicCallOutcomeOf` (`:318-328`). | 792 / 461 / 517 / 718 / 774 / 627 | Request ingress adds `OVERLOADED` to replica exclusion and preserves `OVERLOADED` if all replicas are excluded; Call ingress/invoker/bridge ALREADY consume `TARGET_STALE` (`staleKind: REPLICA`, `invoked: false`) and `DEADLINE_EXHAUSTED` (`invoked: false`). |

### Item 2: Owner-Defined Shape (One Canonical Vocabulary, Zero Phantom Fields)

No new error classes or parallel retry vocabularies are introduced. All pre-execution refusal shapes are owned by `src/runtime/wasi-component-cell-drain.js` and construct `WasiComponentCellError` (`src/runtime/wasi-component-cell-errors.js:31-41`):

1. **Closed `PRE_EXECUTION_REASON` enum (owned by `wasi-component-cell-drain.js`, imported by `slot-pool.js`):**
   ```js
   const PRE_EXECUTION_REASON = Object.freeze({
     CANCELLED: 'cancelled',
     DEADLINE_EXHAUSTED: 'deadline_exhausted',
     DRAINING: 'draining',
     GENERATION_STALE: 'generation_stale',
     MEMORY_PRESSURE: 'memory_pressure',
     NOT_READY: 'not_ready',
     OVERLOADED: 'overloaded',
     PARENT_HOLD_RESERVE_EXHAUSTED: 'parent_hold_reserve_exhausted',
     STOPPED: 'stopped',
   });
   ```
2. **Pre-execution `WasiComponentCellError` constructors (owned by `wasi-component-cell-drain.js`):**
   - Existing constructors updated with `preExecutionReason` in `detail` (retaining `code: COMPONENT_UNAVAILABLE`, `preExecution: true`, `preserveReplicaState: true`):
     - `createPreExecutionDrainingError()` -> `preExecutionReason: DRAINING`, `draining: true`
     - `createPreExecutionStoppedError()` -> `preExecutionReason: STOPPED`
     - `createPreExecutionNotReadyError()` -> `preExecutionReason: NOT_READY`
   - New sibling constructors for slot-pool admission refusals (keeping `code: WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED` and `preserveReplicaState: true` so existing direct-runtime contracts in `test/runtime/wasi-component-cell-slot-pool.test.js:564-598` and `test/service/scenario-b-native-nested-call-custody.test.js:687-691` R4 remain strictly satisfied, while adding `detail: {preExecution: true, preExecutionReason}`):
     - `createPreExecutionOverloadedError(message)` -> `BUDGET_EXHAUSTED`, `preExecution: true`, `preExecutionReason: OVERLOADED`
     - `createPreExecutionDeadlineError(limitMs, customMessage)` -> `BUDGET_EXHAUSTED`, `preExecution: true`, `preExecutionReason: DEADLINE_EXHAUSTED` (preserves `wall_time_ms` message for direct-runtime callers)
     - `createPreExecutionCancelledError(customMessage)` -> `BUDGET_EXHAUSTED`, `preExecution: true`, `preExecutionReason: CANCELLED`
     - `createPreExecutionMemoryPressureError(message)` -> `BUDGET_EXHAUSTED`, `preExecution: true`, `preExecutionReason: MEMORY_PRESSURE` (message explicitly names runtime memory pressure / emit buffer budget, never parent-hold reserve)
     - `createPreExecutionReserveExhaustedError(message)` -> `BUDGET_EXHAUSTED`, `preExecution: true`, `preExecutionReason: PARENT_HOLD_RESERVE_EXHAUSTED`
     - `createPreExecutionGenerationStaleError(message)` -> `COMPONENT_UNAVAILABLE`, `preExecution: true`, `preExecutionReason: GENERATION_STALE`
   - `copyPreExecutionErrorMetadata(target, source)` (`wasi-component-cell-drain.js:384-390`) copies `preExecution`, `preExecutionReason`, `draining`, `preserveReplicaState`, and `drainTimedOut` across `LifecycleOrchestrationError` wrapping.
   - `createPreExecutionCancelledError(customMessage, cause)` never mutates `cause` (`signal.reason`), preserving the frozen/unmutated `signal.reason` contract (`test/runtime/wasi-component-cell-slot-pool.test.js:1057-1108`, B5).
3. **Single canonical translator (`translateDrainFailureError`, `wasi-component-cell-drain.js:392-430`, B5):**
   `resolvePreExecutionReason(error)` walks `cursor.cause` up to `MAX_ERROR_CAUSE_DEPTH` (matching `isPreExecutionDrainError`). A single shared Request-Cell translation config (`REQUEST_CELL_DRAIN_TRANSLATION_OPTIONS`, owned in `wasi-component-cell-drain.js` or shared constant consumed by both `service-runtime-lifecycle-operation-methods.js:753` and `runtime-service-request-cell-handler.js:630`) eliminates drift across all call sites. For Call Cell, `translateDrainFailureError` sets `staleKind` directly on `CallCellRoutingError(TARGET_STALE, ...)` (`runtime-service-call-cell-handler.js:744` drops its unconditional `preExecDrain ? {staleKind: REPLICA}` override so `DEADLINE_EXHAUSTED` never carries `staleKind`). Takes `{ambiguousClassification, ambiguousCode, cancelledCode, deadlineCode, overloadedCode, retryableClassification, staleCode, staleKind, terminalClassification}` and returns `{error, preExecution, preExecutionReason, translated}`:

   | `preExecutionReason` | Request Cell (`RequestCellRoutingError`) | Call Cell (`CallCellRoutingError`) | `invoked` | Durable Fence (`wasm_operations`) |
   | --- | --- | --- | :---: | --- |
   | `DRAINING` / `STOPPED` / `NOT_READY` / `GENERATION_STALE` | `TARGET_STALE`, `RETRYABLE` (HTTP 503) | `TARGET_STALE`, `RETRYABLE`, `staleKind: REPLICA` -> parent `TARGET_UNAVAILABLE` | `false` | `CANCELLED`, `safeToRetry: true` |
   | `OVERLOADED` / `MEMORY_PRESSURE` / `PARENT_HOLD_RESERVE_EXHAUSTED` | `OVERLOADED`, `RETRYABLE` (HTTP 429) | `TARGET_STALE`, `RETRYABLE`, `staleKind: REPLICA` -> parent `TARGET_UNAVAILABLE` | `false` | `CANCELLED`, `safeToRetry: true` |
   | `DEADLINE_EXHAUSTED` | `DEADLINE_EXHAUSTED`, `TERMINAL` (HTTP 504) | `DEADLINE_EXHAUSTED`, `TERMINAL` -> parent `DEADLINE_EXHAUSTED` | `false` | `CANCELLED`, `safeToRetry: true` |
   | `CANCELLED` | `CANCELLED`, `TERMINAL` (HTTP 499) | `DEADLINE_EXHAUSTED` (or caller's `CallCellRoutingError` reason if present), `TERMINAL` | `false` | `CANCELLED`, `safeToRetry: true` |
   | *(non-preExecution)* `isDrainTimeoutError` / `isTargetOutcomeUncertainError` | `INVOCATION_AMBIGUOUS`, `AMBIGUOUS` (HTTP 503) | `INVOCATION_AMBIGUOUS`, `AMBIGUOUS` -> parent `TARGET_OUTCOME_UNCERTAIN` | `true` | `CANCELLED`, `safeToRetry: false` |
   | *(non-preExecution)* guest / post-entry error | Untranslated (`COMPONENT_FAILED`, `TERMINAL`, `invoked: true`) | Untranslated (`mapCallHandlerNonRoutingErrorCode`, `invoked: true`) | `true` | `FAILED`, `safeToRetry: false` |

   Note on `staleKind` for Call Cell: `finalizeHandlerFailure` (`runtime-service-call-cell-handler.js:744`) sets `staleKind: CALL_CELL_STALE_KIND.REPLICA` **only** when `effectiveError.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE` (never on `DEADLINE_EXHAUSTED`!).
4. **Structured `spawnScaleUpSlot` return shape (owned by `slot-pool.js`, satisfies R07):**
   ```js
   const SCALE_UP_OUTCOME = Object.freeze({DECLINED: 'declined', SPAWNED: 'spawned'});
   const SCALE_UP_DECLINE_REASON = Object.freeze({
     DRAINING: 'draining',
     GENERATION_STALE: 'generation_stale',
     MEMORY_PRESSURE: 'memory_pressure',
     NOT_READY: 'not_ready',
     RESERVE_EXHAUSTED: 'reserve_exhausted',
     SLOT_LIMIT_REACHED: 'slot_limit_reached',
     STOPPED: 'stopped',
   });
   ```
   Returns `{outcome: SPAWNED, slot}` or `{outcome: DECLINED, reason}` so `acquirePoolSlotSync` and `handlePoolHostCallRequest` never infer decline causes by guessing.
5. **Structured Call-Cell arrival classification (derived strictly from `parseCallInvocationIdentity` / `parseNestedCallLineage` in `src/service/call-cell-routing-contract.js:393-411, 443-465`):**
   ```js
   const WAITER_PRIORITY = Object.freeze({
     UNRELATED: 0,
     NESTED_EXTERNAL: 1,
     POOL_DESCENDANT: 2,
   });
   ```
   Each waiter record carries `{cancelOperation, enqueuedSeq, invocationId, nestedCallDepth, onAbort, onPreExecutionAbortSettled, priority, reject, resolve, settled, signal, timer, wallBudget}`.

### Item 3: Identity and Generation Across Every Hop

1. **Invocation & Lineage Identity:**
   - **Request Cell:** `tenantId` + `invocationId` (from `createInvocationIdentity` in `request-cell-routing-contract.js:145-171`) -> `durableKey` (`resolveDurableInvocationKey` in `request-cell-invocation-owner.js:224-240`) -> `operationId = request-cell-operation-${sha256([tenantId, durableKey])}` (`:359-364`). `intentDigest` / `semanticIntentDigest` and `pinnedBindingVersionId` bind retries to exact intent and revision.
   - **Call Cell:** Wire `invocationId` follows the single grammar owned by `call-cell-routing-contract.js:187-200, 360-465`:
     - Request-bridged depth-1 child: `<outerId>#call-<ord>#slot-<k>` (`nestedCallDepth: 0`, `totalCallDepth: 1`).
     - Nested call-cell child of slot `<s_p>` of parent `<parentBase>`: `<parentBase>#s<s_p>#call-<ord>#slot-<k>` (or `#reduce` for reduce phase).
     - `slot.activeInvocationId` stores the executing wire `invocationId` on the busy slot (cleared in `clearCellBusy` / `releasePoolSlot`).
     - **Descendant predicate (`isDescendantOfParentHeldSlot`):** For each slot `s` with `s.busy === true && s.waitingOnHostCall === true`, parse `parent = parseCallInvocationIdentity(s.activeInvocationId)`. Candidate `c = parseNestedCallLineage(candidateInvocationId)` is a direct or transitive descendant of `s` iff:
       - `parent.slotOrdinal > 0`: `c.baseInvocationId.startsWith(`${parent.baseInvocationId}#s${parent.slotOrdinal}#call-`)`, or
       - `parent.slotOrdinal === 0`: `c.baseInvocationId.startsWith(`${parent.baseInvocationId}#call-`)` or `c.baseInvocationId.startsWith(`${parent.baseInvocationId}#s0#call-`)`.
     - **Conservative unknown-lineage rule:** Only when `pool.cell.world === CELL_WORLD.CALL` AND (`candidateInvocationId` is absent/empty OR a parent-held slot has `activeInvocationId === null`, which occurs only in direct `WasiComponentCellRuntime.invoke()` unit tests like R4 and W4b) is the arrival treated conservatively as `WAITER_PRIORITY.POOL_DESCENDANT` so zero-reserve cycle breaking and reserve expansion never break. Every production `handleCallCellInvocation` / `WasmComponentDriver` call threads `invocation.invocationId` (`call-cell-driver-invoke.js:124-148`).
2. **Physical Runtime & Pool Generation (`W4g` repair, Condition B1):**
   - `WasmComponentDriver._serviceGenerations` (`wasm-component-driver.js:206, 211-215`) fences prepare/start/stop at the driver layer.
   - `WasiComponentCellRuntime.serviceGenerations` (`wasi-component-cell-runtime.js:191, 228-236`) fences pools and asynchronously starting workers at the runtime layer. `pool.serviceGeneration` records the generation that owns the pool; `pool.generation` (`request-cell-generation-${nextGeneration}`) is the witness incarnation ID.
   - **B1 generation stability on idempotent `start(cell)` (`:244-253, :334-352`):**
     1. In `start(cell)`, do **not** advance `serviceGenerations` upfront when a non-draining, non-stopped `existing = this.cells.get(cell.serviceId)` is already live and no `STOP` operation is queued in `this.operations.get(cell.serviceId)`. Capture `existingGen = existing.serviceGeneration` without mutating `this.serviceGenerations` so concurrent invocations during `await this.health(cell.serviceId)` never observe `GENERATION_STALE` and never trigger worker teardown in `releasePoolSlot`.
     2. Inside `_start(cell, startGeneration, reuseCandidate)` after `await this.health(cell.serviceId)`: if healthy AND `this.cells.get(serviceId) === existing && !existing.stopped && !existing.draining && this.isCurrentServiceGeneration(serviceId, existingGen)`, return immediately with zero generation mutation.
     3. Advance `serviceGenerations` only when actually starting or restarting (pool absent, stopped/draining, queued behind a `STOP`, or `health()` returned `false` while `this.isCurrentServiceGeneration(serviceId, existingGen)` still holds -- never superseding a concurrent `stop()` that already advanced `serviceGenerations`).
     4. In `releasePoolSlot` (`:493-499`), guard `if (!slot.terminated) void runtime.terminateCellState(slot)` whenever removing a slot from an unusable non-draining pool.
3. **Per-Host-Call Sequence Guard (Latent D Closure):**
   - Each slot maintains `slot.hostCallSeq = 0`. `handlePoolHostCallRequest` increments `const token = ++state.hostCallSeq`, sets `state.waitingOnHostCall = true`, and its `.finally()` clears `state.waitingOnHostCall = false` **only** if `state.hostCallSeq === token`. `releasePoolSlot` also increments `slot.hostCallSeq` before clearing `waitingOnHostCall`, so a late-settling delegate from a timed-out invocation can never clear a reused slot's active parent-hold flag.

### Item 4: Ordering (State Machine, Priority, Concurrency & TOCTOU Fences)

#### 4.1 Request-Cell Pool Admission (`pool.cell.world !== CELL_WORLD.CALL`)
1. `assertPoolAcquirable(runtime, entry)`: checks `!entry.draining` (`DRAINING`), `!entry.stopped` (`STOPPED`), `runtime.isCurrentServiceGeneration(entry.cell.serviceId, entry.serviceGeneration)` (`GENERATION_STALE`), and `entry.slots.some(s => s.ready) || entry.startingSlots.size > 0` (`NOT_READY`).
2. `wallBudget = computeInvocationWallBudget(entry.cell, options)` and `assertWaiterNotCancelled(wallBudget, options, cancelOperation)` (throws `CANCELLED` if `options.signal?.aborted`, or `DEADLINE_EXHAUSTED` if `Date.now() >= wallBudget.deadlineMs`).
3. If an idle ready slot exists -> acquire immediately (`clearSlotIdleTimer`, `markCellBusy` with `activeInvocationId`), return `{pending: false, pool, slot, wallBudget}`.
4. If `shouldRefuseConcurrentInvocation(entry)` (`maxSlotsPerService === 1 && maxQueueDepth === 0` with no parent-hold expansion) -> keep existing `CONCURRENT_INVOCATION` contract.
5. Check bounded queue depth: if `entry.waiters.length >= entry.maxQueueDepth` -> throw `createPreExecutionOverloadedError(...)`.
6. Attempt `spawn = spawnScaleUpSlot(runtime, entry, {allowReserve: true})`:
   - If `spawn.outcome === DECLINED` for lifecycle/generation reason (`DRAINING`, `STOPPED`, `GENERATION_STALE`, `NOT_READY`) -> throw the matching typed pre-execution error immediately.
   - If `spawn.outcome === SPAWNED` OR `spawn.reason` is `SLOT_LIMIT_REACHED` / `RESERVE_EXHAUSTED` / `MEMORY_PRESSURE` -> **enqueue** in `entry.waiters` via `enqueueSlotWaiter(...)`.
7. **Spawn-timing independence (`W3`):** Whether `startingSlots.size > 0` or `0`, once `slots` are all busy (including all 8/8 parent-held), every arrival within `maxQueueDepth` queues identically and commits when any holder releases.

#### 4.2 Call-Cell Pool Admission (`pool.cell.world === CELL_WORLD.CALL`)
1. Steps 1-2 identical to Request Cell (`assertPoolAcquirable` + `wallBudget` + `assertWaiterNotCancelled`).
2. Classify arrival: `arrival = classifyCallPoolArrival(entry, options)` -> `{priority: POOL_DESCENDANT | NESTED_EXTERNAL | UNRELATED, nestedCallDepth, canUseReserve: priority >= NESTED_EXTERNAL}`.
3. **Idle slot acquisition with reserve protection:**
   - Count `busySlots` (`entry.slots.filter(s => s.busy).length`).
   - An `idleSlot` may be taken immediately iff `arrival.canUseReserve === true || busySlots < entry.maxSlotsPerService`.
   - Thus, if `busySlots >= entry.maxSlotsPerService` (all base slots are occupied, e.g., parent-held) and an idle reserve slot exists, an `UNRELATED` arrival does **not** steal that reserve slot; it queues until a base slot frees (`busySlots < entry.maxSlotsPerService`).
4. Check `shouldRefuseConcurrentInvocation(entry)` (same single-slot zero-queue guard when no parent-hold expansion applies).
5. **Scale-up & cycle breaker evaluated BEFORE queue-full eviction (Condition B3):**
   - Compute allowed limit for this arrival:
     - `UNRELATED`: `limit = entry.maxSlotsPerService` (never consumes parent-hold reserve slots!).
     - `POOL_DESCENDANT` / `NESTED_EXTERNAL` (`arrival.canUseReserve === true`): `limit = effectivePoolSlotLimit(entry)` (`maxSlotsPerService + Math.min(countParentHeldSlots(entry), entry.maxParentHoldExpansionSlots)`).
   - **Waiter queue bound + lower-priority eviction (B3):**
     - First, if `arrival.canUseReserve === true`, try `spawn = spawnScaleUpSlot(runtime, entry, {allowReserve: true})` (if lifecycle/generation declined, throw matching pre-execution error; if all slots are parent-held and `startingSlots.size === 0` and `spawn.outcome === DECLINED`, fire the cycle breaker **immediately** with the truthful decline reason `MEMORY_PRESSURE` vs `RESERVE_EXHAUSTED` -- covering both `POOL_DESCENDANT` and cross-pool `NESTED_EXTERNAL` mutual cycles `W6c` without evicting unrelated waiters unnecessarily!).
     - For `UNRELATED`, if `entry.waiters.length >= entry.maxQueueDepth` -> throw `createPreExecutionOverloadedError(...)` before attempting scale-up.
     - For a non-cycle-broken `arrival` (`canUseReserve === true` with a slot spawning or non-parent-held slot running): if `entry.waiters.length >= entry.maxQueueDepth`, find the **newest** waiter in `entry.waiters` with strictly lower priority (`waiter.priority < arrival.priority`), remove it, clean up its handles, and reject it with `createPreExecutionOverloadedError(...)` (`TARGET_STALE/replica`, `invoked: false`) so `pool.waiters.length <= maxQueueDepth` stays strictly bounded (R13) and unrelated bursts can never starve descendants (`W6a-burst`). If no strictly lower-priority waiter exists, throw `createPreExecutionOverloadedError(...)`.
     - For `UNRELATED`, call `spawn = spawnScaleUpSlot(runtime, entry, {allowReserve: false})` (if lifecycle/generation declined, throw matching pre-execution error). `UNRELATED` never trips the cycle breaker (`W4a` stays green).
6. **Spawn-timing closure on `handlePoolHostCallRequest` & startup failure (Conditions B3, B4):**
   - When a running slot enters a host call (`state.waitingOnHostCall = true`), `handlePoolHostCallRequest` checks `pool.waiters`: if any waiter has `canUseReserve === true`, tries `spawnScaleUpSlot(runtime, pool, {allowReserve: true})`. If `pool.cell.world === CELL_WORLD.CALL`, `pool.slots.length > 0`, `countParentHeldSlots(pool) === pool.slots.length`, `pool.startingSlots.size === 0`, and `spawn.outcome === DECLINED`: re-evaluate `pool.waiters` and immediately reject all `canUseReserve === true` waiters (`POOL_DESCENDANT` and `NESTED_EXTERNAL`) with the truthful pre-execution error (`MEMORY_PRESSURE` vs `RESERVE_EXHAUSTED`), leaving `UNRELATED` waiters queued.
   - In `spawnScaleUpSlot`'s rejection handler (`slot-pool.js:337-342`), when `pool.slots.length > 0 && pool.startingSlots.size === 0` and all remaining slots are parent-held, run the same deadlocked-waiter re-evaluation for `canUseReserve` waiters so a failed reserve spawn never leaves descendants hung until deadline (B4).
7. **Priority handoff & canonical `wakeEligibleWaiters(runtime, pool)` (Conditions B3, B4):**
   - `handOffSlotOrIdle(runtime, pool, slot)` sweeps expired/aborted waiters, then selects the highest-priority eligible waiter (`POOL_DESCENDANT (2) > NESTED_EXTERNAL (1)` by deeper `nestedCallDepth` > `UNRELATED (0)`, FIFO `enqueuedSeq` within tier).
   - **Reserve-slot handoff guard (Call Cell):** If `pool.cell.world === CELL_WORLD.CALL` and `countBusySlots(pool) >= pool.maxSlotsPerService`, only `canUseReserve === true` waiters are eligible for `slot`; `UNRELATED` waiters stay queued until `countBusySlots(pool) < pool.maxSlotsPerService`.
   - **Canonical `wakeEligibleWaiters(runtime, pool)` (B4):** Called whenever a busy slot exits without self-handoff (`handlePoolSlotFault`, `handlePoolWorkerFailure`, `evictExpiredBusyPoolSlots`, `releasePoolSlot` when `!slotUsable && poolUsable`). Scans ready idle slots in `pool.slots` and calls `handOffSlotOrIdle(runtime, pool, idleSlot)` so queued `UNRELATED` waiters wake promptly onto an idle reserve slot once base occupancy drops (`W6d`), and spawns a slot if eligible waiters still remain and capacity permits.

#### 4.3 Pre-Execution Cancellation Ordering & Fault Respawn (`C1`, `C1b` vs `C2` & H4, Condition B2)
- `entry` in `buildInFlightEntry` (`request-cell-invocation-owner.js:714-730`) carries `preExecutionAbortSettled: false`. `invokeWithDurableFence` passes `entry.invocationController.signal` AND `onPreExecutionAbortSettled: () => { entry.preExecutionAbortSettled = true; }` through `service-runtime-lifecycle-operation-methods.js:747-764` -> `WasmComponentDriver.invoke` (`wasm-component-driver.js:712-730`) -> `WasiComponentCellRuntime.invoke` -> `acquirePoolSlotSync` / `enqueueSlotWaiter`.
- When `WasmComponentDriver.invoke` finishes `await resolveRuntimeAccessTables(...)` (`:706`), it checks `if (invocation.signal?.aborted)` and throws `createPreExecutionCancelledError()` before calling `_componentRuntime.invoke` (closing the post-policy-await TOCTOU).
- Inside `enqueueSlotWaiter` (`slot-pool.js:382-395`), `waiter.onAbort` runs **synchronously** during `entry.invocationController.abort(cancelError)`:
  1. `if (waiter.settled) return; waiter.settled = true;` (atomic JS single-threaded fence: `handOffSlotOrIdle` can NEVER resolve this waiter after this line).
  2. `removeWaiter(); cleanupWaiterHandles(waiter);` (`pool.waiters.length` drops synchronously!).
  3. `try { cancelOperation(SLOT_POOL_MESSAGE.INVOCATION_CANCELLED); } finally { options.onPreExecutionAbortSettled?.(); reject(createPreExecutionCancelledError(SLOT_POOL_MESSAGE.WAIT_CANCELLED, waiter.signal?.reason)); }` (B2: guarantees `reject` and `onPreExecutionAbortSettled` execute even if `cancelOperation` throws!).
- Inside `raceWithInvocationSignal` (`request-cell-invocation-owner.js:588-622`):
  - On `signal` abort, defer the race-rejection check by one microtask (`queueMicrotask`): because `AbortController.abort()` executes **all** synchronous `abort` listeners before any microtask runs:
    - **If `entry.preExecutionAbortSettled` is `true` (`C1`, `C1b`):** `raceWithInvocationSignal` does **not** override with `buildInvocationCancelledError(true)`; it lets `invokeDriver()`'s own rejection unwind through `translateDrainFailureError` -> `RequestCellRoutingError(CANCELLED, ..., {classification: TERMINAL, invoked: false, preserveReplicaState: true})` -> `settleFailedInvocation` settles `CANCELLED` + `safeToRetry: true`!
    - **If `entry.preExecutionAbortSettled` is `false` (`C2`, H4 Case 2, or mid-flight guest execution):** `raceWithInvocationSignal` rejects immediately with `buildInvocationCancelledError(true)` (`classification: AMBIGUOUS`, `invoked: true`, `safeToRetry: false`), preserving H4 Case 2 and preventing any started or ambiguous invocation from ever becoming retryable!
- **Waiter-disconnect consistency (`onWaiterAbort`, B2, `C1b`):** Inside `attachWaiterToInFlightInvocation` (`request-cell-invocation-owner.js:558-569`), when the last caller disconnects (`entry.waiters.size === 0 && !entry.settled`), `entry.invocationController.abort(cancelError)` runs synchronously. If `entry.preExecutionAbortSettled === true` afterwards (and `waiterSignal.reason` is not an explicit `RequestCellRoutingError`), `onWaiterAbort` rejects the caller with `buildInvocationCancelledError(false)` (`TERMINAL, invoked: false`) so the caller's response agrees with the durable `CANCELLED + safeToRetry: true` journal row (no split-brain).
- **Pre-terminate warm-slot respawn (`handlePoolSlotFault`, B2):** On post-entry fault/abort (`C2` or mid-flight worker abort), `handlePoolSlotFault` evaluates `keepReplica` synchronously right after `removePoolSlot` + `clearCellBusy`, calls `spawnScaleUpSlot(runtime, pool)` **synchronously BEFORE `await runtime.terminateCellState(slot)`** whenever `keepReplica && !drainingOrStopped && pool.slots.length + pool.startingSlots.size < Math.max(pool.minWarmSlots, 1)`, and calls `wakeEligibleWaiters(runtime, pool)` (B4). Thus `startingSlots.size >= 1` holds across termination with zero empty-pool window for concurrent `health()` or `invoke()`.

#### 4.4 Graceful Drain Ordering (Preserved Unchanged)
- `unpublishAndStopDriver` (`service-runtime-lifecycle-operation-methods.js:162-182`): `driver.beginDrain` (sets `pool.draining = true`, calls `rejectAllPoolWaiters(pool, createPreExecutionDrainingError())`, aborts unready starting slots) -> `_projectReplicaState(..., REMOVING)` -> `_removeEndpoint` -> `driver.stop` (`waitForEntryDrain` -> `terminatePoolEntry`).
- `D1a` (control) and `D1b` (queued behind parent-held slots) converge on the exact same `rejectAllPoolWaiters` path (`wasi-component-cell-drain.js:299`) -> `TARGET_STALE`, `RETRYABLE`, `invoked: false`, journal `CANCELLED` + `safeToRetry: true`, while in-flight holders finish cleanly.

### Item 5: Absent Versus Unavailable (Zero Silent Fallbacks or Mislabels)

| Condition | Authoritative Check | Emitted Typed Outcome | Never Substituted With |
| --- | --- | --- | --- |
| No pool / not ready / missing `derivedFiles` | `!entry` or `slots.ready === 0 && startingSlots.size === 0` or `!pool.derivedFiles` | `createPreExecutionNotReadyError()` (`preExecutionReason: NOT_READY`) -> `TARGET_STALE` (`invoked: false`) | Never `"parent-hold reserve exhausted"` |
| Pool draining / stopped | `entry.draining` / `entry.stopped` | `createPreExecutionDrainingError()` / `StoppedError()` -> `TARGET_STALE` (`invoked: false`) | Never `COMPONENT_FAILED` |
| Stale runtime generation | `!runtime.isCurrentServiceGeneration(serviceId, pool.serviceGeneration)` | `createPreExecutionGenerationStaleError()` -> `TARGET_STALE` (`invoked: false`) | Never silent scale-up skip + `"parent-hold reserve exhausted"` (`W4g`) |
| Queue depth full | `entry.waiters.length >= entry.maxQueueDepth` | `createPreExecutionOverloadedError()` -> Request `OVERLOADED` (429) / Call `TARGET_STALE/replica` (`invoked: false`) | Never `COMPONENT_FAILED` / 502 (`W1`, `W5a`) |
| Queue wait deadline expired | `Date.now() >= wallBudget.deadlineMs` or waiter timer | `createPreExecutionDeadlineError()` -> `DEADLINE_EXHAUSTED`, `TERMINAL`, `invoked: false` | Never `invoked: true` (`W2b`, `W5b`) |
| Pre-execution abort / cancel | `options.signal.aborted` before slot handoff | `createPreExecutionCancelledError()` -> Request `CANCELLED` (`TERMINAL`, `invoked: false`, `safeToRetry: true`) | Never `AMBIGUOUS`/`invoked: true` + ghost execution (`C1`) |
| Call-cell descendant blocked by emit-buffer pressure | `spawnScaleUpSlot` returns `DECLINED / MEMORY_PRESSURE` | `createPreExecutionMemoryPressureError()` -> `TARGET_STALE/replica` (`invoked: false`), message names memory pressure / emit buffer | Never `"parent-hold reserve exhausted"` (`W4b`) |
| Call-cell descendant blocked by exhausted reserve | `spawnScaleUpSlot` returns `DECLINED / RESERVE_EXHAUSTED` | `createPreExecutionReserveExhaustedError()` -> `TARGET_STALE/replica` (`invoked: false`) | Never deadlock (`W6b`, R4) or `TARGET_FAILED` (`W5a`) |
| Post-entry / started failure or cancel | `beforeComponentInvoke` / `readContexts` / worker `INVOKE` already reached | `invoked: true`; `AMBIGUOUS` (drain timeout / cancel / uncertain) or `TERMINAL` (`COMPONENT_FAILED`) | Never `invoked: false` or `safeToRetry: true` (`C2`, F2, H4) |

### Item 6: Durable Commit Points

1. **Request Cell `wasm_operations` fence (`src/runtime/request-cell-invocation-owner.js`):**
   - **Claim commit:** Atomic `PRIMARY KEY INSERT` with `state = 'in_progress'` in `createInvocationClaim` (`:408-430`) before `driver.invoke()`.
   - **Pre-execution refusal settlement:** Conditional `UPDATE ... WHERE operation_id = $4 AND state = 'in_progress'` in `settleFailedInvocation` (`:632-651`) -> `state = 'cancelled'`, `error = {classification, code, message, safeToRetry: true}` **strictly when** `error instanceof RequestCellRoutingError && error.preserveReplicaState && !error.invoked`. Because `translateDrainFailureError` runs inside `invokeFencedDriver` (`service-runtime-lifecycle-operation-methods.js:749-760`) **before** `settleFailedInvocation`, every typed pre-execution refusal satisfies this predicate automatically without changing `settleFailedInvocation`'s safety condition.
   - **Safe re-arm on retry / failover:** Conditional `UPDATE wasm_operations SET state = 'in_progress', error = '{}' WHERE operation_id = $4 AND state = 'cancelled'` in `rearmSafeInvocation` (`:392-406`), gated on `error.safeToRetry === true` (`:478-483`).
   - **Post-entry failure / cancel / ambiguous settlement:** `state = 'cancelled'` with `safeToRetry: false` (for `CANCELLED` / `INVOCATION_AMBIGUOUS` / `AMBIGUOUS` / `isTargetOutcomeUncertainError`), or `state = 'failed'` with `safeToRetry: false` (for terminal component failures). Neither can ever re-arm (`:480, :484-486`).
   - **Completion commit:** Conditional `UPDATE ... IN_PROGRESS -> COMPLETED` with serialized response value (`:673-676`).
2. **Call Cell durability (`src/service/call-cell-invoker.js` + `src/node/runtime-service-call-cell-handler.js:533-535`):**
   - Call-cell handler sets `durableFence: false`; `CallCellInvoker` owns durability via `call_cell_reduce_slots` / `call_cell_reduce_results`. Pre-execution `TARGET_STALE` (`staleKind: REPLICA`, `invoked: false`) publishes zero partials and causes `handleReduceDispatchFailure` (`call-invoker-retry-policy.js:590-595`) to call `releaseUnusedReduceLease` before failing over.

### Item 7: Retained Obligations & Cached Views

| Retained Resource / View | Authority | Invalidation / Release Path | Bounds & Leak Prevention |
| --- | --- | --- | --- |
| **Worker threads (`pool.slots`, `pool.startingSlots`)** | `WasiComponentCellRuntime` + `slot-pool.js` | Idle TTL (`slotIdleTtlMs=30s`) evicts extra slots above `minWarmSlots`; memory pressure evicts extra idle slots immediately (`slot-pool.js:293-299`); `handlePoolSlotFault` terminates faulted slot; `terminatePoolEntry` terminates `slots U startingSlots`; **`releasePoolSlot` (`:493-499`) fixed to call `void runtime.terminateCellState(slot)` whenever removing a live non-terminated slot while `!pool.draining`** (closing the `W4g` unowned-worker leak). | `slots.length + startingSlots.size <= maxSlotsPerService + min(parentHeld, maxParentHoldExpansionSlots)` (production `4 + 4 = 8`). |
| **Queued waiters (`pool.waiters`)** | `slot-pool.js` | Settled and spliced out on: slot handoff (`handOffSlotOrIdle`), deadline timer expiry, `AbortSignal` abort (`waiter.onAbort`), drain/stop (`rejectAllPoolWaiters`), startup failure when pool empty (`:339-341`), or deadlocked-descendant wake in `handlePoolHostCallRequest`. All timers and abort listeners cleared in `cleanupWaiterHandles` (`:250-259`). | `waiters.length <= maxQueueDepth` (default `64`). |
| **Emit buffers (`activeEmitBufferBytes`, `slot.reusableEmitBuffer`)** | `WasiComponentCellPressureTracker` | Acquired only inside `invokeComponent` (`wasi-component-cell-runtime.js:545-555`, after slot acquisition), released in `finally` (`:610`) and on abort (`:572`); buffer header zeroed in `releasePoolSlot` (`:482`); deleted on `terminateCellState` (`:773`). Pre-execution refusals allocate zero emit buffer bytes. | `<= maxAggregateEmitBufferBytes` (default `64 MiB`, pressure threshold `0.85`). |
| **Host-call responders (`slot.hostCallResponder`, `slot.waitingOnHostCall`)** | `WasiComponentCellRuntime` + `slot-pool.js` | Retired in `invokeComponent` `finally` (`:594`) and `releasePoolSlot` (`:481`) via `HOST_CALL_RESPONDER_RETIRED`; `waitingOnHostCall` guarded by monotonic `slot.hostCallSeq`. | `MAX_OUTSTANDING_HOST_CALLS = 1` per worker (`cell-host-call-protocol.js:100`). |
| **Ingress replica exclusion (`excludeReplicaIds`) & cached actuals** | `RequestBindingRouteResolver` (cache view) + `CellDispatchAttemptOwner` (`cell-ingress-transport.js:130-197`) | `REQUEST_CELL_INGRESS_KIT.isReplicaExclusionFailure` adds `REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED` (only retryable when `invoked === false` per `isAttemptRetryable` `:85`). **Narrow all-excluded preservation (Condition B5):** in `CellDispatchAttemptOwner._runAttempt` (`:163-196`), track `lastExclusionFailure`; substitute `lastExclusionFailure` **only** when `lastExclusionFailure !== null && attemptedReplicaId === null && excludeReplicaIds.size > 0 && !options.signal?.aborted && failure.retryable === true && failure.classification === RETRYABLE_CLASSIFICATION && !failure.invoked && this._isReplicaExclusionFailure(failure) === true` (covering both final attempt and `!backoff.canWait`), and reset `lastExclusionFailure = null` when `excludeReplicaIds.clear()` starts a fresh round (`W1c`). | Bounded by `maxAttempts` (`3`), `deadlineMs`, `maxInFlight` (`128`), `maxInFlightPerTarget` (`32`). |
| **Adapter keyed waiters & pinned revisions (`_inFlightKeyedWaiters`, `_pinnedRevisionsByKeyScope`)** | `RequestCellHttpAdapter` (`:444-446, :504-549, :640-647`) | Pre-execution retry calls `onPreExecutionRetry` (`:667-669`) which resets `executionActiveRequest.dispatchStarted = false` before retry; `_inFlightKeyedWaiters` entry removed in `finally` (`:721-727`). If all attempts fail pre-execution (`OVERLOADED`), `uncertainOutcome` remains `false`, so client retries under the same `Idempotency-Key` are never falsely blocked as `INVOCATION_AMBIGUOUS`. | Bounded by `_retentionWindowMs` (`24h`). |

### Item 8: Canonical Wake and Cleanup Paths

Every wake is event-driven (no polling loops); wait cancellation, execution stop, resource release, and effect settlement stay strictly separated:

| Trigger Event | Canonical Path | What It Does (Wait vs Execution vs Resource vs Effects) |
| --- | --- | --- |
| **In-flight slot finishes** | `WasiComponentCellRuntime.invoke` `finally` -> `releasePoolSlot` -> `handOffSlotOrIdle` | Releases slot resources (`waitingOnHostCall`, `clearCellBusy`, `releaseHostCall`, `resetEmitBufferHeader`), then immediately wakes highest-priority eligible waiter (`POOL_DESCENDANT > NESTED_EXTERNAL > UNRELATED`) or starts idle TTL / evicts under pressure. Never touches committed effects. |
| **Starting worker posts `READY`** | `spawnScaleUpSlot` `.then()` -> `pool.slots.push(slot)` -> `handOffSlotOrIdle` | If pool stopped/draining/stale-gen, terminates worker immediately (`terminateCellState`); otherwise adds slot and wakes highest-priority eligible waiter. |
| **Slot enters blocking host call** | Worker `HOST_CALL_MESSAGE.REQUEST` -> `handlePoolHostCallRequest` | Marks `waitingOnHostCall = true` under `hostCallSeq`. If waiters exist (for Request Cell: any waiter; for Call Cell: any `canUseReserve` waiter), calls `spawnScaleUpSlot`. On Call Cell, if all slots are now parent-held, `startingSlots.size === 0`, and scale-up declined, immediately rejects deadlocked `POOL_DESCENDANT` waiters with the truthful decline reason. |
| **Queued waiter deadline / `AbortSignal` / `cancelInvocation`** | `enqueueSlotWaiter` timer or `waiter.onAbort` | **Cancels wait only:** removes waiter from `pool.waiters`, clears handles, notifies `onPreExecutionAbortSettled`, rejects pre-execution (`invoked: false`, `safeToRetry: true`). Zero worker termination, zero replica impact, zero guest execution. |
| **Post-entry `cancelInvocation` / `AbortSignal`** | `raceWithInvocationSignal` + `createInvocationSignalWatcher` -> `handlePoolSlotFault` | **Stops execution:** marks invocation `AMBIGUOUS` (`invoked: true`, `safeToRetry: false`), retires host-call responder, releases emit buffer, terminates ONLY that faulted slot worker, respawns warm slot if below `minWarmSlots`, preserves replica state. Committed effects are NOT rolled back. |
| **Replica `stop()` / `REMOVE_REPLICA`** | `unpublishAndStopDriver` -> `beginPoolDrain` -> `REMOVING` -> `_removeEndpoint` -> `waitForEntryDrain` -> `terminatePoolEntry` | Rejects all queued waiters pre-execution (`DRAINING` -> `TARGET_STALE`, `invoked: false`), aborts unready starting slots, lets active busy slots finish within stretched drain bound, wakes drain waiter on last `releasePoolSlot` / `handlePoolSlotFault` (`notifyEntryDrainProgress`), then terminates remaining idle/timed-out workers. |
| **Extra slot idle expiry** | `scheduleSlotIdleTimer` -> `removePoolSlot` + `terminateCellState` | Evicts extra idle slots above `minWarmSlots` after `slotIdleTtlMs` (30 s); no effect on busy slots or durable rows. |

---

## 3. Verification-Template Coverage (`admission-gating`, `concurrency-serialization`, `owner-interaction`)

- **Admission / Gating (`admission-gating.md`):**
  1. *Precheck predicts enforcement:* `assertPoolAcquirable`, `spawnScaleUpSlot`, and `handOffSlotOrIdle` consult the exact same live pool state (`slots`, `startingSlots`, `waiters`, `draining`, `stopped`, `serviceGeneration`, `pressureTracker.isMemoryPressured()`). No cached precheck snapshot exists.
  2. *Transient vs terminal classification:* Capacity/overload/memory-pressure/drain/stale-gen refusals are `RETRYABLE` (`invoked: false`); queue deadline and pre-execution cancel are `TERMINAL` (`invoked: false`, `safeToRetry: true`); post-entry cancel/drain-timeout are `AMBIGUOUS` (`invoked: true`, `safeToRetry: false`).
  3. *Governing budgets (unchanged):* `maxSlotsPerService=4`, `maxParentHoldExpansionSlots=4`, `maxQueueDepth=64`, `slotIdleTtlMs=30_000`, `wall_time_ms` / invocation `deadlineMs` (`DEFAULT_REQUEST_CELL_DEADLINE_MS=90_000`), `maxAggregateEmitBufferBytes=64 MiB` (`0.85` pressure ratio).
  4. *Reason-shape fidelity & message honesty:* Closed `PRE_EXECUTION_REASON` and `SCALE_UP_DECLINE_REASON` enums replace ad-hoc message checks; memory pressure (`W4b`) and generation staleness (`W4g`) name their actual blocker, never `"parent-hold reserve exhausted"`.
  5. *Progress after release:* `W2`, `W3`, `W4a`, `W6a`, `R1` prove queued and descendant arrivals commit once blockers clear, and pools scale back to `minWarmSlots` with zero leaked workers.
- **Concurrency / Serialization (`concurrency-serialization.md`):**
  1. *Actual serialization boundary:* All pool mutations (`acquirePoolSlotSync`, `handOffSlotOrIdle`, `releasePoolSlot`, `waiter.onAbort`, `handlePoolHostCallRequest`) execute synchronously on the Node.js event-loop turn with zero `await` between check and state transition.
  2. *TOCTOU across `await`s:* `_start` revalidates `isCurrentServiceGeneration` and `cells.get(serviceId) === existing && !existing.stopped && !existing.draining` after `await this.health(cell.serviceId)` (`W4g`); `WasmComponentDriver.invoke` revalidates `#requireInvocableCell` and `invocation.signal?.aborted` after `await resolveRuntimeAccessTables` (`F1`, `C1`).
  3. *Reentrancy from timers:* Waiter deadline timers check `if (waiter.settled) return;` before mutating `pool.waiters`; idle timers check `pool.stopped || pool.draining || pool.slots.length <= pool.minWarmSlots || slot.busy` before evicting.
  4. *Custody through uncertainty:* Post-entry cancellation (`C2`, H4) and drain timeout (`F2`) keep `invoked: true` and `safeToRetry: false` on the durable `wasm_operations` row so no replay can duplicate effects.
- **Owner Interaction (`owner-interaction.md`):**
  1. *Single semantic owner:* `wasi-component-cell-drain.js` owns pre-execution refusal typing and translation; `wasi-component-cell-slot-pool.js` owns admission, queueing, and priority handoff; `request-cell-invocation-owner.js` owns durable fence settlement; `CellDispatchAttemptOwner` owns ingress failover.
  2. *Paired invariants in the same witness suites:* `C1` (queued cancel -> `invoked: false`, `safeToRetry: true`) paired with `C2` (post-entry cancel -> `invoked: true`, `AMBIGUOUS`, `safeToRetry: false`); `W6a` (descendant progresses ahead of unrelated) paired with `W6b` + R4 (zero-reserve descendant still breaks cycle promptly); `W4a` (unrelated waits during memory pressure) paired with `W4b` (descendant refuses pre-execution naming memory pressure); `D1a` paired with `D1b`.

---

## 4. Evidence Plan, Witness Matrix & Follow-Up Registry Updates

### 4.1 Separate Claims: Safety, Progress, Resource Bounds

- **Safety:** No guest entry after refusal/cancel/deadline (`refusedGuestEntries: []`, `guestRanAfterCancel: false`); no `FAILED` replica projection or `FAILED`-terminal journal poisoning on pre-execution refusal (`W1`, `W1b`, `W2b`, `C1`, `D1b`); no started/ambiguous invocation downgraded to retryable (`C2`, `F2`, H4).
- **Progress under finite-failure assumptions:** When held calls finish within deadline (`W2`, `W3`, `W4a`, `R1`), or a second healthy replica exists (`W1b`), or parent-hold reserve capacity exists for a descendant (`W6a`, R4), admitted work commits without operator intervention.
- **Resource bounds:** `maxObservedSlots <= maxSlotsPerService + maxParentHoldExpansionSlots` (`W2`, `W6a`, `R1`), `waiters.length <= maxQueueDepth` (`W1`, `W2b`, `W5a`), `waitersAfterDeadline === 0`, `waitersAfterCancel === 0`, `slotsAfterIdle === minWarmSlots`, `unownedLiveWorkers === 0` (`W4g`, `C1`, `R1`), `activeEmitBufferBytes === 0` (`R4`).

### 4.2 Mapping of Required Receipts (`quest.json`) to Witnesses

| `doneWhen.requiredReceipts` | Primary Witnesses (Phase-1 Status on `19a9f218d`) |
| --- | --- |
| `transition-record-approved` | This document (`evidence/transition-record.md`) + `subagent:8f2aebcf-c3ca-4033-bfaf-56ed02682cfd` APPROVE-WITH-CONDITIONS (B1-B5 adopted) |
| `pre-execution-refusal-typing` | `W1`, `W1b`, `W1c` (all-replicas-overloaded 429 + no retry on `invoked: true`), `W5a`, `W5b` |
| `request-cell-queues-not-refuses` | `W2` 1+1, `W2` production 4+4 / queue 64, `W2` queue bound & deadline |
| `admission-independent-of-spawn-timing` | `W3`, `W6a reserveStarting` vs `reserveTaken` |
| `call-cell-dependency-progress` | `W6a reserveTaken`, `W6a reserveStarting`, `W6a-burst` (queue eviction), `W6b` control, `W6c` (cross-pool `NESTED_EXTERNAL` mutual cycle), `W6d` (idle reserve wake on base fault), `scenario-b-native-nested-call-custody.test.js` R4 |
| `cancellation-deadline-drain-pressure` | `C1`, `C1b` (caller `AbortSignal` disconnect), `C2` control, `D1a` control, `D1b`, `W4a`, `W4b`, `W4g` (+ concurrent traffic during idempotent `start`), `W2` deadline, `W5b`, `runtime-graceful-drain-edge-contracts.test.js` F1-F6 |
| `repeated-overload-no-leaks` | `R1` (RED), `W4g` / `C1` unowned worker checks (RED), `wasi-component-cell-slot-pool.test.js` (GREEN) |
| `static-checks` | Phase 2/3: `npm run test:static` + `npm run audit:shards` + `npm run audit:impact-contracts` + `npm run audit:file-size` |
| `independent-final-review` | Phase 3 independent subagent verification (`solve.js note --verification ... --verdict approve`) |

### 4.3 `test/shards/` and Documentation Updates Required in Phase 2/3 (Not Edited in Phase 1)

1. Regenerate shard classifications after Phase 2 implementation (`npm run audit:shards`):
   - `test/shards/primary-classes.json` (`node scripts/generate-test-primary-classes.js`)
   - `test/shards/resource-classes.json` (`node scripts/generate-test-resource-classes.js`)
   - `test/shards/subsystem-classes.json` (`node scripts/generate-test-subsystem-classes.js`)
2. Register the cross-owner interaction in `test/shards/impact-contracts.json` (verified by `npm run audit:impact-contracts`):
   - Add a `cell-slot-pool-overload-admission` contract and `coupledPairs` entry pairing the slot-pool/drain/runtime owner endpoint (`wasi-component-cell-slot-pool.js`, `wasi-component-cell-slot-pool-admission.js` if extracted, `wasi-component-cell-drain.js`, `wasi-component-cell-runtime.js`, `wasi-component-cell-pressure-tracker.js`) with the invocation-fence/handler/ingress consumer endpoint (`service-runtime-lifecycle-operation-methods.js`, `request-cell-invocation-owner.js`, `wasm-component-driver.js`, `call-cell-driver-invoke.js`, `runtime-service-request-cell-handler.js`, `runtime-service-call-cell-handler.js`, `request-cell-http-adapter.js`, `cell-ingress-transport.js`), naming `wasi-component-cell-slot-pool-overload-admission.test.js`, `wasi-component-call-cell-slot-pool-admission.test.js`, `wasi-component-cell-slot-pool.test.js`, `runtime-graceful-drain-edge-contracts.test.js`, and `scenario-b-native-nested-call-custody.test.js` as witness tests.
3. Update `docs/execution-semantics.md` (within declared scope) to document slot-pool bounded queueing, typed pre-execution `OVERLOADED` (HTTP 429) / `TARGET_STALE` refusals, and pre-execution vs post-entry cancellation settlement.
4. If a sibling helper module (e.g., `src/runtime/wasi-component-cell-slot-pool-admission.js`) is extracted in Phase 2 to respect the 800-line cap on `wasi-component-cell-slot-pool.js` (currently 789 lines), refresh the source owner index via `node scripts/generate-source-owner-index.js`.

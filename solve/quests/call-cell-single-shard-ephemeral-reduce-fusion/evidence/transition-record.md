# Transition Record: Single-Shard Ephemeral Call Cell Reduce Fusion

- **Quest:** `call-cell-single-shard-ephemeral-reduce-fusion` (`class: fix`, epic `scenario-b-nested-query-scaleout`)
- **Sealed at / base commit:** `fc4642888459a988766f34e69a93b4c897648fc6` (worktree branch `work/w1-fused-reduce-20261211`)
- **Rule set:** `rule-set/1` revision 6 (`docs/steering/rule-set.json`)
- **Loaded instruction sources:** `AGENTS.md`, `docs/steering/rules.md`, `docs/steering/router.md`, `docs/steering/workflow-guidelines/solver-quests.md`, `docs/development/code-style.md`, `solve/epics/scenario-b-nested-query-scaleout.md`, and the quest's `quest.json`.

## 1. Decision and Bounded Claim

Every single-shard ephemeral nested Call Cell invocation (`Boolean(ephemeralToken) && batches.length === 1`) executes `reduce(partials, userArgumentsJson)` on the SAME already-held `WasiComponentCellRuntime` worker slot immediately after `run` completes and before `releasePoolSlot`, eliminating the redundant second RPC, second handler admission, second worker health PING, second slot acquisition, and single-node reduce funnel.

- **Separate acceptance claim boundary:** This quest proves the held-slot two-turn execution contract, wire verification, zero-fallback refusal, paged deferral/final-page fusion, budget/isolation enforcement, telemetry attribution, and P0-B replan / activation handover compatibility in deterministic unit and real compiled-WASM runtime witnesses. Cluster-wide benchmark latency gains belong to separate lab/GCP measurement runs.
- **Unchanged surfaces (R28/R29):** `src/diagnostics/call-cell-telemetry.js` (`schemaVersion: 1`), `src/runtime/wasi-component-cell-worker.js`, `wit/world.wit`, `src/service/request-cell-call-bridge.js`, and `examples/` remain untouched.

## 2. Contract-First 8-Item Transition Checklist

### 2.1 Producer and Consumer Symbols

- **New canonical contract owner:** `src/service/call-cell-fused-reduce-contract.js`
  - Exports `CALL_CELL_REDUCE_MODE` (`FUSED_SINGLE_SHARD`, `SEPARATE`), `CALL_CELL_FUSED_REDUCE_STATUS` (`COMPLETED`, `DEFERRED_NON_FINAL_PAGE`), `buildFusedReduceWireSpec`, `validateFusedReduceWireSpec`, `validateFusedReduceDeliveryOutcome`, `normalizeFusedComponentResult`, `prepareFusedReduceInputs`, `computeResolvedPartialsDigest`, `consumeVerifiedFusedReduceResult`.
- **New held-slot runtime turn owner:** `src/runtime/wasi-component-cell-fused-reduce.js`
  - Exports `invokeOnAcquiredSlot`, called from `WasiComponentCellRuntime.invoke` (`src/runtime/wasi-component-cell-runtime.js`) before `releasePoolSlot` (`executeHeldSlotFusedReduce` is private and validates Turn-2 `reduce` JSON via `normalizeFusedComponentResult` before returning).
  - Consumes `computeInvocationWallBudget` exported from `src/runtime/wasi-component-cell-slot-pool.js`, `acquireHeldCallEmitBuffer` / `heldEmitBuffer` reuse in `src/runtime/wasi-component-cell-pressure-tracker.js`, and `normalizeFusedComponentResult` from `src/service/call-cell-fused-reduce-contract.js`.
- **Caller eligibility and consumption (sole owner):** `CallCellInvoker._invokeWithTelemetry` (`src/service/call-cell-invoker.js`).
  - Eligibility: `isFusedSingleShard = Boolean(ephemeralToken) && batches.length === 1`. Keyed (`_admissionMeta`), unbridged direct calls (`ephemeralToken === null`), and multi-shard calls (`batches.length > 1`) stay strictly on `SEPARATE`.
  - Seeds ephemeral coordinator with `[1]` (`slotIds`) on `FUSED_SINGLE_SHARD` and `[...slotIds, reduceLeaseSlotId]` on `SEPARATE`.
  - Threads `fusedReduce` through `buildShardDispatchPayload` (`src/service/call-invoker-retry-policy.js`) so retries, activation handovers, and P0-B `PARTITION_FENCE` replans preserve it verbatim.
  - Verifies the returned fused reduce via `consumeVerifiedFusedReduceResult({fusedReduce, partials, shardReplicaId})`; never falls back to `_executeReducePhase`.
- **Transport adapter boundary:** `CallCellStatementAdapter` (`src/service/call-cell-statement-adapter.js`).
  - Serializes `payload.fusedReduce` when `fields.fusedReduce` is present.
  - Validates `delivery.fusedReduce` strictly in `mapProcessedDelivery` via `validateFusedReduceDeliveryOutcome`; missing/invalid or premature `DEFERRED_NON_FINAL_PAGE` when `pageMeta?.hasMore !== true` throws `INVALID_COMPONENT_RESULT` immediately.
  - Propagates optional string `reason` and `pagedCode` from `delivery.invocationOutcome` onto reconstructed `CallCellRoutingError` in `failureFromDelivery`.
- **Receiver handler and driver stack:**
  - `handleCallCellInvocation` (`src/node/runtime-service-call-cell-handler.js`) validates `payload.fusedReduce` during admission, returns `DEFERRED_NON_FINAL_PAGE` when `pageMeta?.hasMore === true`, passes fused reduce configuration into `serviceRuntimeLifecycle.invoke` when `!pageMeta?.hasMore`, preserves `componentResult` as the `run` outcome so caller paged validation runs unchanged, returns `response.fusedReduce`, and propagates optional string `reason` / `pagedCode` on `invocationOutcome`.
  - `invokeCallCell` (`src/runtime/call-cell-driver-invoke.js`) installs `prepareFusedReduce` on `invokeComponent` options, completes `completeCallCellBridgeInvocation(deps, invocationId, true)` AFTER `run` and BEFORE `reduce`, runs canonical partial admission + paged outcome validation (`parsePagedComponentOutcome` exported from `src/service/call-shard-paged-execution.js`) + unwrapped `userArgumentsJson`, and conserves `settledBridge = {delegationUsage, executionTrace}` onto `cause` in `catch` if `prepareFusedReduce` or fused `reduce` throws after `run` ran nested calls.
  - `wrapInvokeOrchestrationError` (`src/runtime/service-runtime-lifecycle-operation-methods.js`) passes `CallCellRoutingError` through alongside `RequestCellRoutingError`.
- **Receiver telemetry:** `src/diagnostics/call-cell-receiver-phase-telemetry.js` records both `receiverPhases.run` (stopping at `run` completion) and `receiverPhases.reduce` (`admissionMs: 0, healthMs: 0, inputReadMs: 0, invokeMs, totalMs, workerCpuMs, succeeded`).

### 2.2 Owner-Defined Shape

- Request wire spec (`payload.fusedReduce`): frozen `{mode: 'fused_single_shard', partialLimit?, partialByteLimit?, pagedLimits?}`.
- Response wire outcome (`response.fusedReduce` / `delivery.fusedReduce`):
  - Non-final paged turn (`pageMeta?.hasMore === true`): frozen `{status: 'deferred_non_final_page'}`.
  - Non-paged or final paged turn (`!pageMeta?.hasMore`): frozen `{status: 'completed', componentResult, inputPartialsDigest, replicaId}`.
- Canonical digest (`computeResolvedPartialsDigest(partials)`): SHA-256 hex digest of `encodeCanonicalPartialValue(partials.map(([groupKey, aggValue]) => ({aggValue, groupKey})))`.

### 2.3 Identity and Generation

- The held-slot fused reduce runs under the exact shard dispatch identity `<base>#slot-1`, pinned to the admitted `route.replicaId` and `route.bindingVersionId`.
- `fusedReduce.replicaId` names the exact executing replica; `consumeVerifiedFusedReduceResult` checks `fusedReduce.replicaId === shardReplicaId` (mismatch fails closed with `TARGET_STALE`, `invoked: true`).
- `fusedReduce.inputPartialsDigest` cryptographically binds the canonical ordered partial set admitted on the receiver to the canonical ordered partial set resolved by the caller's ephemeral reduce coordinator (mismatch fails closed with `REDUCE_INCOMPLETE` / `reason: DELIVERY_CONFLICT`, `invoked: true`).
- On P0-B `PARTITION_FENCE` replan or activation handover, `buildShardDispatchPayload` rebuilds the payload carrying the same `fusedReduce` spec for the new shard host; `shardReplicaId` and `fusedReduce.replicaId` both reflect the replica that actually executed.

### 2.4 Ordering

Strict causal sequence on the executing receiver for a fused single-shard turn (`!pageMeta?.hasMore`):
1. Handler admission (`assertCurrentCallCellTarget`, `health`, `assertPartitionFenceCurrent`, parameter validation, parameter fence).
2. Local shard batch or page read (`resolveRunInputBatch`).
3. Acquire pool slot once + acquire single `heldEmitBuffer` reservation once.
4. Worker Turn 1: `invokeComponent(exportName: 'run')` with `beforeComponentInvoke: assertCurrentTarget`, `bindingCallDelegate`, and `run` `callContext`.
5. `requireResultBudgets` and `writeEffects` for `run`; stop `receiverPhases.run` timing at `run` completion.
6. `completeCallCellBridgeInvocation(id, {throwOnUnfinished: true})` (fails closed on unfinished children before touching partials or entering `reduce`; captures `settledBridge` for failure conservation).
7. Canonical `run` outcome check (`normalizeCallComponentResult`, plus `parsePagedComponentOutcome` when `pageMeta` is present) and canonical partial admission (`normalizeEmittedPartialEntries` + `encodeCanonicalPartialValue` + `admitAndOrderContributions` with `partialLimit`/`partialByteLimit`), computing `inputPartialsDigest` and encoding `reduce` args with unwrapped `userArgumentsJson`.
8. Worker Turn 2 (even when `partials` is `[]`): `invokeComponent(exportName: 'reduce')` on the SAME held slot with `bindingCallDelegate: undefined`, `beforeComponentInvoke: undefined` (never setting `preInvokeState.refused`), `callContext: {emitBudget: 0, nestedCallBudget: 0, onCallBounded: false}`, `heldEmitBuffer` reuse (header reset, zero extra allocation/pressure check), independent `wall_time_ms` clamped by `options.deadlineMs` updating `state.activeDeadlineMs`, independent `input_bytes`, `cpu_time_ms` from `state.lastKnownCpuUsage`, `output_bytes`, and `context_bytes`.
9. Release `heldEmitBuffer` once, then `releasePoolSlot` once.
10. Caller runs `publishPartial(1)` -> `resolveCompletePartialSet([1])` -> `consumeVerifiedFusedReduceResult` -> `publishFinalSnapshot`.

### 2.5 Absent Versus Unavailable

- Absent `payload.fusedReduce` selects `SEPARATE` mode explicitly; malformed `payload.fusedReduce` or `fusedReduce` on `exportName === 'reduce'` fails closed with `INVALID_ARGUMENTS` (`invoked: false`).
- When `fields.fusedReduce` was sent, absent/malformed `delivery.fusedReduce` or `DEFERRED_NON_FINAL_PAGE` when `pageMeta?.hasMore !== true` fails closed immediately with `INVALID_COMPONENT_RESULT` (`invoked: true`); zero fallback to `_executeReducePhase`.
- Pre-reduce failures (`UNFINISHED_CHILD_WORK`, invalid partial -> `INVALID_COMPONENT_RESULT`, `PARTIAL_UNBOUNDED` -> `REDUCE_INCOMPLETE` + `reason: 'partial_unbounded'`, bad `stateSchema` -> `INVALID_COMPONENT_RESULT`/`BATCH_BOUND_EXCEEDED` + `pagedCode`) refuse before guest `reduce` runs and propagate typed `reason`/`pagedCode` + conserved `delegationUsage`/`executionTrace` with `invoked: true`.
- Guest `reduce` calling `callBounded` fails closed with `undeclared-capability`; calling `emit` fails closed with `budget-exhausted`.

### 2.6 Durable Commit

- Single-shard ephemeral nested calls intentionally execute zero durable SQL writes; replay custody belongs to the enclosing parent Request Cell / Call Cell (unchanged from `call-cell-ephemeral-reduce-store.js`).
- The in-memory ephemeral `reduceCoordinator` lifecycle (`seedInvocation([1])` -> `acquireReduceLease(1)` -> `publishPartial(1)` -> `resolveCompletePartialSet([1])` -> `publishFinalSnapshot`) stays intact, preserving `maxEntries` occupancy bounds, `bytesEmittedAsPartials`, `maxTotalPartialBytes`, and `witness` accounting.
- Keyed direct calls (`_admissionMeta`) and unbridged direct calls stay strictly on `SEPARATE` with their existing durable commit semantics unchanged.

### 2.7 Retained Obligations

- **Held worker slot and `heldEmitBuffer`:** Acquired once before Turn 1, held across `prepareFusedReduce` and Turn 2, and released unconditionally in `finally` blocks (`releaseHeldEmitBuffer` then `releasePoolSlot`).
- **Pre-reduce and malformed-result host validation errors:** Carry `invoked: true` and `preserveReplicaState: true` because the worker slot remained healthy; the slot returns cleanly to the pool without killing the worker or projecting replica `FAILED`.
- **Nested bridge delegation usage and trace:** Captured into `settledBridge` immediately upon `completeCallCellBridgeInvocation` after Turn 1 and conserved onto `cause` if `prepareFusedReduce` or Turn 2 fails (including malformed Turn-2 `reduce` JSON), and retained in `handleCallCellInvocation` if post-invoke response validation throws, so parent reservation accounting never loses spent calls or bytes.
- **Paged attempt progress:** On paged single-shard calls, caller `executePagedShardSlot` still validates `delivery.componentResult` (the `run` outcome), commits page progress, and discards the attempt on failure.

### 2.8 Canonical Wake and Cleanup

- No new timers, queues, or background loops are introduced.
- Caller `AbortSignal` and absolute `options.deadlineMs` govern both Turn 1 and Turn 2; aborting during Turn 2 cancels the worker race, triggers slot fault teardown (`handlePoolSlotFault`), releases `heldEmitBuffer` (idempotent), clears `activeInvocationAbort`, and releases the slot.
- `state.activeDeadlineMs` is refreshed for Turn 2's clamped wall budget so concurrent health probes observe accurate busy-within-deadline state.
- `finishCallCellReceiverPhases` runs in `handleCallCellInvocation`'s `finally`, emitting `run` (stopped at `run` completion) and, when Turn 2 entered, `reduce` (`admissionMs: 0, healthMs: 0, inputReadMs: 0, invokeMs, totalMs, workerCpuMs, succeeded`).

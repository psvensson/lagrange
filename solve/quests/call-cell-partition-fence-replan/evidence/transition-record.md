# Transition Record: Call Cell partition-fence refusal re-plan

- **Quest:** `call-cell-partition-fence-replan` (`class: fix`, epic `scenario-b-nested-query-scaleout`)
- **Sealed at / source baseline:** `19a9f218d21289edd0a51914a680f2c419dd2eb5` (worktree branch `work/p0b-partition-fence-replan-20261211`; no production change in phase 1)
- **Rule set:** `rule-set/1` revision 5 (`docs/steering/rule-set.json`)
- **Loaded instruction sources:** `AGENTS.md`, `docs/steering/rules.md`, `docs/steering/router.md`, `docs/steering/workflow-guidelines/solver-quests.md` (contract-first checklist), `docs/development/verification-templates/design-note-template.md`, `test/guidelines/INDEX.md` + `fixtures.md` + `harness.md`, `architecture/contracts/authority-and-recovery.md`, `docs/execution-semantics.md`, the quest's `quest.json`, `log.ndjson` and `evidence/r5-node07-route-investigation.md`.
- **Status:** phase 2 implemented under approved design review (`subagent:6e5a3edd-3fa3-4a09-a48e-7d6e6dab3acf`, rulings D1-D6 and conditions C1-C5); awaiting independent final review.

## 1. Claim, defect, owner path and counterexample

- **Bounded repair claim:** A Call Cell shard dispatch refused before guest execution with `TARGET_STALE` `staleKind: PARTITION_FENCE` (leader-only move at equal partition epoch) is re-planned once inside the Call Cell invoker from the dispatcher's own canonical routing view within the caller deadline, abort signal, and topology retry budget, instead of surfacing `call_cell_target_stale` -> `target_unavailable` -> 503.
- **Claim boundary (separate acceptance claims):** This bounded repair proves the invoker-owner re-plan and its refusal-safety controls in deterministic multi-node integration and unit proofs. It does **not** by itself certify r5 lab/GCP recovery, cluster-wide CDC convergence latency, or full release acceptance.
- **Observed vs source analysis vs hypothesis:**
  - *Observed (first failing artifacts):* GCP r5 `raw-observations.ndjson` (`r002 measurement:3:5` HTTP 503 `request_cell_route_unavailable`), n06 log `lagrange-node-f9ebafba9591.log` L6182 (`call_cell_target_stale` `host=n05 fenceHost=n01 node=n01 state=NORMAL ver=16/16 fenceVer=16/16`, `invoked=false`; retained in `evidence/r5-node07-route-investigation.md`), and the 4 red Phase-1 witnesses on `19a9f218d` (§6).
  - *Source/contract analysis:* `docs/execution-semantics.md` and `CALL_CELL_STALE_KIND` require outer re-resolution of `PARTITION_FENCE`, while `call-cell-invoker.js` / `call-invoker-retry-policy.js` never re-plan it.
  - *Remaining hypothesis (out of scope, routed R17):* Why n06's CDC view lagged Raft by >2 s under n01 stall / n07 metadata degradation (belongs to the topology-convergence / warm-latency tracks).
- **Next discriminating check:** Independent design review of this record (including D1-D6), followed by Phase-2 implementation turning all 4 witnesses green while keeping all controls green.

r5 r002 `measurement:3:5`: the request Cell on n06 called the shard Binding; the Call Cell invoker on n06 planned its one shard (`..._p_1e4240e9_left`, epoch 16/16, NORMAL) onto n01 using n06's canonical view. Raft leadership had already moved to n05. n01 refused before guest entry; nothing re-planned; the client received 503 `request_cell_route_unavailable`. n06's CDC catch-up hydration completed 598 ms after the refusal.

Owner path (verified at the sealed head):

| Step | Symbol | Location |
| --- | --- | --- |
| Plan once, per shard | `CallCellInvoker._planInvocationShards` -> `partitionTopology.resolveShardHost(table, partitionId)` | `src/service/call-cell-invoker.js:512-547`, `src/service/call-partition-topology.js:76-116` |
| Planning retry (ROUTE_UNAVAILABLE only, whole plan, before seeding) | `planInvocationShardsWithRetry` / `runShardPlanningAttempt` | `src/service/call-invoker-retry-policy.js:675-710` |
| Seed coordination (slot set is fixed here) | `reduceCoordinator.seedInvocation(invocationId, [...slotIds, reduceLeaseSlotId])` | `src/service/call-cell-invoker.js:666` |
| Bounded dispatch, per-host admission key = planned `hostTopology.hostNodeId` | `runBoundedShardDispatch` | `src/service/call-cell-invoker.js:674-702` |
| Per-slot dispatch loop; payload (fence) built ONCE before the loop | `dispatchShardRunWithRetry`, `buildShardDispatchPayload` (`partitionFence: hostTopology`) | `src/service/call-invoker-retry-policy.js:443-480`, `:244-266` |
| Failure handling (ROUTE_UNAVAILABLE 250 ms x 5; REPLICA stale 50 ms x 10; HOST_CELL activation) | `handleShardDispatchFailure` | `src/service/call-invoker-retry-policy.js:380-406` |
| Adapter attempt owner refuses any TARGET_STALE when a `partitionFence` is present or `staleKind !== REPLICA` | `CallCellStatementAdapter.invoke` `canRetry` | `src/service/call-cell-statement-adapter.js:384-426` |
| Receiver refusal, before `invocationStarted = true` (:765) | `assertPartitionFenceCurrent` (:707) -> `partitionFenceIsStale` | `src/node/runtime-service-call-cell-handler.js:707`, `src/node/runtime-service-call-cell-fence.js:67-104` |
| Bridge mapping | `translateDelegatedFailure` -> `target_unavailable`, `retrySafe` from `publicCallOutcomeOf` | `src/service/request-cell-call-bridge.js:475-485` |

The contract comment on `CALL_CELL_STALE_KIND` (`src/service/call-cell-routing-contract.js:14-21`) already says PARTITION_FENCE "requires an outer re-plan (never mid-slot retry)", and `docs/execution-semantics.md` says a stale target detected before guest execution "may be re-resolved within the retry budget" and that Target stale is "Retryable after re-resolution". No owner implements that re-plan: the adapter correctly refuses to retry the same fence, and the invoker treats PARTITION_FENCE as terminal. This is a local repair under an unchanged contract (R04: the missing consequence of an owned refusal), not a new contract.

The refusal evidence the receiver already returns is sufficient: `code = TARGET_STALE`, `classification = RETRYABLE`, `staleKind = PARTITION_FENCE`, `invoked = false`, and no `executionTrace` because `invocationStarted` is still false. The receiver handler needs no change. The only receiver-side view of the new leader is the diagnostic text (`host=<receiver view> fenceHost=...`), which the re-plan must not consume.

## 2. Decision (approved with rulings D1-D6 and conditions C1-C5)

A PARTITION_FENCE refusal of a shard dispatch is followed by **one bounded per-slot re-plan** inside the existing per-slot dispatch loop (`dispatchShardRunWithRetry` -> `handleShardDispatchFailure` in `src/service/call-invoker-retry-policy.js` -> `tryReplanPartitionFenceShard` in `src/service/call-invoker-partition-fence-replan.js`). The loop re-resolves the slot's host with the same `partitionTopology.resolveShardHost(tableName, partitionId)` the planner used (the dispatcher's own canonical view; R03, R11). It performs an immediate **poll-0 check** before the first sleep, then waits on the existing topology cadence (`CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT`, 250 ms x 5), bounded by the caller deadline, the unchanged slot `activationDeadline`, the abort signal and `!executionEvidence.failed`. It re-dispatches the same slot once, replacing `request.shard.hostTopology = nextTopology` (never mutating the frozen fence object), rebuilding `payload = buildShardDispatchPayload(...)`, resetting `loopState.publishedActivationLease = false` and `loopState.nextLeaseRefreshAtMs = Number.NEGATIVE_INFINITY` (so a cold re-planned host publishes an activation lease immediately instead of spinning), keeping `loopState.activationDeadline` unchanged (R13), and incrementing `loopState.partitionFenceReplans += 1`, **only if** all of the following hold:

1. `callFailureProvesNoExecution(error)`, `classification === RETRYABLE`, `staleKind === PARTITION_FENCE` (`isShardFailurePreExecutionRetryable`);
2. the slot is not a mid-shard page (`!(Number.isInteger(pageIndex) && pageIndex > 0)` and `!request.pageRequest?.readViewId`);
3. the re-resolved fence has non-empty `hostNodeId`, matching `partitionId`, `NORMAL` state (when present), finite equal `partitionVersion` and `activePartitionVersion` matching the refused fence (`candidateVer === refusedVer && candidateActiveVer === refusedActiveVer && candidateVer === candidateActiveVer`), and a different `hostNodeId` (a leader-only move);
4. no re-plan has been spent on this slot yet (`loopState.partitionFenceReplans < 1`: first attempt plus at most one re-plan).

When the re-resolved fence is unchanged, or `resolveShardHost` throws `CallCellRoutingError` `ROUTE_UNAVAILABLE` (no canonical leader yet), the loop verifies `deps.now() + retryIntervalMs <= loopState.activationDeadline` and sleeps one interval (`sleepAbortable`), checking `if (executionEvidence?.failed) throw error` and `assertNotExpiredOrAborted` immediately after every sleep. It never re-sends an identical fence. When `resolveShardHost` throws `CallCellRoutingError` `TARGET_STALE` (not visible for routing) or the candidate state/epoch/partitionId mismatches, the loop stops immediately and surfaces the original refusal; any unexpected non-routing error from `resolveShardHost` is rethrown (R11, zero silent catch). When the wait budget is spent, the loop emits `reportWaitBoundSpent` (`subject: request.shard.partitionId`) and surfaces the original refusal. The adapter, the reduce phase and the receiver fence stay fail-fast or fail-closed exactly as today.

## 3. Contract-first checklist

### 3.1 Producer and consumer symbols
- **Producer of the refusal:** `assertPartitionFenceCurrent` (`src/node/runtime-service-call-cell-fence.js:88-104`) via `buildInvocationFailure` in `src/node/runtime-service-call-cell-handler.js:741-748`. Unchanged.
- **Transport of the refusal:** `CallCellStatementAdapter` `failureFromDelivery` (`src/service/call-cell-statement-adapter.js:200-229`) builds a `CallCellRoutingError` with `staleKind` (only `PARTITION_FENCE` and `REPLICA` survive `resolveOutcomeStaleKind`), `invoked` and `invocationExecutionStarted`. Unchanged.
- **Consumer (implemented consequence):** `handleShardDispatchFailure` calls `tryReplanPartitionFenceShard` (`src/service/call-invoker-partition-fence-replan.js`, extracted to keep `call-invoker-retry-policy.js` under the 800-line source threshold), ordered after the ROUTE_UNAVAILABLE and REPLICA steps (the error kinds are disjoint) and before HOST_CELL activation. `dispatchShardRunWithRetry` (sole production caller: `CallCellInvoker._dispatchShardRun`, `src/service/call-cell-invoker.js:298-310`) receives `partitionTopology` through its existing `deps` object (validated at `call-cell-invoker.js:188`, stored on `this._partitionTopology` at `:202`) plus the slot's `tableName` (already on `batches[i].tableName`, `:534`). When `handleShardDispatchFailure` returns `true`, `dispatchShardRunWithRetry` rebuilds `payload = buildShardDispatchPayload(...)`. Consumed constants/surfaces: `CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT` (`call-invoker-retry-policy.js:48-51`), `activationWaitMs` (`call-cell-invoker.js:99-102, 214-215`), `reportWaitBoundSpent` (`src/logging/wait-bound-spent.js`), `SystemTableCache` (`TABLES.TABLES`, `TABLES.PARTITIONS`, `TABLES.SERVICES`).
- **Production caller census of `CallCellInvoker`:** assembled solely by `attachCallCellInvoker` (`src/bootstrap/shared/call-cell-invocation-setup.js:204-315`, called from `startup-sql-runtime-handoff.js:156`); invoked by exactly two production callers: `ServiceLifecycleCommandOwner` (`src/service/service-lifecycle-command-owner.js:435`, direct unkeyed/keyed `CALL BINDING`) and `createRequestCellCallBridge` (`src/service/request-cell-call-bridge.js:558`, HTTP request Cell and nested Call Cell `callBinding`/`fanOut`). Impact contract: `test/shards/impact-contracts.json:931-938`.
- **Affected callers that read the slot host and must read the re-planned host:** `buildShardDispatchPayload` (`hostNodeId`, `partitionFence`); `canRetryHostCellActivation` / `waitActivationLeaseOrThrow` (lease host = `request.shard.hostTopology.hostNodeId`); `tryRetryReplicaStaleShard` (same); `renewActivationLeaseOnHealthyHit`; the paged `dispatchPage` (`call-cell-invoker.js:344-379` spreads `request` per page); custody `collectExecutedShardTopology(batches)` (`call-nested-invocation-custody.js:428-444`); `attachAggregatedChildExecutionTrace` (`src/service/request-cell-fanout-contract.js:711-746`, `batches[0].hostTopology.hostNodeId` fallback).
- **Census of existing re-resolution mechanisms (none reused as a second algorithm):** planner `resolveShardHost` (`src/service/call-partition-topology.js:76-116`, reused); `refreshPublishedLeaderForRead` (`src/query/query-executor-partition-failure.js:313-335`) -> `queryExecutor.refreshRoutingMetadataOverlay` (`src/query/query-executor-write-retry-routing.js:406`) -> `sqlQueryEngine.refreshAuthoritativeRoutingOverlay({requireAuthoritativeOwnerRpc: true})` (`src/query/sql-query-engine-routing-metadata-methods.js:741`) on the SQL read path, an active trigger. It is not proposed here; see Open decision D3.

### 3.2 Owner-defined shape
- The fence is the frozen object `resolveShardHost` returns: `{activePartitionVersion, hostNodeId, partitionId, partitionReplicaId, partitionState, partitionVersion}` (`call-partition-topology.js`). The re-plan carries this owner shape unchanged; it never constructs a fence by hand.
- The refusal is the existing `CallCellRoutingError` (code, classification, staleKind, invoked, invocationExecutionStarted). No new error code, no new stale kind, no structured "current leader" field.
- **Slot-scoped current topology.** Phase 2 introduces one slot-scoped value, the topology the slot is currently dispatched under. It starts as the planned `hostTopology`, the re-plan replaces it, and every consumer in 3.1 reads it. It must not be a hand-copied shape: it holds the owner object returned by `resolveShardHost`.

### 3.3 Identity and generation
- **Subject & operation:** one shard slot of one invocation: `(tenantId, principal, baseInvocationId, slotId, partitionId)` where principal/tenant come from frozen `securityContext`, binding version/generation from `resolution.bindingVersionId`/`resolution.generation`, and content identity from `(argumentsJson, parameters, parametersDigest, intentDigest)`. Wire identity `createCallSlotInvocationId(base, slotId)` = `<base>#slot-N` is **unchanged** on re-dispatch, as are `slotId`, `bindingVersionId`, `argumentsJson`, `parameters` and `parametersDigest`. The handler parameter fence (`acquireHandlerInvocationParameterFence`, keyed by tenant plus base invocation id) on n05 therefore sees the same identity and parameters; n01 never reached it (the fence check at :707 precedes the parameter fence at :716).
- **Generation & mid-operation anchor changes:**
  - `partitionVersion` and `activePartitionVersion` (partition-set epoch) are the routing epoch; they must be equal between the refused and the re-planned fence. If the epoch or partition state (`NORMAL`) changes mid-operation, re-plan stops immediately and surfaces a typed retry-safe refusal (no per-slot re-plan across epochs).
  - `hostNodeId` is the canonical leader identity at that epoch from the dispatcher's own `getCanonicalPartitionLeaderRoutingState` (`src/query/query-executor-partition-service-resolution.js:537` -> `resolveCanonicalPartitionLeaderObservation`, `src/query/canonical-leader-routing.js:230-293`), which derives `canonicalLeaderNodeId` strictly from `OWNER_CONFIRMED` (`partitions.leader_node_id`) or local `RETAINED_RUNTIME` (never from `raft_role` service rows; absent owner metadata yields `null` -> `ROUTE_UNAVAILABLE`, matching `src/service/call-partition-topology.js:8-9`). A leader-only change at equal epoch triggers the single per-slot re-plan.
  - Binding version/generation stays pinned to `resolution.bindingVersionId`; if the Binding changes mid-operation, the receiver refuses `TARGET_STALE` (`staleKind: REPLICA` or untagged), never re-planned by this path.
  - The Raft term is not on the fence and is not invented. A read version (paged `readViewId`) is separate and only exists from page 0's successful read onward (`pageIndex > 0` stays fail-fast).
- **Hint exclusion:** the refusing node's `host=` diagnostic is never parsed. The witness "re-plan consumes the dispatcher's view, never the receiver hint" proves this: the refusal names 05, the dispatcher converges to 07, and the shard must run on 07 with 05 never contacted.

### 3.4 Ordering
- Sequence per slot: dispatch(F0) -> refusal(PARTITION_FENCE, invoked=false) -> [sleep interval -> re-resolve F1 from the dispatcher view]* -> F1.hostNodeId != F0.hostNodeId at equal epoch -> dispatch(F1) once -> processed | any failure through the existing handlers (HOST_CELL activation on F1's host, REPLICA retry on F1's host, or surfaced).
- The dispatcher view is a **local view**: the dispatcher's SystemTableCache plus engine overlay. The receiver re-checks the fence against its own local view. The pair forms a per-owner freshness fence at the receiver, not a consistent cut. The re-plan only needs the dispatcher view to advance monotonically: SystemTableCache upserts are ordered by `updated_at_hlc`/`updated_at`. A receiver that is behind the dispatcher refuses F1 too, and the slot then surfaces a typed failure (see D2).
- Siblings are independent. Shard slots run concurrently; a sibling that already published its partial is untouched. `executionEvidence.failed` (any sibling failed) stops the re-plan, as it stops activation today. `executionEvidence.started` (a sibling ran) does **not** stop it: the refused slot provably never ran, the same rule as the HOST_CELL and REPLICA paths.

### 3.5 Absent versus unavailable
- No canonical leader in the dispatcher's view: `resolveShardHost` throws ROUTE_UNAVAILABLE (RETRYABLE), the transitional "unavailable", so the loop keeps waiting within budget.
- Partition row missing, not NORMAL, or version not equal to active: TARGET_STALE "not visible for routing" (untagged). The epoch or state moved, so the loop stops and surfaces the refusal. A per-slot re-plan cannot change the shard set.
- No silent fallback. No default host, no hint host, no retry of the identical fence, no guess at "the other cohort member".

### 3.6 Durable commit
- Nothing becomes durable on a refusal. The refusal precedes the receiver's parameter fence, read view and guest entry. The invoker publishes the slot's partial (`_publishShardPartials` -> `reduceCoordinator.publishPartial`) only after a processed delivery, so the slot gains exactly one partial, from the node that executed. The authoritative point is unchanged: the per-slot `publishPartial` row, then `publishFinalSnapshot`.
- Direct or keyed calls: `call-direct-invocation-replay.js` records the invocation outcome after the whole invocation settles (`recordCompleted` / `recordFailure`). A re-planned success records COMPLETED. A spent budget records RETRYABLE_FAILED (no execution, retryable), so a keyed caller retry is `RETRY_PINNED`. No change.

### 3.7 Retained obligations
- **Shard admission key:** the slot was admitted under the planned host's key (`maxInFlightPerKey`, `runBoundedShardDispatch`). The re-dispatch to the new host runs inside the same admitted task and does not take the new host's key. This is a throughput policy, not safety; the receiver's slot pool and in-flight governor still bound real concurrency. It is recorded here as an accepted interaction; re-admission would change the dispatch pool, which is outside scope.
- **Delegation lease** (`delegationPool.acquireForShard`) is held across the wait and re-dispatch and released once in `_runShardSlot`'s `finally`, unchanged.
- **Activation lease:** only published after a HOST_CELL_UNAVAILABLE on the re-planned host. It names the re-planned host, never the refusing node (asserted by the activation witness).
- **Custody:** `childExecutingNodes` currently reports the **planned** hosts (also on the failure path). After a re-plan, custody must name the node that executed. The two-shard witness asserts `[05, 07]`.
- **Coordination slots:** unchanged. Same slot set, same reduce lease slot, no reseed.

### 3.8 Canonical wake and cleanup
- **Wake:** a bounded poll of `resolveShardHost` on the existing topology cadence (`sleepAbortable(250 ms)`, at most 5 waits). This uses no listener registration, so there is nothing to deregister, and it covers both cache upserts and engine routing overlay changes; overlay changes bypass `SystemTableCache` listeners. Event-driven wake via `SystemTableCache.onCacheApplyChange` would cut latency from at most one interval to about zero, but it adds a listener lifecycle per waiting slot and still misses overlay updates (D4).
- **Cancel vs stop vs release vs settle:**
  - Abort or deadline cancels the wait: `sleepAbortable` rejects with DEADLINE_EXHAUSTED, and `assertNotExpiredOrAborted` runs after every wait.
  - No guest execution exists to stop; the slot simply fails.
  - Delegation and parameter-fence resources are released in the existing `finally` blocks.
  - Nothing was committed by the refused attempt.

### 3.9 Cached views and typed failure-edge summary
- **Cached/local views touched:**
  1. *Dispatcher `SystemTableCache` + `SQLQueryEngine` routing overlay:* authoritative source is replicated `tables`/`partitions`/`services` system tables; invalidated monotonically by `updated_at`/`updated_at_hlc` CDC upserts (and `isAuthoritativeOverlayOutdated` for overlay entries). Stale read dispatches F0 -> receiver refuses `PARTITION_FENCE` pre-exec. Recovery polls `resolveShardHost` inside one bounded slot wait; stale observations cannot resurrect a closed invocation (bounded by slot lifetime, deadline and abort signal) and fresh CDC upserts overwrite stale rows rather than being vetoed.
  2. *Receiver `SystemTableCache` + local leader projection:* authoritative source is local partition Raft observation + CDC; if behind the dispatcher on F1, receiver refuses F1 and the slot surfaces a bounded typed retry-safe failure (D2).
  3. *`CallBindingRouteResolver` cache read:* authoritative source is `service_bindings`/`service_definitions`/`services`; missing ready Cell on re-planned host yields `HOST_CELL_UNAVAILABLE` -> activation lease on the re-planned host; stale removing replica yields `REPLICA` stale -> 50 ms x 10 retry on the re-planned host.
- **Typed failure edges & retained obligations:**
  - *Absent/uninitialized leader in dispatcher view during wait* -> `resolveShardHost` throws `ROUTE_UNAVAILABLE` (RETRYABLE) -> keep polling within 5 x 250 ms budget; if exhausted, surface original `TARGET_STALE` (`PARTITION_FENCE`, `retrySafe: true`).
  - *Unchanged dispatcher view across all 5 polls* -> never re-dispatch identical fence; surface original `TARGET_STALE` (`PARTITION_FENCE`, `retrySafe: true`); delegation & parameter fence released by invoker `finally`.
  - *Leader-only move at equal epoch* -> rebuild payload with F1, re-dispatch once under same `<base>#slot-N`; on success publish partial once; custody records executing node.
  - *Epoch or state change (`SPLITTING`, superseded parent, or same id at new epoch)* -> stop immediately; surface original `TARGET_STALE` (`retrySafe: true` if single-shard / no sibling ran).
  - *Lost answer / `invoked=true` / `AMBIGUOUS`* -> `callFailureProvesNoExecution` is false -> zero re-plan; surface `outcome_uncertain` (`retrySafe: false`).
  - *Sibling already started vs sibling failed* -> sibling started does NOT block re-plan of an unexecuted refused slot (if re-plan later fails, `recordInvocationExecutionStarted` marks surfaced failure `outcome_uncertain`); sibling failed (`executionEvidence.failed`) cancels re-plan immediately.
  - *Deadline expiry or caller abort during wait* -> `sleepAbortable` / `assertNotExpiredOrAborted` terminates wait (`DEADLINE_EXHAUSTED` or original `TARGET_STALE`, `callFailureProvesNoExecution === true`), zero re-dispatch; invoker `finally` releases delegation lease and parameter fence; no partial committed; for keyed direct calls, `DirectCallReplayCoordinator.recordFailure` records `RETRYABLE_FAILED` (or no row if unseeded) and `clearInFlight` clears in-flight map; restart/already-satisfied keyed calls replay `COMPLETED` via `DirectCallReplayCoordinator.inspectExisting` without entering dispatch.

## 4. Specific questions

### 4.1 Where the outer re-plan lives (one algorithm)
In the per-slot dispatch loop of the one invocation owner (`dispatchShardRunWithRetry`/`handleShardDispatchFailure`), reusing the planner's own `resolveShardHost`. It is "outer" relative to the adapter's attempt owner, which keeps refusing to retry a fenced dispatch (mid-slot retry of the same fence). It is the slot-level counterpart of the planning ROUTE_UNAVAILABLE retry, not a second planner.
- **ROUTE_UNAVAILABLE planning retry** (`planInvocationShardsWithRetry`): re-runs the whole plan before seeding; there is no slot set yet. The re-plan shares its cadence constants and its re-resolution function.
- **ROUTE_UNAVAILABLE dispatch retry** (`tryRetryRouteUnavailableShard`): re-sends the same payload; the Call Cell replica route is re-resolved inside the adapter. It refuses once any sibling started. The PARTITION_FENCE re-plan does not share that sibling rule, for the reason in 3.4.
- **REPLICA stale retry** (`tryRetryReplicaStaleShard`): unchanged. It re-sends the same fence to the same host after a short backoff so that CDC delivers REMOVING; the fence never changes on that path. The REPLICA control is the existing unit suite (section 6).

### 4.2 What is re-resolved and how the invoker waits
Only the refused slot's host topology, from the dispatcher's own canonical view via `resolveShardHost`. The binding route, the shard plan, the batch and the parameters are not re-resolved. The wait is the bounded poll in 3.8, limited to min(caller deadline, slot start + `activationWaitMs`), the abort signal, `!executionEvidence.failed`, and 5 polls of 250 ms. Any change other than a leader-only move at the same epoch ends the wait.

### 4.3 Multi-shard semantics
- Only the refused slot is re-planned. Slots that already executed keep their published partials; the partial set and the reduce slot set are unchanged. The two-shard witness requires the sibling to run exactly once and the reduced result to be exact.
- **Leader-only move** (same partition id and epoch, new canonical leader): per-slot re-plan.
- **Epoch change** (split or merge moved `active_partition_version`, the partition is not NORMAL, or the same id reappears at a new epoch): no per-slot re-plan. The shard set itself may have changed, and the coordinator does not support a whole re-plan under the same identity:
  - Re-seeding an invocation id whose slots already hold a published partial rethrows the unique-constraint error (`reconcileInterruptedSeedSlots`, `src/runtime/call-cell-reduce-coordinator.js:330-360`).
  - Slot rows of the old plan that are absent from a new slot set are never removed.
  - Siblings' partials were computed against the old partition set.
  - The reduce coordinator is outside this quest's writable scope.

  The invocation surfaces a typed retry-safe failure (single shard) and the caller re-invokes, which plans afresh under a new identity.
- **Whole re-plan:** never automatic inside one invocation. It is allowed only as a caller re-invocation (new invocation id), or for keyed direct calls through the existing `RETRY_PINNED` path. That path's `_skipSeedIfRetry` reuses the seeded slot set; after a split, that is a pre-existing hazard recorded outside this quest's scope (D6).
- **Tension with the sealed statement.** The statement says "shard partition leader **or topology epoch** moved after dispatch ... is re-planned". The repair proposed here re-plans the leader move and gives the epoch move a typed retry-safe refusal. Under R09 this needs an explicit ruling: either supersede or clarify the statement (epoch move = typed retry-safe failure plus caller re-invocation), or widen scope to the reduce coordinator for a fresh-identity whole re-plan (D1).

### 4.4 Identity carried by a re-dispatch
Same `invocation.id` (`<base>#slot-N`), same `slotId`, same arguments, parameters and digest, same delegation lease and budgets. Only `hostNodeId` and `partitionFence` change. Receiver idempotency: Call Cells have no durable wire-identity journal (request Cells do, `src/runtime/request-cell-invocation-owner.js`). Exactly-once visibility is the dispatcher's per-slot `publishPartial` after a processed delivery, plus the receiver parameter fence that refuses changed parameters under the same identity. Nested `#call-` child invocations use the ephemeral reduce token (no SQL coordination rows), so a re-planned child slot behaves the same. Custody traces must name the executing node (3.7).

### 4.5 Paged runs, direct and keyed calls, what stays fail-fast
- `pageIndex > 0`: fail-fast. The read view is pinned on the host that served page 0.
- `pageIndex == 0` may re-plan, because the refusal precedes the read and no read view exists. The re-planned host must carry into every later page; the paged `dispatchPage` spreads `request` per page, so the slot-scoped topology of 3.2 is required. A narrower first cut that keeps paged operations fail-fast entirely is acceptable (D5).
- **Direct or keyed calls:** same invoker path. The outcome is recorded by `call-direct-invocation-replay.js` as in 3.6.
- **Stays fail-fast or fail-closed:**
  - the `CallCellStatementAdapter` attempt owner for any fenced or untagged TARGET_STALE;
  - the reduce phase (`executeReducePhaseWithFailover`, which fails closed on untagged and PARTITION_FENCE; reduce carries no partition fence);
  - ambiguous or `invoked=true` refusals;
  - refusals after a sibling failure;
  - a deadline or abort;
  - any epoch or state change;
  - a second PARTITION_FENCE refusal on the same slot.

### 4.6 What the client sees when the budget is spent
- **Single shard:** the original refusal, TARGET_STALE / PARTITION_FENCE / RETRYABLE / `invoked=false` -> `publicCallOutcomeOf` = `retryable_stale_target`, `retrySafe: true`. The request bridge maps it to `target_unavailable` (retry-safe), and the r5 request path maps that to 503 `request_cell_route_unavailable`, as today, after a bounded wait of at most about 1.25 s.
- **Multi-shard where a sibling already executed:** `recordInvocationExecutionStarted` makes the outcome `outcome_uncertain`, `retrySafe: false`. This existing semantics is unchanged.
- A deadline that expires during a wait surfaces DEADLINE_EXHAUSTED (`definitely_not_executed`, terminal for that invocation, per the docs table).

### 4.7 No change to the receiver fence, serving authority, placement or activation
`assertPartitionFenceCurrent`, `partitionFenceIsStale`, the handler order, the slot pool, the activation lease owner and placement are untouched. Activation is reached through the existing HOST_CELL_UNAVAILABLE path on the re-planned host (with `loopState.publishedActivationLease` and `loopState.nextLeaseRefreshAtMs` reset on host switch per C2 while keeping `loopState.activationDeadline` unchanged). The writable scope used is `src/service/call-invoker-partition-fence-replan.js`, `src/service/call-invoker-retry-policy.js`, `src/service/call-cell-invoker.js` (plus generated `src/service/INDEX.md`), their tests and generated shard metadata under `test/service/`, `test/integration/`, `test/shards/`, and `docs/execution-semantics.md`.

## 5. Existing fail-fast tests (revised with rationale, never deleted)

1. `test/service/call-cell-removing-replica-pre-exec-retry.test.js:265`, revised title/assertion from "fails fast with zero retries" to "is never re-dispatched while the dispatcher view is unchanged; surfaces the typed refusal after the bounded re-plan wait" (`dispatches === 1` preserved after the 5 x 250 ms bounded wait). Added two sibling unit cases in the same file: leader-only move at equal epoch (exactly 2 dispatches `['node-1', 'node-2']`, succeeds) and epoch move (exits immediately on poll-0 with 0 wait sleeps and 1 dispatch).
2. `test/service/cell-ingress-removing-replica-failover.test.js:557` (reduce phase fails closed for untagged and PARTITION_FENCE) and `:758` (direct adapter without `partitionFence`, 0 retries). All fail-closed assertions preserved verbatim; rationale comments added naming `CallCellInvoker` / `call-invoker-partition-fence-replan.js` as the owned outer re-plan consequence.
3. Added `test/service/call-cell-partition-fence-replan.test.js` covering all 7 Condition C4 edges plus unexpected-error propagation (R11).

## 6. Proof map (Phase-1 baseline at `19a9f218d` -> Phase-2 verified)

Composition: `test/integration/call-cell-partition-leader-move-fixture.js`. It reuses the two-node production composition (real `attachCallCellInvoker`, `RuntimeServiceHandler`, WASI Cells, per-partition SQLite) and gives each of four nodes its own `SystemTableCache` and `SQLQueryEngine`:
- dispatcher 06 views leader 01;
- 01, 05 and 07 view leader 05, at epoch 16/16, NORMAL.

The dispatcher's view moves only through its own CDC upsert, 600 ms after the refusal (the r5 lag).

Witnesses: `test/integration/call-cell-partition-fence-replan.integration.test.js`.

| Witness | Phase 1 (`19a9f218d`) | Phase 2 |
| --- | --- | --- |
| Bridged request Cell, single shard: 200 with the P1 top-3, guest runs once on 05, never on 01, same `#slot-1` id, re-dispatch only after the dispatcher view advanced, no raw rows on the router | RED: `the client receives 200, not 503 {"code":"target_unavailable"}` | GREEN |
| Direct two-shard: exact reduced result, sibling once on 07, refused shard once on 05, custody `[05, 07]` | RED: `call_cell_target_stale ... (host=replan-node-05 fenceHost=replan-node-01 node=replan-node-01 state=NORMAL ver=16/16 fenceVer=16/16)` | GREEN |
| Hint never used: the refusal names 05, the dispatcher converges to 07, the shard runs on 07, 05 never contacted | RED (same refusal) | GREEN |
| Re-planned host without a Cell: exactly one activation lease, naming 05; runs once on 05 | RED (same refusal) | GREEN |
| Baselines with the dispatcher view already current: serves on 05; activates on 05 | GREEN | GREEN |

Controls: `test/integration/call-cell-partition-fence-replan-controls.integration.test.js` (8/8 GREEN in Phase 1 and Phase 2):
- view never converges: typed retry-safe, under 5 s, one dispatch, never to 05;
- SPLITTING;
- superseded parent (active 17);
- same id routable at 17 on 05: no re-dispatch;
- lost answer: `outcome_uncertain`, no re-dispatch after the view converges;
- forged `invoked=true`: same;
- deadline expires before the view converges (`550 ms < 900 ms < 1250 ms` so deadline preempts retry count): no dispatch after the deadline, none later;
- abort during the wait: no re-dispatch.

Unit suites: `test/service/call-cell-partition-fence-replan.test.js` (8/8 GREEN covering C4 edges 1-7 + R11 unexpected-error propagation), `test/service/call-cell-removing-replica-pre-exec-retry.test.js` (5/5 GREEN: revised unchanged-view test + leader-move 2-dispatch + epoch-move fast-exit + REPLICA + fail-closed), and `test/service/cell-ingress-removing-replica-failover.test.js` (5/5 GREEN with rationale comments). Baseline 1 (`dispatcher view names the new leader`) also verifies on the unkeyed direct-call success path that `readInvokerExecutionCustody(request).childExecutingNodes` reads directly off the caller's `request` object (`executeWithDirectCallReplay` passes `request` by reference when unkeyed). Full static suite (`npm run test:static`): 39/39 PASS.

Separate verification dimensions:
- **Safety:** Never executes a refused shard on both stale and new leaders; never re-dispatches an identical fence, an epoch/state change, an ambiguous or `invoked=true` refusal, a `pageIndex > 0` turn, or after abort/deadline/sibling-failure; never parses or trusts the refusing receiver's `host=` hint; custody reports actual executing nodes.
- **Recovery progress (under finite-failure assumptions):** When the dispatcher's own canonical view converges to the new leader at the same epoch within the 5 x 250 ms re-plan window and caller deadline, and the new leader's own view agrees, the slot re-plans once and completes (handing over to `HOST_CELL_UNAVAILABLE` activation on the new leader if no ready Cell exists there).
- **Resource bounds:** At most 1 re-plan (2 dispatches total) per slot; at most 5 waits of 250 ms (~1.25 s) capped by `min(deadlineMs, startedAtMs + activationWaitMs)` and `signal`; zero listener registrations; 1 delegation lease held and released in `finally`; unchanged coordination slot set.

Evidence ceiling: one in-process router stands in for the transport, partition members share one SQLite store per partition, and the canonical leader is the published partitions row plus partition service rows, not a live Raft group. The deterministic witnesses prove the invoker-owner re-plan and controls; they do not establish r5 cluster recovery on the lab/GCP or full release acceptance.

## 7. Design review rulings (resolved by `subagent:6e5a3edd-3fa3-4a09-a48e-7d6e6dab3acf`)

- **D1 (sealed-statement clarification, R09):** Adopted option (a). Recorded as a `--kind decision` entry in `log.ndjson` without mutating `doneWhen`: per-slot re-plan applies to leader-only moves at equal epoch; epoch/state moves stop immediately with a typed retry-safe refusal for caller re-invocation. Scope is not widened to `src/runtime/call-cell-reduce-coordinator.js`.
- **D2 (receiver behind dispatcher):** Adopted strictly 1 re-plan (max 2 dispatches per slot), zero identical-fence re-sends.
- **D3 (active trigger):** Adopted passive polling via `CallPartitionTopology.resolveShardHost` only; no `refreshRoutingMetadataOverlay`/`refreshAuthoritativeRoutingOverlay` RPC on refusal.
- **D4 (wake):** Adopted bounded poll on `CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT` (`5 x 250 ms`) with an immediate poll-0 check before the first sleep.
- **D5 (paged page 0):** Adopted re-plan on `pageIndex === 0` (when `!request.pageRequest?.readViewId`), carrying updated `request.shard.hostTopology` into pages `1..N`; `pageIndex > 0` stays fail-fast.
- **D6 (out of scope, R16/R17):** Recorded as an R17 finding in `log.ndjson` routed to the direct-call replay / reduce-coordinator owner (`_skipSeedIfRetry` after split); not fixed in this quest.

## 8. Corrections and discrepancies found

- `evidence/r5-node07-route-investigation.md` cited `call-cell-invocation-setup.js:70,74` under `src/service/` instead of its actual location `src/bootstrap/shared/call-cell-invocation-setup.js` (ACTIVATION_LEASE_MS 120000 at line 70, DEADLINE_MS 90000 at line 74). The rest of the investigation's citations checked out.
- `docs/execution-semantics.md` vs code (pre-existing, recorded only):
  - "default maximum is two attempts" vs `DEFAULT_MAX_ATTEMPTS = 3` (`src/service/cell-ingress-transport.js:16`);
  - call deadline 30,000 ms vs bootstrap DEADLINE_MS 90,000 (`src/bootstrap/shared/call-cell-invocation-setup.js:74`);
  - activation window 15 s (`docs/execution-semantics.md:76`) vs `CALL_INVOKER_ACTIVATION_DEFAULT.WAIT_MS = 60000` (`src/service/call-cell-invoker.js:101`);
  - activation lease 60,000 ms vs bootstrap ACTIVATION_LEASE_MS 120,000 (`src/bootstrap/shared/call-cell-invocation-setup.js:70`).
- Custody `childExecutingNodes` reports planned hosts, including on the failure path, where the refusing node is named even though it never executed. The re-plan must at least keep it correct for re-planned slots (3.7).

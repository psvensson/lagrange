# P0a: "Binding slot pool parent-hold reserve exhausted" (GCP xover7 r5, 19a9f218d)

Read-only investigation. Source: `/mnt/data/peter/projects/.worktrees/fix-split-unconfirmed-recovery-20261211`
(HEAD 19a9f218d21289edd0a51914a680f2c419dd2eb5, clean). Evidence: `$E=.../scratch/gcp-xover7-lagrange-19a9f218d-r5`.
Analysis scripts and derived data: `/tmp/claude-1000/s/049555371992/scratchpad/scripts/*.py`,
`/tmp/claude-1000/s/049555371992/scratchpad/investigations/{rows,replica}.json`.

Paths below are relative to the source worktree unless they start with `$E`.

## 0. Bottom line

1. **CONFIRMED:** all nine refusals came from the **root request-cell pool**, not from a descendant pool. The pool is
   `account-risk--request--fetch` (`binding-service-8fcc6ec5…`), on replica r2 (node 6) or r3 (node 3). Each refusal
   fired when **8 of 8 slots** (4 base slots plus a 4-slot parent-hold reserve) were parent-held. Every one of those slots
   was waiting on an `evaluateAccount` call-cell invocation. Each of those calls later **completed successfully**. They
   lasted 9 to 45 s in r003 and 0.6 to 3.8 s in r002.
2. **Classification: B** (all workers were waiting on calls that can finish independently). Ordinary capacity pressure
   (A) set it off: a hash-routed, uneven load of 12 to 16 roots per replica, an 8-slot cap and very slow children. It
   is not C: a request-cell pool cannot be re-entered by its own descendants. It is not D for these failures. In the
   same burst, identical requests that arrived while a slot was still *starting* were **queued and then committed**
   (queued 2.8 to 20.6 s, then handed a slot). Requests that arrived while all 8 slots were parent-held were refused
   terminally. Whether a request waited or failed depended only on arrival timing.
3. **CONFIRMED defect in error typing:** the refusal happens **before any guest code runs**. Even so, it reaches the
   client as `request_cell_component_failed`, `classification: terminal`, `invoked: true`, HTTP 502. The durable
   invocation journal row is settled to **FAILED**, so a retry with the same idempotency key replays a terminal
   failure. Because of this typing, the ingress neither retries nor fails over to the replica that had spare capacity:
   r1 (node 2) received only 14 of 64 requests.
4. **Explained, with the phase split as a hypothesis:** `executionElapsedMs` of 171 to 2537 ms. The acquire step is
   synchronous, but it sits after the HTTP ingress hop, the Service_Message hop to the replica node, a health check, a
   **durable-fence INSERT** into `wasm_operations` (a replicated write) and runtime access-policy resolution. After the
   throw comes a durable **UPDATE to FAILED** and the response path. This matches the time that committed requests in
   the same burst spent outside their account call.

## 1. Identity, placement, routing

* **CONFIRMED identity.** `8fcc6ec5…` = binding `account-risk--request--fetch`, binding version
  `binding-version-22a266c6…`. Source: the r003 `setupPhases.binding_cells_ready.detail.bindings[]` in
  `$E/raw-observations.ndjson` line 4. It is the HTTP request cell (Hono `app.post('/risk/decision')`,
  `examples/scenario-b-risk-decision/lagrange.service.js:1365`). It never appears as a `receiverReplicaId` in any of
  the 1604 stage spans: every receiver is a call cell (`50d9868f` account, `4f326c2e` merchant, `d4783fd9` device,
  `790f15b3` related-account).
* **CONFIRMED placement.** Placement was stable from 05:15:39 to the end, with no lifecycle events after start:
  * r1 on node 2: created 05:14:49, started 05:15:08 (`lagrange-node-d392b2866500.log:5262-5311`).
  * r2 on node 6: created and started 05:15:12–24 (`lagrange-node-f9ebafba9591.log:5371-5400`).
  * r3 on node 3: created and started 05:15:27–38 (`lagrange-node-899fe8c147f0.log:5652-5669`).
  * The only later 8fcc6ec5 log lines are a rebalancer leadership change at 05:38:16 (node 1 lines 9324-9326; node 7
    "Lost leadership").
* **CONFIRMED: the brief's ingress premise is wrong.** The `endpoint` field (10.166.15.234:5432) is only the logical
  pg label. The HTTP load is **round-robin over all 7 nodes on :8080**, in role order n1, n7, n4, n3, n6, n2, n5:
  * `test/distributed/harness/comparative-benchmark-workload-call-site.js:184-187`
  * `test/distributed/harness/scenario-b-workload-adapters.js:976-994`
  * `httpClientCount: 7` in the ingress_verified phase.
* **CONFIRMED replica choice.** Any ingress node resolves the route by `selectReplicaActual(actuals, invocationId)`.
  This is `sha256(invocationId)[0:12] mod 3` over the replica ids sorted r1, r2, r3
  (`src/service/binding-route-actuals.js:65-102`, `src/service/request-binding-route-resolver.js:172-191`). It is not
  load-aware and does not prefer the local node. Failover to another replica (`excludeReplicaIds`) happens only for
  *retryable, not-invoked* failures with code TARGET_STALE or ROUTE_UNAVAILABLE:
  * `src/service/cell-ingress-transport.js:79-89, 163-196`
  * `src/service/request-cell-http-adapter.js:405-407`
* **Derived, not observed: per-replica load.** Committed requests were assigned to replicas by re-running the
  production hash on their root invocation id, which is the `parentInvocationId` of the depth-1 span. Failures carry
  their replica in the error text. r003 warmup:

  | Replica | Requests (of 64) | First wave of 32 |
  | --- | --- | --- |
  | r1 | 14 | 4 |
  | r2 | 24 | 12 |
  | r3 | 26 | 16 |

  Two checks support this attribution:
  * Per-replica concurrency of account calls, measured in the replica node's own clock, never exceeds 8, which is the
    pool's hard ceiling.
  * Long-queued requests start their account call 1.5 to 40 ms after another account call on the *same* replica ends.
    That is the slot hand-off signature.

## 2. Pool configuration in force

* **CONFIRMED: defaults.** maxSlotsPerService 4, maxParentHoldExpansionSlots 4, maxQueueDepth 64, minWarmSlots 1,
  idle TTL 30 s (`src/runtime/wasi-component-cell-slot-pool.js:15-19, 74-108`).
  * Production builds `new WasmComponentDriver({wasmServiceLifecycle})` without a `componentRuntime`
    (`src/runtime/runtime-startup-wiring.js:94-98`). The driver then calls `new WasiComponentCellRuntime()` with no
    options (`src/runtime/wasm-component-driver.js:200-201`), so `poolOptions = {}`.
  * The projected cell descriptor has no pool fields (`src/runtime/request-cell-runtime-contract.js:269-300`).
  * The source has no env or config override (grep of `src`). `run-r5.sh` and `manifest.json` set none either.
* **Effective cap: 8 slots per replica pool.** The limit is `effectivePoolSlotLimit = 4 + min(parentHeld, 4)`
  (`slot-pool.js:156-162`).
* **Divergence.** The in-process Scenario B harness that the journey tests use runs with **6 base slots and a reserve
  of 8** (`examples/scenario-b-risk-decision/scenario-b-service-harness.js:597-601`). Production is never exercised at
  its own defaults by those tests.

## 3. Which pool refused, and the full error path

**CONFIRMED: the root request-cell pool refused.**

1. Through the request-call bridge, a child failure is re-thrown with a *canonical bridge message*, never the child's
   own text. A call-cell pool refusal becomes `call_cell_component_failed`
   (`src/service/call-nested-invocation-custody.js:73-97`), then `TARGET_FAILED` with the message "Binding call target
   failed" (`src/service/request-cell-fanout-contract.js:57-83, 85-116, 137-143`). The verbatim pool message in the
   502 therefore cannot originate from a descendant.
2. Every non-passthrough child failure is logged as `request-call bridge: delegated call-cell invocation failed`
   (`src/service/request-cell-call-bridge.js:101-107, 475-485`). Across all 7 node logs there is exactly **one** such
   line: node 6, 05:29:39.121Z, `call_cell_target_stale`. That is the *other* r002 failure (measurement:3:5, "target
   is currently unavailable"). **Zero appear during r003.**
3. The service id named in the message is the request-cell replica.

**Path from refusal to 502** (all CONFIRMED by code):

1. **Refusal.** `acquirePoolSlotSync` (`slot-pool.js:431-476`) first looks for an idle slot and checks queue depth
   (64). It then calls `spawnScaleUpSlot`; with 8 slots and the limit at 8, nothing is spawned (`:303-316`). If
   `slots.length > 0 && parentHeld === slots.length && startingSlots.size === 0`, it throws
   `createQueueBudgetExhaustedError(..., PARENT_HOLD_RESERVE_EXHAUSTED)` (`:464-471`). That error is a
   `WasiComponentCellError`, code `request_cell_budget_exhausted`, **`preserveReplicaState: true`, but no
   `preExecution` flag** (`:187-196`). By contrast, the draining, stopped and not-ready refusals are typed `preExecution`
   (`src/runtime/wasi-component-cell-drain.js:122-153`).
2. **No slot side effect.** `WasiComponentCellRuntime.invoke` acquires *outside* its try block
   (`src/runtime/wasi-component-cell-runtime.js:653-655`). So no `handlePoolSlotFault` runs, no `releasePoolSlot`, and
   no worker is touched.
3. **Driver.** `WasmComponentDriver.invoke` sees `cause.preserveReplicaState === true` and rethrows without stopping
   the runtime (`wasm-component-driver.js:733-737`).
4. **Durable fence.** The lifecycle invoke wraps the driver call in `invokeWithDurableFence`
   (`src/runtime/service-runtime-lifecycle-operation-methods.js:755-763`).
   * The **INSERT** of the `wasm_operations` row (IN_PROGRESS) happens *before* the driver is invoked
     (`src/runtime/request-cell-invocation-owner.js:732-771, 408-443`).
   * `translateDrainFailureError` leaves the error untouched because it has no `preExecution` flag
     (`wasi-component-cell-drain.js:392-430`).
   * `settleFailedInvocation` computes `safeToRetry = error instanceof RequestCellRoutingError && …`, which is false.
     The row goes to **FAILED** with `{code: request_cell_budget_exhausted, classification: null}`
     (`request-cell-invocation-owner.js:632-651`).
5. **Lifecycle wrap.** The lifecycle catch skips the FAILED replica projection because of `preserveReplicaState`
   (`:766-774`). It then calls `wrapInvokeOrchestrationError`, producing a **LifecycleOrchestrationError that drops
   `.code`**. Its message is "Lifecycle invoke failed for service '…-rN' (runtime: wasm_component): …"
   (`:141-160`; `src/runtime/runtime-driver-errors.js:189-213`).
6. **Handler.** `handleRequestCellInvocation` set `invocationStarted = true` *before* calling invoke
   (`src/node/runtime-service-request-cell-handler.js:611`).
   * `buildInvocationFailure` falls back to `code = COMPONENT_FAILED` because the error is not a routing error and
     carries no code (`:91-104`).
   * Classification defaults to TERMINAL (`:106-139`).
   * `invoked = invocationStarted = true` (`:141-144`).
7. **Adapter.** `failureFromDelivery` turns the outcome into `RequestCellRoutingError(component_failed, terminal,
   invoked:true)` (`src/service/request-cell-http-adapter.js:377-394`). The attempt owner does not retry because the
   failure is `invoked` and not retryable (`cell-ingress-transport.js:79-89`). `handle()` writes
   `{classification, code, error, invoked}` with status 502 (`request-cell-http-adapter.js:772-788`;
   `request-cell-routing-contract.js:43`).

**So a pre-execution admission refusal is wrongly reported as invoked, terminal and component-failed.** Consequences:

* **No failover**, even though r1 had headroom.
* **Idempotency key poisoned.** A retry with the same key reaches `rethrowJournaledFailedOperation`, which replays
  terminal, `invoked: true`, with the stored code `request_cell_budget_exhausted` (HTTP 413)
  (`request-cell-invocation-owner.js:445-461`). The first response and the replay also disagree on the code.
* **No replica damage (CONFIRMED in the logs).** Replicas r2 and r3 kept serving: warmup:26:2 committed on r3 after
  warmup:26:1 was refused there, and 13:2, 11:2 and others committed on r2.

**Call cells have the same mis-typing (CONFIRMED by code, not exercised in this campaign).** A call-cell pool refusal
is reported `invoked: true`, because `invocationStarted && !preInvokeRefused`
(`src/node/runtime-service-call-cell-handler.js:147-158, 725-750`). The code becomes `call_cell_component_failed`, then
TARGET_FAILED (non-retryable) at the parent.

## 4. Concurrency at each failure

Method:

* Client times map to wall time from the run clocks:
  * r002 origin 239428.02 = 05:29:29.183Z.
  * r003 has `clock: null`; I calibrated it from the warmup phase start, first warmup issue 123821.48 = 05:37:38.978Z.
    The same method checks out on r001 and r002 within about 2 ms.
* "Held" means same-replica committed requests whose depth-1 account span (issued to ended, in the **root node's own
  clock**) overlaps the failure's client window. Spans are mapped to client time with the per-replica minimum offset,
  so they are off by roughly ±0.1–0.3 s.
* "Client in-flight" counts same-replica client intervals and is an upper bound.
* No percentiles were subtracted; every number is a per-request difference.

Window times are ms from the start of each run's window (r002 measurement, r003 warmup).

| Failure (shape) | Replica, node | Client window (ms) | Elapsed (ms) | Same-replica client in-flight | Held account calls (mapped) | Durations of overlapping held calls |
| --- | --- | --- | --- | --- | --- | --- |
| r002 measurement:4:2 (fan-out) | r3, n3 | 2477–3629 (r002 measurement) | 1153 | 6–10 | 5–8 | 0.6–3.8 s |
| r003 warmup:26:1 (one-remote) | r3, n3 | 500–3037 (r003 warmup) | 2537 | 10–14 | 2→8 (ramp) | 1.2–44.2 s |
| warmup:9:2 (local-only) | r2, n6 | 3319–5316 | 1997 | 12–13 | 8 / 8 | 11.0–44.3 s |
| warmup:25:2 (local-only) | r2, n6 | 4242–6116 | 1873 | 12–13 | 8 / 8 | same 8 |
| warmup:6:2 (3-hop) | r3, n3 | 4296–5925 | 1629 | 9–10 | 7–8 | 5.1–44.2 s |
| warmup:4:2 (fan-out) | r2, n6 | 5779–6608 | 828 | 12–13 | 8 / 8 | 11.0–44.3 s |
| warmup:14:2 (3-hop) | r3, n3 | 12892–13622 | 730 | 9–10 | 8 / 8 | 15.1–44.2 s |
| warmup:3:2 (sequential) | r3, n3 | 12981–13152 | 171 | 10 | 8 / 8 | 15.1–44.2 s |
| warmup:30:2 (3-hop) | r2, n6 | 19216–19679 | 463 | 9 | 8 / 8 | 9.6–44.3 s |

**Other measured facts:**

* **Ceiling.** The maximum concurrent account calls per replica, in node clock, is exactly 8. Time spent at 8:
  * r003: r1 11.8 s, r2 19.5 s, r3 16.2 s.
  * r002: r3 0.52 s (the failing replica), r1 0.29 s.
  * r001: never more than 6.
* **One host call per root.** Every request in all runs is V2-shaped. The only edge from the request cell is
  REQUEST→account (r003: 56 committed). The `operationKind` label is just the planned shape. The root slot is
  therefore parent-held for the whole account call, including every nested descendant
  (`lagrange.service.js:1387`).
* **Children were slow in r003.** Account calls in r003 ran p50 11.7 s, p90 42.9 s, max 45.1 s; in r002, p50 1.0 s and
  p90 6.1 s.
  * Descendants: merchant, device and related-account call cells, depth up to 3, on nodes 1 to 7. The roots behind
    the 8 held calls at warmup:9:2 had their account calls on nodes 4, 6, 6, 7, 6, 3, 3, 4.
  * *Hypothesis* for the slowness: call-cell replicas were being created during the r003 warmup. "Handling
    CREATE_REPLICA" appears for `50d9868f-r16/r17`, `790f15b3-r15/r16/r17`, `4f326c2e-r13/r14`, `d4783fd9-r17/r18/r19`
    between 05:37:40 and 05:38:07 (e.g. `lagrange-node-7d196f53d0ad.log:6880,6883,6891`). There were no event-loop
    gaps of 1 s or more on any node in either failure window.
* **Queue-then-success on the same replicas** (measured, from per-request differences):
  * r2: warmup 12:1, 23:1, 28:1 and 29:1 waited 11.3 to 20.6 s outside their account call. Each account call began
    22 to 105 ms after another r2 account call ended.
  * r3: warmup 18:1, 25:1, 27:1, 30:1, 31:1, 32:1 and 26:2 waited 2.8 to 16.2 s, with gaps of 1.5 to 280 ms.
  * These requests arrived while a reserve slot was still *starting*, so the `startingSlots.size === 0` condition was
    false. They queued and **committed**. *Inference:* pool expansion shows up in RSS. Node 6 (r2) went from 3089 to
    3815 MB between 05:37:34 and 05:38:34 (`f9ebafba9591.log:6520,6583`), and node 3 from 3088 to 3384 MB.
* **Elapsed of the refusals.** Committed r003 requests spent 96 ms to about 2 s outside the account call when not
  queued, and r002 committed 119 ms to 2.2 s (median 505 ms). The refusals' 171–2537 ms falls in that range.
  *Hypothesis:* the time is two replicated journal writes plus two network hops under the 32-way burst. There is no
  server-side phase timing to split it. A refusal never comes from a queued waiter: waiter rejections use different
  messages (`slot-pool.js:357-398`).

## 5. Classification

* **The 9 failures are B.** The trigger is A: per-replica demand of 12 to 16 against an 8-slot cap, with uneven hash
  routing and children taking 10 to 45 s.
  * The request-cell pool **cannot be re-entered by its descendants**. Call routing only resolves `source_kind = call`
    bindings (`src/service/call-binding-route-resolver.js:215, 260-282`). The request handler's only outbound call is
    `evaluateAccount`, and the ingress is the only way in.
  * All 8 held calls at each refusal completed.
  * Queued peers in the same windows were served when held calls finished.
  * Refusing here prevents no deadlock; it turns waiting into a terminal 502.
* **C (cycles) is possible for call-cell pools, but did not happen here.**
  * Self-calls on the same binding are observed: merchant→merchant, device→device and related-account→related-account,
    in r003 28 edges, **6 on the same replica id, so the same pool**. Cross-pool chains such as merchant→device→merchant
    also occur.
  * There the reserve refusal is the deadlock breaker, and it is pinned by
    `test/service/scenario-b-native-nested-call-custody.test.js` R4 (zero-reserve self-nesting gives BUDGET_EXHAUSTED
    and `preserveReplicaState`).
  * No call-cell refusal reached any root in r002 or r003 (no delegated-failure logs).
* **D, checked and not implicated in these failures:**
  * `waitingOnHostCall` and fan-out. The worker allows **one** outstanding host call (`MAX_OUTSTANDING_HOST_CALLS = 1`,
    blocking `Atomics.wait`; `src/runtime/cell-host-call-protocol.js:96-102, 318-373`). Fan-out is a **single** host
    call carrying a branch envelope (`src/runtime/wasi-component-cell-worker.js:252-266, 575-606`). The "`.finally`
    resets after the first of several concurrent calls" scenario cannot occur.
  * Remaining latent edge. The `.finally` in `handlePoolHostCallRequest` (`slot-pool.js:346-355`) has no
    invocation/request identity guard. A stale delegate settling after the worker-side deadline poison, on a reused
    slot, could clear the flag mid-call. That *undercounts*, which would cause queueing rather than refusal, and the
    trigger window is narrow (host-call deadline = invocation deadline = send-timer deadline). Not constructed.
  * `countParentHeldSlots` and `effectivePoolSlotLimit` use the same predicate and are consistent. The refusal rule
    ignores queue room: depth 64 and existing waiters do not matter. That is a policy gap, not an accounting error.
  * Memory pressure. `isMemoryPressured` is emit-buffer accounting shared runtime-wide; it is not process memory
    (`src/runtime/wasi-component-cell-pressure-tracker.js:1-12, 122-129`). Only call-mode invocations acquire buffers,
    sized `min(context_bytes, 16 MiB)` (`:226-243`). Scenario B sets `context_bytes` to at least 256 KiB
    (`examples/scenario-b-risk-decision/scenario-b-service-deployment.js:122, 227-235`). Reaching the 54.4 MiB
    threshold would need about 218 concurrent call-cell invocations on one node, and the pools demonstrably reached
    8 slots. Implausible here. Neither pressure state nor `rejectedPressureCount` is logged anywhere.
  * Latent misattribution. When `spawnScaleUpSlot` declines for memory pressure, a generation mismatch or missing
    `derivedFiles`, the refusal still says "parent-hold reserve exhausted", even if the reserve is unused.

## 6. Owners and seams for a repair, existing tests, constraints

**Seams:**

* **Admission typing:** the slot pool's refusal constructors (`slot-pool.js:187-196, 456-471`) and the existing
  pre-execution vocabulary in `src/runtime/wasi-component-cell-drain.js`:
  * `createPreExecution*Error` (122-153)
  * `isPreExecutionDrainError` (195-204)
  * `copyPreExecutionErrorMetadata` (384-390)
  * `translateDrainFailureError` (392-430)

  This vocabulary is already consumed by the request fence (`service-runtime-lifecycle-operation-methods.js:755-763`),
  the request handler (`runtime-service-request-cell-handler.js:629-647`) and the call handler (`:725-750`). Codes live
  in `src/runtime/wasi-component-cell-errors.js`; `REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED` (429) already exists.
* **Queueing with deadline and cancellation:**
  * `enqueueSlotWaiter`, `handOffSlotOrIdle` and `assertWaiterNotCancelled` (`slot-pool.js:202-214, 272-301, 357-398`).
  * The wall budget is the smaller of the cell's `wall_time_ms` (≥ 90 s for Scenario B) and the invocation deadline.
  * The ingress deadline is 90 s (`src/bootstrap/bootstrap-api.js:39, 235-239`).
* **Dependency-progress capacity:** `countParentHeldSlots`, `effectivePoolSlotLimit`, `shouldRefuseConcurrentInvocation`,
  `spawnScaleUpSlot` and `handlePoolHostCallRequest` (`slot-pool.js:145-171, 303-355`). The pool knows the cell world
  (`cellWorld`, `wasi-component-cell-runtime.js:158-160`).
* **Error mapping and failover:**
  * `resolveFailureCode` and `buildInvocationFailure` (`runtime-service-request-cell-handler.js:91-144`)
  * `settleFailedInvocation` (`request-cell-invocation-owner.js:632-651`)
  * `wrapInvokeOrchestrationError` (`service-runtime-lifecycle-operation-methods.js:141-160`)
  * `isReplicaExclusionFailure` and `CellDispatchAttemptOwner` (`request-cell-http-adapter.js:405-407`;
    `cell-ingress-transport.js:79-196`)
  * Call side: `mapCallHandlerNonRoutingErrorCode` (`call-nested-invocation-custody.js:73-97`) and
    `CALL_CELL_TO_HOST_CALL_CODE` (`request-cell-fanout-contract.js:85-116`).
* **Pool configuration wiring:** `runtime-startup-wiring.js:94-98`.

**Existing tests:**

* `test/runtime/wasi-component-cell-slot-pool.test.js`: scaling, queue, deadline and abort waiters, fault isolation,
  `minWarmSlots`.
* `test/runtime/runtime-graceful-drain-edge-contracts.test.js`:
  * F1 pins pre-execution as `TARGET_STALE`, retryable, `invoked: false`, with the journal row CANCELLED and
    `safeToRetry`.
  * Has a `createHungHostCallRuntime` helper backed by a real worker, `helpers/drain-witness-cell-worker.js`.
* Other drain tests: `runtime-graceful-drain-on-remove.test.js`, `runtime-drain-timeout-e2e-attribution.test.js`.
* `test/service/scenario-b-native-nested-call-custody.test.js`: R4 pool progress under saturation, plus zero-reserve
  fail-closed.
* `test/service/scenario-b-descendant-parallel-execution.test.js`: W4b saturated pool (1 slot, reserve 3).
* `test/service/scenario-b-descendant-adversarial-regressions.test.js`: real driver, lifecycle and memory journal
  (2 slots, reserve 4).
* `test/service/scenario-b-bootstrap-trace-and-policy-wiring.test.js`: reserve 16.
* Adapter, failover and replay: `test/service/request-cell-http-adapter.test.js`,
  `test/service/cell-ingress-removing-replica-failover.test.js`,
  `test/service/h4-http-invocation-recovery-and-cancellation.test.js`,
  `test/node/runtime-service-failed-invoke-reclaim.test.js`.

**Constraints a repair must honour:**

* **Graceful drain:** waiters are rejected on drain or stop with typed pre-execution errors, and the
  REMOVING/endpoint-removal ordering stays as it is.
* **Nested execution custody:** call-cell pools that their descendants can re-enter must keep a cycle breaker. R4 has
  to stay green.
* **Deadline and cancellation:** propagate through waiters via the wall budget and the AbortSignal, including client
  close.
* **No blind retry after execution started:** only refusals made *before* `beforeComponentInvoke` or `readContexts` may
  become `invoked: false`. The durable fence row must become CANCELLED with `safeToRetry` only in that case.
* **Bounded budgets:** queue depth, slot cap, reserve and memory gating all stay bounded.
* **One vocabulary:** reuse the existing pre-execution owner instead of adding a parallel path (the project's
  no-legacy rule).

## 7. Cheapest discriminating witnesses (deterministic; all red on 19a9f218d)

* **W1, typing (mechanism-independent, top priority).**
  * Composition: the F1 composition in `test/runtime/runtime-graceful-drain-edge-contracts.test.js`, or a sibling
    file. Real `WasiComponentCellRuntime({maxSlotsPerService: 1, maxParentHoldExpansionSlots: 0})` with
    `drain-witness-cell-worker`, plus `WasmComponentDriver`, `ServiceRuntimeLifecycle`, `MemoryInvocationJournal` and
    `RuntimeServiceHandler.handleRequestCellInvocation`.
  * Steps: invocation A enters a hung host call (gated on `hostCallEntered`). Then invoke B.
  * Today: `{code: request_cell_component_failed, classification: terminal, invoked: true}` and B's journal row is
    FAILED.
  * Required: `invoked: false`, retryable (the owner picks between target_stale and overloaded), the row CANCELLED with
    `safeToRetry`, a non-terminal replay of B's key, and no FAILED projection.
  * Extension: through `RequestCellHttpAdapter` with two replicas, B must fail over to the idle replica. Use the
    `cell-ingress-removing-replica-failover.test.js` seam.
* **W2, mechanism B.**
  * Same composition with base 1 and reserve 1: A1 and A2 sit in host calls gated by separate deferreds, then B
    arrives.
  * Today: B is refused synchronously with "parent-hold reserve exhausted" before either child is released.
  * Required: B waits within its deadline and commits once A1's child resolves. If the owner chooses fail-fast, B must
    instead get a typed pre-execution capacity refusal, never terminal with `invoked: true`.
  * Control (C), green before and after: R4 zero-reserve self-nesting in a call-cell pool must still fail closed
    without deadlock.
* **W3, arbitrariness (cheap add-on to W2).**
  * B1 is submitted while a reserve slot is *starting*: it queues and succeeds.
  * B2 is submitted after that slot becomes parent-held: it is refused.
  * Required: B1 and B2 get the same admission outcome.
* **W4, latent D (memory-pressure misattribution).**
  * File: `wasi-component-cell-slot-pool.test.js`.
  * Setup: a runtime with a small `maxAggregateEmitBufferBytes`. A call-mode cell holds an emit buffer in a hung
    call-mode host call, and a request pool has 1 parent-held slot.
  * Today: the next request is refused as "parent-hold reserve exhausted" although the reserve is unused.
  * Required: an accurate typed refusal, or a decision to keep request pools independent of call-cell emit-buffer
    pressure.
* **W5, call-cell typing.**
  * Seam: `handleCallCellInvocation` with a saturated call-cell pool, using the `scenario-b-native-nested-call-custody`
    fixture.
  * Today: the outcome is `invoked: true` with `call_cell_component_failed`, which reaches the parent as TARGET_FAILED.
    The refusal itself is correct; only its pre-execution typing is wrong.
* **Not proposed:** a stale-`.finally` witness. Its trigger is narrow and could not be built deterministically without
  a test hook. Recorded only as a latent risk.

## 8. Evidence gaps (honest)

* **No pool state logged:** slots, parent-held count, waiters and starting slots. The refusal is not logged on any node
  (grep for "parent-hold" returns 0 in all 7 logs). No runtime pressure telemetry was captured.
* **No server-side phase timing.** The journal INSERT and UPDATE latencies are inferred. The `wasm_operations` rows were
  not captured, so their FAILED state is inferred from code.
* **Replica assignment of committed requests is derived** from the production hash, not logged. It is consistent with
  the 8-ceiling and the hand-off gaps. Failed requests carry no invocation id; their replica comes from the error text.
* **Clocks.** Span times use each root node's `performance.now`. The mapping to client time via the minimum offset
  carries about ±0.1–0.3 s of uncertainty.
* **r003 never reached measurement** (warmup gate), so it has no window-aligned telemetry. Earlier campaigns (r3
  381ce2906, r4 a4111a7e7, local qual-7node-*) contain no parent-hold refusals; none of them reached a healthy
  w16/w32 load.

# P1 investigation: Scenario B warm latency (Lagrange 19a9f218d, GCP r5) vs TiDB

Read-only investigation, 2026-12-11. No repository file was edited and git was not touched; no clusters were started.

Inputs:
- Source: `/mnt/data/peter/projects/.worktrees/fix-split-unconfirmed-recovery-20261211` (S). HEAD is 19a9f218d21289edd0a51914a680f2c419dd2eb5 and the tree is clean.
- Evidence: `/home/peter/.gemini/antigravity-cli/brain/3172c98b-4ca6-422c-9281-8f6f8dc06d23/scratch/gcp-xover7-lagrange-19a9f218d-r5` (E).
- Analysis scripts: `/tmp/claude-1000/s/049555371992/scratchpad/p1/` (`load.py`, `decomp.py`, `cp.py`, `logs.py`).

Labels used throughout:
- **MEASURED**: computed from the raw evidence or read directly in code.
- **INFERRED**: a reasoned conclusion that no single measurement proves.
- **HYPOTHESIS**: not yet tested.

---

## 0. Headline findings

1. **The earlier summary's stage numbers are inclusive, not exclusive (MEASURED).**
   - In r002, "account p50 751 ms, merchant 318, device 242, related-account 210" are exactly the medians of inclusive span durations (`completedAtMs - runningAtMs`) for each stage name.
   - The `account` span is the root call from the request cell, so it contains every nested child.
   - The account stage's own exclusive time is much smaller: p50 201 ms when it has children, 323 ms as a leaf (local-only).
2. **"Shard dispatch is >90% of call-cell time" is wrong for r002 and says little anyway (MEASURED).**
   - From window-aligned `callCellTelemetry`, `shardDispatchMs / totalMs` is 81.7% in r002 and 92.4% in r001.
   - `totalMs` is not populated by the invoker. It falls back to `shardDispatchMs + reduceMs` (`S/src/diagnostics/call-cell-telemetry.js:268-273`).
   - The shard-dispatch interval (`S/src/service/call-cell-invoker.js:649-704`) wraps the whole remote execution, including nested children.
   - The figure therefore cannot localise cost.
   - The informative part is `reduceMs`: p50 bucket 33-65 ms, mean 103 ms per invocation in r002, with exactly 1 partial per invocation. This is a second component invocation per call (see §3).
3. **Where a median r002 decision's time goes** (MEASURED; means across 126 committed decisions; mean exec 1,722 ms):

   | component | mean time | share of exec |
   |---|---|---|
   | harness overhead (exec − HTTP timeline) | 10 ms | 0.6% |
   | "outside the root call" (HTTP, ingress, request-cell route and forward, two durable fence writes, request-cell slot and WASM, response) | 599 ms | 34.7% |
   | exclusive time of non-leaf call cells on the critical path | 565 ms | 32.8% |
   | leaf call cells on the critical path | 440 ms | 25.5% |
   | sibling-straggler residual in fan-outs | 109 ms | 6.3% |

   - About 5.4 call invocations are made per decision.
   - Per-invocation exclusive cost: floor about 41-48 ms (same-node leaf, no network), p50 about 150-200 ms under load.
   - Request-cell outside time: floor about 86-108 ms, p50 485 ms.
4. **Both runs are cold or warming, not warm steady state (MEASURED).**
   - **r002 at a constant 16 in flight:** leaf-call p50 falls from 442 ms (0-4 s) to 226 ms (4-9 s), and to 113 ms by the end. Outside time falls from 855 to 290 ms, and exec p50 from 2,211 to 987 ms.
   - **r001 activations:** r001 published 31 call-cell activation leases in its window (`readyCellHits` 313/344).
   - **r001 background work:** r001 ran 19 rebalancer moves of `runtime_service` entities plus 34 CREATE_REPLICA for runtime service during measurement.
   - **Idle gap and slot reaping:** warmup ends 70-80 s before measurement starts. The slot pool reaps every slot above `minWarmSlots=1` after 30 s idle (`S/src/runtime/wasi-component-cell-slot-pool.js:15-19, 232-247`), so measurement starts with one warm slot per pool. INFERRED to be a main contributor.
5. **Per-decision durable writes (MEASURED in code).**
   - The request cell is durably fenced: it INSERTs an IN_PROGRESS claim before execution and UPDATEs to COMPLETED after, on the single-partition system table `wasm_operations-p1`. Both are serial on the critical path.
   - Call cells are not fenced. Call-cell coordination writes in the window were **0** (seed, lease, publishPartial, publishFinal, reclaim): `callCellTelemetry.clusterDelta.coordination.writes.totalWrites = 0` in both runs.
   - Window-aligned Raft proposals in r002 were 632 cluster-wide (~4.9 per scheduled decision). 289 of them were on node 4, against 32-101 on every other node. INFERRED: node 4 leads `wasm_operations-p1`, and about 256 of the proposals are the 2 x 128 fence writes.
6. **Capacity ceiling of the request-cell pool (MEASURED in code, HYPOTHESIS for its effect on latency).**
   - The request cell has 3 replicas (r1 on node 2, r3 on node 3, r2 on node 6; from node logs).
   - Each replica's slot pool is limited to 4 slots plus 4 "parent-hold expansion" slots.
   - Every decision holds a request-cell slot while its children run.
   - With 16 workers the pool spawns slots on demand. With 32 workers, r003's warmup failed 8 of 64 decisions with `Binding slot pool parent-hold reserve exhausted`, and r002 had one such failure.

---

## 1. Benchmark semantics: Lagrange vs TiDB

Sources: a sub-investigation (spot-checked here) plus my own reads of the raw data.

**TiDB banked entries (MEASURED).** From `S/data/tidb-comparison/gcp-warm-session-measurements.json` `.scenarioBv3CrossoverSessions[0..2]` (campaign gcp-xover7-tidb-v858-20261207, harness 7b1541c9d):

| run | workers | rate | ops | committed/s | exec p50 / p95 / p99 (ms) | e2e p50 (ms) |
|---|---|---|---|---|---|---|
| r001 | 8 | 10 | 64 | 10.0 | 42.7 / 70.7 / 88.7 | 43.2 |
| r002 | 16 | 25 | 128 | 24.9 | 29.6 / 51.8 / 57.1 | 30.9 |
| r003 | 32 | 50 | 256 | 49.6 | 33.5 / 61.2 / 64.4 | 37.2 |

Only these summaries are banked; there are no TiDB per-request records in the repo.

**Lagrange r5 (MEASURED from `E/raw-observations.ndjson`, nearest-rank, committed only).**

| run | workers / rate / ops | fresh | committed / failures | scheduledMs / drainMs | committed/s | exec p50 / p95 / max (ms) | workerQueueWait p50 | e2e p50 |
|---|---|---|---|---|---|---|---|---|
| r001 | 8 / 10 / 64 | yes | 64 / 0 | 6,400 / 49,657 | 1.29 | 2,065 / 12,478 / 18,202 | 7,609 | 9,569 |
| r002 | 16 / 25 / 128 | no | 126 / 2 product_error | 5,120 / 17,999 | 7.00 | 1,386 / 4,123 / 4,869 | 4,430 | 7,263 |
| r003 | 32 / 50 / 256 | no | warmup failed (8 of 64 decisions failed with `parent-hold reserve exhausted`) | n/a | n/a | n/a | n/a | n/a |

**Same:**
- Profile b1-primary-v3, seed 20261130, the same sweep points, and warmup of 2 operations per worker (MEASURED: manifest and banked labels).
- Dataset rows and bytes (1,245,184 rows; 1,080,033,280 B).
- The aggregate-mix generator. Lagrange executed 8 shapes × 8 (r001) or × 16 (r002), with `actualGraphShape == operationKind`. TiDB's per-shape counts are not banked.
- The timing code: harness `oltp-open-loop-step-owner.js`, the adapters and the oracles are unchanged between 7b1541c9d and 19a9f218d (`git diff`, sub-investigation).
- The window basis for throughput: `committed / max(scheduledMs, drainMs)`.
- Latency quantiles count committed requests only.

**Different (MEASURED in code):**
- **TiDB** runs the graph in the harness (`APP_COORDINATOR`, `S/test/distributed/harness/scenario-b-configuration-registry.js:736`). It runs BEGIN, then one batched `SELECT … IN (…)` round per BFS level (≤3 levels, up to 3 pooled connections per worker), then COMMIT (`scenario-b-workload-adapters.js:1197-1222`). It writes nothing.
- **Lagrange** runs one `POST /risk/decision`, round-robin over the 7 nodes (`scenario-b-workload-adapters.js:976-992`). The graph runs server-side as about 5.4 call-cell invocations per decision.
- **Lagrange writes durably per decision** (verified at `S/src/runtime/service-runtime-lifecycle-operation-methods.js:748-763` and `S/src/runtime/request-cell-invocation-owner.js:413-433, 653-680, 732-771`):
  - Because the request cell has an `invocationId` and `durableFence !== false`, it goes through `invokeWithDurableFence`.
  - That path INSERTs a `wasm_operations` claim in state IN_PROGRESS before the driver runs and UPDATEs it to COMPLETED with the result afterwards.
  - Both writes go through `queryExecutor.executeInternal`. `wasm_operations` is single-partition `wasm_operations-p1` (`S/src/bootstrap/system-table-schemas-constants.js:158`).
  - TiDB has no equivalent write. The benchmark does not require one, but it is Lagrange's request-idempotency contract.

**Timing boundaries (MEASURED in code, `oltp-open-loop-step-owner.js`):**
- `intendedStartMs` is the open-loop schedule time.
- `issuedAtMs` is when the scheduler releases the operation.
- `workerQueueWaitMs` = `executionStartedAtMs − issuedAtMs`. Each worker serialises its own operations, so this is time spent behind the same worker's previous request.
- `executionElapsedMs` = completed − executionStarted. It covers the HTTP POST, oracle check and effect-summary build. Exec minus the HTTP timeline is p50 8-9 ms.
- `queueDelayMs` = executionStarted − intended.
- `latencyMs` = completed − intended (end to end).
- **The 47x compares exec p50 to exec p50, the same boundary on both sides.** TiDB's queueDelay p50 is ≤1.4 ms, so its exec and e2e are the same thing. The e2e ratio (221-235x) is inflated by Lagrange's own worker queueing.

**Offered rate, throughput and latency in this open-loop harness (MEASURED):**
- Each worker is due every W/rate: 800 ms in r001, 640 ms in r002.
- Lagrange exec is longer than that spacing, so every worker runs back-to-back and the harness degenerates to closed-loop with W in flight.
  - r002: in flight = 16 from t = 1 s to 9 s, then it drains to 0 at 18 s.
- Throughput then equals mean in-flight ÷ mean exec (Little's law), and the offered rate no longer matters.
  - **r001:** mean exec 4,097 ms. Per-worker busy time ranges from 12.1 to 49.1 s, and drainMs (49,657) equals worker 7's summed exec plus its start offset. Time-averaged in-flight is about 5.3 of 8, giving 5.3/4.1 ≈ **1.29/s**.
  - **r002:** mean exec 1,707-1,722 ms with about 12.1 of 16 in flight on average, giving ≈ 7.0/s.
- The r001 → r002 rise in throughput is 2x more workers × 2.4x lower mean exec × better worker balance.
- The lower exec in r002 is a cold-versus-warm effect:
  - r001 is the first window after deployment (`freshDeployment: true`).
  - It had 31 call-cell activations in the window.
  - Rebalancer runtime-service moves happened during the window.
  - Its tail is 11-18 s; its warmup had exec p50 3.7 s and max 47.7 s.
- It is not load: at 8 in flight, r001's p50 was about 2.0 s; at 16 in flight, r002's was about 1.4 s.
- **Throughput and e2e therefore do not measure capacity here. Exec is the fair service-time comparison.**

**Verdict:** exec p50 (about 47x) is like-for-like. Nothing found would explain more than about 2-3x of it. The known asymmetries:
- Lagrange's per-decision durable fence.
- The comparison runs on different days, VM instances and harness commits.
- n = 64 or 128 with one repetition, so p95/p99 rest on 3-6 samples.
- Lagrange's warmup is far too short for its convergence time.
- Both runs are labelled `comparable: false` (research class).

---

## 2. Exclusive critical-path decomposition from stageSpans

### Clock domains (MEASURED in code)

All four span timestamps (`issuedAtMs`, `queuedAtMs`, `runningAtMs`, `completedAtMs`) are taken by the **caller's** request-call bridge, using `performance.now()` on the caller node's main thread (`S/src/service/request-cell-call-bridge.js:113, 286-293, 360-361, 503, 546`).

- **What the boundaries mean:**
  - `issued` = `queued`: the bridge reserves the call.
  - `running`: just before `callCellInvoker.invoke`.
  - `completed`: when the invoke settles.
  - `queued→running` is not receiver slot admission. It is the bridge's own preparation, measured at p50 0 ms and max 4 ms.
  - Receiver slot wait, WASM time, SQL time and reduce time all sit inside `running→completed`.
- **Hosts:**
  - A root (`account`) span is stamped on the **request-cell replica host** (node 2, 3 or 6). That is not the HTTP ingress node and not the receiver.
  - A child span is stamped on its parent's **receiver** host (`producerNodeId`).
- **Comparable:**
  - Durations of any span, and differences between durations, since clock rates match.
  - Timestamps of siblings, which share a host.
  - A parent's timestamps against its children's when `parent.producerNodeId == parent.receiverNodeId` (a local dispatch).
- **Not comparable:**
  - A parent's running time against a child's issue time across hosts.
  - Any span timestamp against the harness clock.
  - Node processes started within about 2.6 s of each other, so offsets cannot be clustered to recover hosts (tried; one cluster).

### Method

- Tree: from `childInvocationId` and `parentInvocationId`, with the `#slot-N` suffix stripped. Every decision has exactly one root.
- `excl(s) = dur(s) − union(children intervals)`. Children are same-host, so the union is valid.
- `outside = HTTP timeline (client) − root dur`. Both are durations.
- Critical path (CP): follow the latest-completing child at each level. "Sibling residual" is the part of a parent's child-union not covered by that child.
- Aggregate work (the sum of all exclusive times) is reported separately from latency.

### Per shape: medians of each column, computed independently, so columns do not add up (MEASURED)

**r002** (w16, not fresh):

| shape | n | exec | outside | root call | CP excl L1 | L2 | L3 | L4 | sibling residual | work (Σexcl) | invocations |
|---|---|---|---|---|---|---|---|---|---|---|---|
| local-only | 16 | 1078 | 523 | 358 | 358 | – | – | – | 0 | 358 | 1 |
| one-remote-stage | 16 | 1320 | 437 | 400 | 161 | 135 | – | – | 0 | 400 | 2 |
| sequential | 15 | 1754 | 674 | 932 | 223 | 329 | 315 | – | 0 | 931 | 3 |
| fan-out | 15 | 1133 | 485 | 520 | 190 | 338 | – | – | 0 | 963 | 4 |
| nested-two-hop-fanout | 16 | 1405 | 416 | 900 | 188 | 289 | 328 | – | 0 | 1536 | 6 |
| nested-three-hop-chain | 16 | 1306 | 423 | 780 | 162 | 257 | 222 | 134 | 0 | 780 | 4 |
| nested-cycle-bounded-dag | 16 | 1685 | 439 | 1223 | 277 | 304 | – | – | 606 | 2574 | 10 |
| nested-wide-correlation | 16 | 1672 | 506 | 1236 | 226 | 394 | 496 | – | 0 | 2977 | 13 |

**r001** (w8, fresh):

| shape | n | exec | outside | root | L1 | L2 | L3 | L4 | resid | work | inv |
|---|---|---|---|---|---|---|---|---|---|---|---|
| local-only | 8 | 1582 | 697 | 255 | 255 | – | – | – | 0 | 255 | 1 |
| one-remote-stage | 8 | 1212 | 479 | 689 | 245 | 318 | – | – | 0 | 689 | 2 |
| sequential | 8 | 2285 | 589 | 1534 | 430 | 465 | 481 | – | 0 | 1534 | 3 |
| fan-out | 8 | 1154 | 567 | 780 | 364 | 443 | – | – | 0 | 1071 | 4 |
| nested-two-hop-fanout | 8 | 4476 | 600 | 3555 | 447 | 594 | 782 | – | 0 | 4648 | 6 |
| nested-three-hop-chain | 8 | 2257 | 521 | 1410 | 407 | 447 | 230 | 77 | 0 | 1409 | 4 |
| nested-cycle-bounded-dag | 8 | 4664 | 416 | 3838 | 259 | 242 | – | – | 1496 | 5750 | 10 |
| nested-wide-correlation | 8 | 4398 | 378 | 4047 | 199 | 350 | 1255 | – | 0 | 6701 | 13 |

### Additive means per decision (MEASURED)

| | r001 | r002 |
|---|---|---|
| exec | 4,097 | 1,722 |
| harness overhead | 12 (0.3%) | 10 (0.6%) |
| outside the root call | 597 (14.6%) | 599 (34.7%) |
| CP non-leaf exclusive | 1,742 (42.5%) | 565 (32.8%) |
| CP leaf | 1,229 (30.0%) | 440 (25.5%) |
| sibling residual | 517 (12.6%) | 109 (6.3%) |
| aggregate exclusive work (not latency) | 4,540 | 1,845 |
| invocations | 5.4 | 5.4 |

### Interval families (MEASURED)

- **Root overhead before the first child and after the last.**
  - The root's caller is the request cell. Its pre and post time is part of `outside` and cannot be split across hosts.
  - Inside call cells, only same-host local dispatches allow a split (r002 n=18, r001 n=8):
    - pre-first-child (invoker dispatch, slot admission, WASM up to its host call): p50 76 / 58 ms, min 26 / 22 ms.
    - post-last-child (rest of the WASM, emit, partial publish, reduce invocation, final snapshot): p50 62 / 73 ms, min 33 / 31 ms.
- **Per-child queued→running:** p50 0 ms, max 4 ms in both runs (bridge only; see clock domains).
- **Leaf call durations (a complete call RTT with no children).** r002, call-cell origin: p50 173 ms, min 41 ms.
  - Same-node leaves: p50 86, p10 50, min 42.5.
  - Remote leaves: p50 203.
  - Account as a leaf from the request cell (local-only): p50 323, min 61.
  - r001: same-node p50 125 / min 47; remote p50 311.
  - So network is not the cost. The same-node floor of about 42-50 ms is the intrinsic per-invocation cost.
- **Gaps between sequential children:**
  - Fan-out siblings are issued at the same instant (issue spread 0 ms; `fanOutMaxInFlight=3`).
  - sum/union of child durations is 1.5-2.4 for 3 siblings, so stragglers dominate.
  - In nested-cycle-bounded-dag, account's 6 children are two sequential fan-out groups. The second group issues p50 694 ms after the first (r002); the next-issued minus previous-completed gaps cluster around 0 (p90 +10 ms).
- **Reduce and finalization after the last child:** see post-last-child above. Per invocation, window telemetry gives `reduceMs` p50 bucket 33-65 ms, mean 103 ms (r002) and 114 ms (r001). Node 1's mean was 276 ms in r002.

### Warming within the window (r002, MEASURED)

| start offset | in flight | exec p50 | outside p50 | call-cell leaf p50 |
|---|---|---|---|---|
| 0-4 s | 15-16 | 2,211 | 855 | 442 |
| 4-9 s | 16 | 1,438 | 440 | 226 |
| 9-13 s | 12 | 1,216 | 410 | 151 |
| 13-18 s | 9 | 987 | 290 | 113 |

- The first two rows run at the same concurrency, so most of the drop is warming, not load.
- The best observed floors (all runs and phases): local-only decision 136 ms (r003 warmup, first request), outside 86 ms, call-cell leaf 41 ms.

### Previous claims re-checked (MEASURED)

- "account p50 751 / merchant 318 / device 242 / related 210 ms" are r002 inclusive span medians per stage name. That is correct arithmetic, but inclusive. Exclusive values: account (non-leaf) 201, merchant 271, device 201, related 208; leaf-only values 142-193.
- "Shard dispatch is >90% of call-cell time": r002 81.7%, r001 92.4%. It is a superset interval (it includes nested children and the remote execution) and does not localise the cost.

---

## 3. Source path of one `account` invocation

All references are under `S/src`. Each item is labelled **V** (verified by reading the code) or **I** (inferred). The path was traced by a sub-investigation; I re-read the items marked ✔.

### V2 dataset structure (V)

- b1 is V2. The request cell makes one call, `account` (`examples/scenario-b-risk-decision/lagrange.service.js:1387`).
- The account call cell issues all child calls from inside its own run (`lagrange.service.js:577-599, 871-915, 1046-1063`).
- Each nested parent therefore contains its subtree. This matches the span trees: every decision has one root, and merchant's parent is account's `#call-1#slot-1`.

### Steps (V unless marked)

1. **Request-cell slot is held for the whole tree.**
   - The guest calls the `call-binding` import.
   - The worker posts `host_call_request` and blocks in `Atomics.wait` until the main thread answers ✔ (`runtime/cell-host-call-protocol.js:228-241`).
   - The request-cell worker slot is held for the entire call tree.
   - The main thread runs `handlePoolHostCallRequest`, which spawns a scale-up slot if waiters exist ✔ (`runtime/wasi-component-cell-slot-pool.js:339-348`), then the bridge.
2. **Bridge.**
   - Outbound policy (awaited; a cache read, I).
   - Allocation; `issuedAtMs = queuedAtMs` ✔ (`service/request-cell-call-bridge.js:286`).
   - `runningAtMs` ✔ (`:546`), then `await callCellInvoker.invoke` ✔ (`:557-558`).
3. **Invoker.** ✔ `service/call-cell-invoker.js:625-751`.
   - Direct-replay passes through (no key).
   - Route resolve (sync cache). Ephemeral reduce token.
   - Shard plan: the host is the partition's **canonical leader only** ✔ (`service/call-partition-topology.js:89-93`). 1 shard in 682/682 window invocations (MEASURED).
   - Reclaim is skipped for ephemeral calls; `seedInvocation` is in memory.
   - `runBoundedShardDispatch`.
4. **Paged shard run.**
   - Page loop (`call-shard-paged-execution.js:679-739`), with `PAGE_ROW_BOUND = 32`.
   - Progress tracker, reduce lease and partial publish are in memory (`call-cell-ephemeral-reduce-store.js`).
5. **Transport.**
   - `call-cell-statement-adapter.js` → `cell-ingress-transport.js` → `service-dispatcher.js` → MessageRouter.
   - Local `deliverLocal`, or a WebSocket request with an ACK plus a separate SERVICE_RESPONSE.
   - Arguments and intent are hashed with SHA-256 per attempt.
6. **Receiver admission** (`node/runtime-service-call-cell-handler.js:695-723`).
   - Route/replica assert.
   - `await health()`, which **PINGs an idle worker over postMessage when no slot is busy** ✔ (`wasi-component-cell-slot-pool.js:660-679`).
   - Fences; parameter re-normalisation.
7. **Data read.**
   - **Opens a new better-sqlite3 read-only connection per view**, then BEGIN, WAL pin and a metadata read ✔ (`service/call-shard-read-view-accounting.js:218-233`, `call-shard-read-view-policies.js:162-179`).
   - Uncached prepares per page.
   - It is a local file read on the leader: no Raft, no ReadIndex.
8. **Worker WASM.**
   - The lifecycle invoke skips the durable fence for call cells (`runtime-service-call-cell-handler.js:534-535`; ✔ the check is at `runtime/service-runtime-lifecycle-operation-methods.js:748`).
   - Slot acquisition: a waiter queue, with scale-up via `spawnScaleUpSlot` ✔ (`slot-pool.js:303-337, 440-475`). Then postMessage INVOKE.
   - **For every in-flight invocation, including parents blocked in host calls, a CPU monitor calls `await worker.cpuUsage()` every 2 ms** ✔ (`runtime/wasi-component-cell-runtime.js:48, 557-566, 715-747`).
   - The instance is reused per worker ✔. A new slot compiles the core module inside the new worker (`new Worker`, glue `import`, `WebAssembly.compile`) ✔ (`runtime/wasi-component-cell-worker.js:433-452`). No compiled `WebAssembly.Module` is shared.
   - The guest is componentize-js (StarlingMonkey) without AOT (`service-component-build.js:37`; I on speed).
9. **Reduce is a second component invocation** ✔ (`service/call-invoker-retry-policy.js:609-673`).
   - Route preferring the **invoker's** node; ephemeral reduce lease.
   - `statementAdapter.invoke` with export `reduce`, through the same receiver admission, health and slot.
   - Then `recordCompleted` (only with `_admissionMeta`) and `publishFinalSnapshot` (ephemeral).
10. **Return.** The bridge writes the SharedArrayBuffer response and `Atomics.notify` wakes the parent worker.
11. **Decision persistence** ✔ (`runtime/request-cell-invocation-owner.js:413-433` claim INSERT, `653-680` driver then UPDATE COMPLETED, `732-771`).
    - 2 serial `executeInternal` SQL writes per decision to `wasm_operations-p1`.
    - The INSERT precedes the request-cell driver invoke, so it precedes slot acquisition (I from structure). The UPDATE follows release.

### Per account-stage invocation, warm, 1 shard, 1 page (b1)

| item | count | evidence |
|---|---|---|
| service RPCs (request/response) | 2 (run + reduce). Each is local or remote; 16% of call-cell-origin dispatches were same-node in r002 (MEASURED 88/555) | V + MEASURED |
| Raft writes / durable SQL | 0 (all coordination ephemeral). Window coordination writes = 0 | V + MEASURED |
| activation lease writes | 0 warm. Cold path: `publishActivationLease`, then retry every 250 ms for up to 60 s (`call-cell-invoker.js:99-102`). r001 window: 31 published; r002: 0 | V + MEASURED |
| worker WASM invocations | 2 (run, reduce) | V |
| health PINGs | up to 2 (when no slot of that pool is busy) | V |
| SQLite connection opens | 1 | V |
| timers | a 2 ms CPU sampler per in-flight invocation, plus deadline timers | V |
| sleeps on the warm path | none. Retry sleeps only on failure (route 250 ms ×5, stale 50 ms ×10, reduce failover 60 ms) | V |
| per decision (request cell) | 2 durable writes; 1 HTTP request; a probable forward hop to a request-cell replica (3 replicas: r1 on node 2, r3 on node 3, r2 on node 6 — MEASURED from node logs; 7 ingress nodes) | V + MEASURED |

### Why the first (account) stage costs several hundred ms

- **Mostly nesting (V + MEASURED).** The account span is inclusive of the whole subtree: inclusive p50 751 ms, exclusive p50 201 ms in r002.
- **The remaining exclusive cost is not durable coordination (MEASURED: 0 coordination writes) and not instantiation per invocation (V).** It is:
  - **(a) Fixed per-invocation work** on the critical path: two component invocations, two admissions, a SQLite open, and two transport legs. The same-node floor is 42-50 ms, so most of the floor is not network.
  - **(b) Queueing and slot scale-up under 16 concurrent decisions after idle reaping.** This is the early-window inflation (I: mechanism verified, magnitude unattributed).
  - **(c) Main-thread contention on each node.** All non-WASM work and Raft share one thread. Mean main-thread CPU was 62-78% while host CPU was 19-27%, but those averages are over 6-minute intervals that are not window-aligned (MEASURED). INFERRED: the main thread, not the host, is the saturated resource.
- **Slot holding (V):**
  - Each parent's worker is blocked in `Atomics.wait` for its subtree.
  - The host does the non-WASM work (reads, coordination, transport) without holding a worker, but every ancestor's slot stays held.
  - The request-cell slot is held for the full decision.
  - The pool is limited to 4 slots plus 4 parent-hold slots per binding per node, with 1 warm and a 30 s reap.
  - The request-cell pool on 3 replicas caps in-flight decisions at about 24. r003 at 32 workers failed with `parent-hold reserve exhausted`.

---

## 4. Telemetry quantification

### MEASURED

**Window-aligned call-cell telemetry, r002** (`observations.windowAlignedTelemetry.callCellTelemetry`, window 05:29:29.182-05:29:47.271):
- 682 invocations = **5.41 per committed decision**, 1 failed (`call_cell_target_stale`).
- `readyCellHits` 681; 0 activations.
- 1 partition per invocation; peak shard concurrency 1.
- Partial bytes 1,154,061 = **1.69 KB per invocation, 9.2 KB per decision**.
- `shardDispatchMs` mean 459 ms; `reduceMs` mean 103 ms (p50 bucket 33-65 ms, p90 ≤262 ms).
- By invoker node, reduce mean ranges from 58 (node 5) to 276 ms (node 1).

**r001:** 344 invocations, 5.38 per decision, 31 activations, reduce mean 114 ms.

**Raft, window-aligned** (`callCellTelemetry.clusterDelta.raftDurability`):

| | r002 | r001 |
|---|---|---|
| proposals submitted | 632 in 18.1 s (35/s); 4.9 per committed decision | 2,090 in 49.9 s (42/s); 32.7 per decision |
| synced commits | 1,818; mean sync 3.43 ms | 6,255 |
| apply slices | 1,833 tx, 3.5 s | |

- Proposals per second are nearly flat while decisions per second rose 5.4x, so most proposals are background (INFERRED).
- In r002, node 4 had 289 proposals against 32-101 elsewhere. INFERRED: node 4 is the `wasm_operations-p1` leader carrying the 2 fence writes × 128 decisions.

**Call-cell coordination writes and reads:** 0 / 0 in both windows.

**Event-loop gaps:**
- No watchdog gap events in any warmup or measurement window. The threshold is 1,000 ms (`Event loop gap watchdog started thresholdMs 1000`), so sub-second stalls are invisible.
- Tagged main-thread sync sections are about 3.0-5.5 s per 60 s per node: `raft_ready_persist`, `raft_take_ready`, `raft_follower_commit_apply_slice`, `publication_recovery_gate_snapshot_build`, `priority_recovery_planning_projection_build`. The `maxMs` field is a lifetime maximum, not per period.

**Background activity inside windows (node logs):**
- r001: 19 rebalancer moves of `runtime_service` entities, 34 "Handling CREATE_REPLICA for runtime service", 30 service lifecycle completions.
- r002: 47 "Raft leadership transition evidence" lines, 4 "Became leader" (system partitions such as `storage_reservations-p1`, `live_queries-p1`, `artifact_payloads-p1`, and one Scenario B partition), and 7 "Wait bound spent" on SWIM probes and ACKs (100-527 ms).

**Network:** RTT 0.12-0.37 ms average between nodes. No byte counters (`network.scope = round-trip-only`).

### NOT measurable from r5

- **transactionTelemetry is not window-aligned.**
  - Scenario B's `windowAlignedTelemetry` has no `preMeasurementNodes`, so `collectTransactionTelemetryWindow` falls back to the cursor taken before `executeWorkloadRun`. That cursor spans setup, dataset verification, warmup and measurement (`test/distributed/harness/raw-observation-transaction-telemetry.js:785-796`; `comparative-benchmark-campaign-runner.js:649-660`). r001 even includes the dataset load (29,055 QUERY_WRITE).
  - Its resource diagnostics cover 359 s (r002) or 2,492 s (r001).
  - So CPU time per decision, ELU in the window and READ/WRITE counts per decision cannot be derived.
- **Not measured at all:**
  - wasm_operations write latency;
  - request-cell slot wait and forwarding hop;
  - slot spawn counts;
  - worker CPU per export;
  - receiver phase timings;
  - per-request ingress node. The `endpoint` field wrongly says `10.166.15.234:5432` for every request; the harness actually round-robins HTTP across all 7 nodes.

### Instrumentation that would capture it (existing surfaces first)

1. **`GET /api/admin/diagnostics/call-cells`** (exists; harness already diffs it per window). Add:
   - an invoker `totalMs` that includes plan, seed and resolve (the invoker does not set `totalMs` today);
   - receiver-side admission, health, read-view-open, read, slot-wait and WASM phases;
   - slot-pool wait and spawn counters per binding;
   - worker `cpuDeltaUs` per export (run / reduce). It is read for the budget check in `wasi-component-cell-runtime.js:597-600`; per the sub-investigation it is not exported to telemetry.
2. **Request-cell telemetry:**
   - fence claim and complete latency;
   - request-cell slot wait;
   - ingress node vs request-cell node.
   - Carry these in `x-lagrange-runtime-execution-trace` alongside a per-span `producerNodeId` for root spans.
3. **Scenario B `windowAlignedTelemetry`:** capture `preMeasurementNodes` and resource diagnostics at the window start, as Scenario A's `captureWindowAlignedPreMeasurementCursor` already does (`raw-observation-transaction-telemetry.js:399-420`).
4. **Event-loop delay:** a window-aligned histogram (p50/p99) instead of the 1 s watchdog.
5. **One CPU profile of a node during a Scenario B window.**
   - The existing `cpu-prof-7node-*` profiles are formation-phase captures at 07de98b59, 20657a6fa and 381ce2906, ancestors 5-7 commits behind 19a9f218d.
   - The 381ce2906 profile has 0% self time in call-cell or request-cell files.
   - They cannot attribute decision cost.

---

## 5. Ranked improvement candidates

Cost figures are MEASURED where stated. Savings are INFERRED unless noted. No durable write is proposed for removal.

| # | candidate | measured cost | expected saving | correctness risk | witness cost |
|---|---|---|---|---|---|
| 1 | **Measure warm steady state and keep it warm.** Protocol: warmup until per-quartile exec is stable, no >30 s idle gap before the window, rebalancer quiescent. Product: keep active pools' slots across the 30 s reap, or raise `minWarmSlots`; compile once and share the `WebAssembly.Module` with new workers. | At 16 in flight, exec p50 2,211 → 1,438 ms and leaf p50 442 → 226 ms between consecutive windows. r001 had 31 activations and 19 rebalancer moves in its window. | About 30-50% of reported exec p50 (1,386 → about 1,000 ms; late-window p50 987 ms) | Protocol: none. Pool/TTL: memory only. Module sharing: low (same bytes, per-worker instance) | Low: one rerun plus slot-spawn counters |
| 2 | **Fuse the reduce of single-shard invocations into the shard run on the receiver.** Today every call runs a second component invocation with its own admission, health and slot, and possibly a remote leg. | reduceMs mean 103 ms, p50 bucket 33-65 ms, × 5.4 per decision. On the critical path, 1-4 hops per decision. 100% of window invocations were single-shard. | About 30-100 ms per critical-path hop warm, more under load. Roughly halves WASM invocations and slot occupancy. | Medium: reduce(partial) must stay the guest's reduce output (run it, don't skip it). The exact-partial-set witness and `publishFinalSnapshot` must still hold. Bridge calls are ephemeral, so no durable consumers. For keyed/direct calls, durable `call_cell_reduce_slots/results` and `recordCompleted` replay must be preserved. Leave those on today's path. | Medium: oracle digests unchanged across the Scenario B corpus; reduceMs and leaf-floor deltas |
| 3 | **Split and shrink "outside" (599 ms mean, 35% of exec).** First instrument it (§4 item 2). Then: (a) place request-cell replicas on all ingress nodes, or route ingress to a local replica, to remove the forward hop and spread slot load (3 replicas today, cap of about 24 in flight); (b) spread `wasm_operations` beyond a single partition (one Raft leader, probably node 4, serialises 2 writes per decision); (c) for request cells, write the claim and the outcome without a separate IN_PROGRESS round only if an owner decision allows it. | outside p50 485 ms, floor 86-108 ms. The fence-write cost is unmeasured. | Unknown until split. The floor bounds the fence pair to ≤ about 80 ms at idle. | (a) low. (b) medium: authority is `runtime/request-cell-invocation-owner.js`. Consumers are idempotent replay and duplicate detection (`createInvocationClaim` / `resolveInvocationClaimState` / `rearmSafeInvocation`), the consensus-creation restart inventory that scans PENDING/IN_PROGRESS rows in the same table (`service/service-consensus-creation-intent.js:297-325`), the retention pruner (`control-plane/operational-system-table-retention-workload-pruners.js:437-460`), and CDC policy `CONTROL_NO_INTERNAL_PROPAGATION` (`cache/cdc-table-policy.js:403`). (c) high: changes crash/replay semantics of the idempotency contract and needs an owner ruling. | Medium |
| 4 | **Stop sampling `worker.cpuUsage()` every 2 ms while a worker is blocked in a host call**, or use an adaptive interval. CPU is not consumed in `Atomics.wait`; the final `cpuDeltaUs` check still enforces the budget. | Unmeasured. With about 10-20 in-flight invocations per node, this is about 5-10k async calls/s on the main thread (I). | HYPOTHESIS: reduces main-thread contention for every phase | Low-medium: CPU-budget enforcement granularity for runaway guests must be preserved | Low: a microbench of ELU vs in-flight invocations |
| 5 | **Trim per-invocation admission.** Skip the health PING when a slot answered recently; pool or reuse read-only SQLite connections, or cache prepared statements per view where snapshot pinning allows. | Inside the 42-50 ms same-node floor; split unmeasured | A few ms per invocation (I) | Low-medium: liveness detection must stay (worker exit/error events). Read views must keep per-view WAL snapshot pinning. | Low once receiver phase timings exist |
| 6 | **Background main-thread load in measurement windows.** Rebalancer runtime-service moves, leadership churn, readiness and recovery projections. | 3.0-5.5 s per 60 s of tagged sync per node; r001/r002 window events listed in §4 | Tail and variance (I) | n/a (protocol: quiesce, or report it) | Low |
| 7 | **Structural: the same-node per-invocation floor of about 42-50 ms** (two component invocations in interpreted StarlingMonkey plus host plumbing) times 1-4 critical-path hops plus a request-cell floor of about 100 ms. | Floor decision: local-only 136 ms vs TiDB 30-43 ms for the whole mix | Parity needs about 10x on the per-invocation floor. Items 2, 4 and 5 plus guest AOT (weval) are the levers; guest CPU per export must be measured first. | varies | High |

**Recommended order:**
1. Instrument: §4 items 1-3, which are cheap and existing surfaces.
2. Rerun at warm steady state (item 1).
3. Then decide between items 2 and 3 using the split numbers.

Any change to product behaviour (pool policy, reduce fusion, fence layout) goes through the Quest workflow with independent verification.

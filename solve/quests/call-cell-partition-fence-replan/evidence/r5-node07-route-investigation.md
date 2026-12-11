# P0b: node-07 `node_not_in_target` and the r002 `request_cell_route_unavailable` 503

Investigator: read-only subagent. Nothing in the repository was modified. No clusters, Docker, lab or cloud
resources were touched.

- **Source:** clean origin/main `19a9f218d21289edd0a51914a680f2c419dd2eb5` at
  `/mnt/data/peter/projects/.worktrees/fix-split-unconfirmed-recovery-20261211`. HEAD was verified.
- **Evidence directory:**
  `E=/home/peter/.gemini/antigravity-cli/brain/3172c98b-4ca6-422c-9281-8f6f8dc06d23/scratch/gcp-xover7-lagrange-19a9f218d-r5`.
  The node logs are under `$E/gcp-xover7-lagrange-19a9f218d-r5-20261211-r003/node-logs/`. Those logs are cumulative
  and cover r001 through r003.
- **Scratch helpers and derived tables:** `/tmp/claude-1000/s/049555371992/scratchpad/p0b/`.
  - `win.py`: windowed grep across nodes.
  - `spans.py`: per-request stage spans.
  - `r002-spans.txt`: stage spans for r002.
  - `n07-binding-moves.txt`: all 116 n07 binding-service moves.

## 0. Answer in one paragraph

The 503 on `measurement:3:5` was not caused by node 07 or by its 39 `node_not_in_target` removals.

- **What happened (CONFIRMED):**
  - The first child call (account stage) was dispatched by the request Cell on n06 with a stale data-local shard
    host.
  - n06 chose n01 as the leader of `tbl-83bc…_p_1e4240e9_left`. Raft had moved that leader to n05 about 2 s earlier.
  - n01 correctly refused the call before execution with `call_cell_target_stale`
    (`staleKind=PARTITION_FENCE`, invoked=false, retrySafe).
  - No layer re-plans a partition-fence refusal: invoker, statement adapter, retry policy, direct-call replay and
    request bridge all pass it through. The refusal was therefore translated into host `target_unavailable` and then
    HTTP 503 `request_cell_route_unavailable` (RETRYABLE, `invoked:true`).
  - The `invoked:true` refers to the outer request guest, which did run.
- **What it was not:** capacity was available. The account binding had a ready replica on all 7 nodes. 50d9-r13 on
  n05 served this exact partition 0.6 s later.
- **Why n07 appears at all (CONFIRMED):** n07 is the only node emitting `node_not_in_target`. It is the
  runtime-service rebalancer owner because it leads `service_definitions-p1`. Its 39 removals are surplus or
  expired-pin removals in three bursts. None falls within ±2 min of the 503.
- **What does matter about n07:**
  - Its planning was blocked by control-plane readiness during r002.
  - Its removals cause remove→re-add thrash between and across runs (7-17 s within r001; 264-309 s across r002→r003).
  - That thrash coincides with r003's warmup slot-pool failures. This is an overload interaction, and it is a
    HYPOTHESIS.

## 1. The failing request: CONFIRMED

| Fact | Evidence |
|---|---|
| Client view: `measurement:3:5` (sequential account→merchant→device) started 05:29:38.906Z and ended 05:29:39.227Z (321 ms). Ingress was n01. Result: HTTP 503 `{"classification":"retryable","code":"request_cell_route_unavailable","error":"Lifecycle invoke failed for service 'binding-service-8fcc…-r2' (runtime: wasm_component): Binding call target is currently unavailable","invoked":true}` | `$E/raw-observations.ndjson` (r002); `r002-spans.txt:99` |
| The request Cell replica was 8fcc-r2 on n06 (CREATE_REPLICA r2 handled on n06 at 05:15:12) | n06 log |
| Only one "delegated call-cell invocation failed" line exists in all logs for all runs: n06 `lagrange-node-f9ebafba9591.log` line 6182 at 05:29:39.121Z, level 40 | grep across all 7 logs |
| That line carries callChain depth 1, ordinal 1, branch `single-1`, source 8fcc, target binding `account-risk--call--evaluate-account`. Code `call_cell_target_stale`; message "Call Cell shard partition ownership or topology epoch moved after dispatch: tbl-83bcc43dfc53f0f0e5df5308d4ce797b_p_1e4240e9_left (host=…05 fenceHost=…01 node=…01 state=NORMAL ver=16/16 fenceVer=16/16)" | n06 L6182 |
| How to read the detail, per `src/node/runtime-service-call-cell-fence.js:67-85`: `fenceHost` is the dispatcher's (n06's) choice, n01. `node` is the receiver, n01. `host` is the receiver's current canonical leader, n05. The versions match. The refusal is a pure leader-identity move, not an epoch or split change | fence.js:26-28, 67-75, 82-85, 93-102 |
| The fence runs in `admitCallCellInvocation` (`runtime-service-call-cell-handler.js:707`), before `invocationStarted = true` at :765. The account guest never ran, so the child is invoked=false | handler.js:707, 765 |

## 2. Why the target was "unavailable"

### 2a. Leadership move of `p_1e4240e9_left`: CONFIRMED

The cohort is a41cb on n01, d50cbe on n05 and 6f7e on n07.

| Time (Z) | Node | Event |
|---|---|---|
| 05:29:32.738 to 36.762 | n01 | n01 log gap of about 4 s. The sync sample at 32.738 shows `raft_ready_persist` maxMs 656 and `raft_follower_commit_apply_slice` maxMs 1771. RSS was 3541 MB and heap total 930 MB |
| 36.4 to 36.9 | followers | Followers of six n01-led groups lost the leader simultaneously: artifact_payloads-p1, live_queries-p1, p_37370f6e_left, p_5a9c272b_right, p_1e4240e9_left, p_8aa2152e_left |
| 36.904 | n05 L6664 | n05 observed that the leader a41cb (n01) was lost |
| 37.135 / 37.165 | n05 | n05 campaigned and won (term 3). It logged "Became leader" at 37.430 (L6669) |
| 37.267 | n01 | Message-router ACK wait of 527 ms (n01→n04) |
| 37.599 | n01 | n01 registered its own demotion (follower, new leader unknown) |
| 37.853 | n01 L8795-8796 | n01 observed the new leader d50cbe (n05) |
| 38.152 / 40.300 | n05 L6672 / L6676 | Participant release `release_drain_pending` (generation n01/a41cb, conn 73, admission 704, applied=commit=54), then `cut_over` |
| **39.121** | **n06 L6182** | **The dispatch to n01 was refused (`host=n05`)** |
| 39.227 | client | 503 |

- The harness role-change record for r002 contains exactly 4 leader changes. One of them is
  `p_1e4240e9_left n01→n05`.
- There was no event-loop-gap line of 1000 ms or more after 05:03.
- **HYPOTHESIS:** an n01 stall under the 1 s watchdog threshold (persistence or apply slices, memory pressure,
  ingress load: n01 was the HTTP ingress for every harness request) delayed heartbeats and tripped follower election
  timeouts across all n01-led groups.

### 2b. Capacity was available, so this was not missing capacity: CONFIRMED

- The account binding (50d9) had replicas on all 7 nodes during r002: r10@n01, r11@n03, r12@n04, r13@n05, r14@n06,
  r15@n02 and r5@n07.
- r13@n05 served the same partition right after the failure, in `measurement:14:5` (39.841), `12:6` (40.338), `7:7`,
  `5:8`, `15:8` and `16:8` (`r002-spans.txt`).
- n07 executed no binding moves between 05:28:16 and 05:32:55.
- n07's runtime-service rebalancer was held back during r002. n07 logged "Waiting for local control-plane mutation
  readiness before planning background rebalancing" at 05:28:24-05:30:02 and 05:32:53, with:
  - delayMs 75000, 93750, 120000;
  - failedDimensions `controlPlaneWritable` and `metadataPublicationHealthy`;
  - reasonCodes `planning_snapshot_refresh_pending`, `control_plane_write_unhealthy`, `metadata_publication_degraded`.
- No replica was removed or moved around the 503. The activation-thrash hypothesis is falsified as the direct cause
  of this 503.

### 2c. Why n06 still named n01: HYPOTHESIS (code-supported)

- The dispatcher's choice comes from `CallPartitionTopology.resolveShardHost`
  (`src/service/call-partition-topology.js:76-116`). It uses `routingSnapshot.canonicalLeaderNodeId` from the
  CDC-visible routing snapshot.
- Partition members project their own canonical-leader view locally
  (`src/partition/partition-service-metadata-delivery-methods.js`: election at 80-130,
  `clearLocalCanonicalLeaderNodeIdIfOwned` at 139-180, `applyLocalCanonicalLeaderObservation` at 347).
- n06 is not a member of `p_1e4240e9_left`. It learns the leader only from the durable `partitions` row or `services`
  rows via CDC. n01 (a member) had already switched to n05 at 37.853. n06 had not by 39.121.
- Context during the window:
  - The `partitions-p1` and `service_definitions-p1` leader was n07. The `services-p1` and `call_activation_leases-p1`
    leader was n01, the stalled node.
  - n07 reported control-plane writes and metadata publication degraded.
  - Readiness `freshness_not_current` on n01, n02 and n03 around 39-40 s showed inheritedRecordAgeMs of about
    10-11 s.
  - n06's "CDC catch-up hydration completed" ran at 29.688, **39.719** and 44.846. n01's ran at 31.910, 37.287 and
    42.743.
- **Evidence gaps:**
  - Which row (`partitions` or `services`) carried the n05 leader to n06.
  - Exactly when n06's view converged.
  - The CDC row logs are throttled ("suppressedSinceLastEmit"), and no per-row leader update is logged.

### 2d. Missing re-plan, a genuine defect: CONFIRMED from code

| Layer | What it does with partition-fence TARGET_STALE |
|---|---|
| `src/service/call-cell-routing-contract.js:14-22` | Comment: PARTITION_FENCE "requires an outer re-plan (never mid-slot retry)". `callFailureProvesNoExecution` (270-278) and `deriveCallOutcomeClass` (295-328) make it RETRYABLE_STALE_TARGET, `retrySafe=true` |
| `src/service/call-invoker-retry-policy.js:1-10, 166-185, 380-406` | `canRetryHostCellReplicaStale` requires `staleKind===REPLICA`. `handleShardDispatchFailure` rethrows |
| `src/service/call-cell-statement-adapter.js:~420-426` | `canRetry` is false when `partitionFence` is present (line 423) |
| `src/service/call-cell-invoker.js:470-500, 512-547, 647` | `invoke` plans once. `planInvocationShardsWithRetry` retries only ROUTE_UNAVAILABLE during planning. No outer re-plan loop exists |
| `src/service/call-direct-invocation-replay.js:395` | `executeWithDirectCallReplay`: no re-plan |
| `src/service/request-cell-call-bridge.js:101, 475-485` | Logs the failure, then `bridgeFailure(mapCallErrorCodeToHostCode(...), retrySafe)`. TARGET_STALE becomes `target_unavailable` (`request-cell-fanout-contract.js:77-78, 110-111`). Called once |
| `src/node/runtime-service-request-cell-handler.js:86-139, 611, 645` | `target_unavailable` maps to ROUTE_UNAVAILABLE/RETRYABLE, then 503 (`request-cell-routing-contract.js:29, 54`). `invocationStarted=true` at :611, before the guest, so `invoked:true` |

- The docs promise more than the code does:
  - `docs/execution-semantics.md:93-101`: automatic retry when the failure is retryable, non-execution is proven and
    budget remains.
  - `:263-265`: "A stale target detected before guest execution ... may be re-resolved within the retry budget".
  - `:311`: "Target stale ... Retryable after re-resolution".
- The code never re-resolves a partition-fence staleness. Doc and code disagree. The routing-contract comment's
  promised "outer re-plan" does not exist.
- Existing tests pin this fail-fast behaviour:
  - `test/service/call-cell-removing-replica-pre-exec-retry.test.js:265-382` asserts
    `dispatches === 1, 'partition-fence TARGET_STALE never retries'`.
  - `test/service/cell-ingress-removing-replica-failover.test.js:558-578, 825-827` asserts "fail closed with 0
    retries".
  - A fix must change these deliberately. They are not regressions to work around.

**`invoked:true` is accurate but ambiguous to the client.** The outer request guest did start. The child call was
proven not executed, but the 503 body cannot express that. Whether the harness should retry a RETRYABLE 503 with
`invoked:true` depends on outer idempotency. The http-to-call composition proof claims durable invocation-fence replay
for the outer call. The harness retry policy was not fully inspected (`scenario-b-workload-adapters.js:1015` reads
`meta.retry?.attemptCount`); that is an evidence gap.

**The refusal itself was correct and must not be bypassed.** The defects are:

1. A non-member dispatcher's canonical-leader view lags Raft by more than 2 s under control-plane or metadata
   degradation.
2. A proven-unexecuted, retry-safe partition-fence refusal is never re-planned within the call deadline.

Defaults in code differ from the docs:

| Setting | Code | Docs |
|---|---|---|
| `DEADLINE_MS` | 90000 (`call-cell-invocation-setup.js:74`) | 30,000 (`docs/execution-semantics.md:286`) |
| Activation `WAIT_MS` | 60000 (`call-cell-invoker.js:101`) | not checked |
| `ACTIVATION_LEASE_MS` | 120000 (`call-cell-invocation-setup.js:70`) | 60,000 (`docs/execution-semantics.md:293`) |

Whether the GCP deployment overrides these tunables is an evidence gap.

### 2e. Side observation: HYPOTHESIS, owner is serving authority

- `measurement:10:7` (start 37.813, 1206 ms) executed its account stage on n01/r10 for `p_1e4240e9_left`
  (`r002-spans.txt:138`). Raft had already moved leadership to n05 at 37.165.
- If the n01 stage ran before n01's local view flipped (37.599 or 37.853), the receiver fence follows the canonical
  view rather than live Raft role. A demoted replica can then serve in that lag window.
- The partition was idle (applied=commit=54), so no stale read is evidenced here.
- **Evidence gap:** the exact stage execution time on n01 is not in the spans.

## 3. The 39 n07 `node_not_in_target` observations

### Common facts: CONFIRMED

- All 39 are emitted only on n07 (`lagrange-node-08f8ae7a6d13.log`; 0 on n01-n06), subsystem rebalancer,
  "Executing rebalancing move" (`src/rebalancer/unified-rebalancer-follow-up-move.js:727`).
- All are `entityType runtime_service`, `moveType remove`, on the four call bindings only:
  - account `50d9…`
  - merchant `4f32…`
  - device `d478…`
  - related `790f…`
- None is on the request binding 8fcc.
- Each removal is preceded by "Suboptimal rebalancing state … desiredTargetReplicaCount 3, healthyReplicaCount N"
  and "Starting rebalancing currentCount N targetCount 3", with `moveLimit 1`.
- Mechanism:
  - `move-planner-move-calculation-methods.js:~600-640`: a node absent from the target set gives NODE_NOT_IN_TARGET.
  - `replica-placement-cure-policy.js:64, 124-127`: that maps to REMOVE.
  - The target set is the base N=3 plus live activation pins (`unified-rebalancer-policy-scheduler-methods.js:80-105`;
    `call-activation-lease-owner.js:126-139`, `lease_expires_at > nowMs`).
- n07 is the emitter because it leads `service_definitions-p1`, which gates runtime-service rebalancer ownership
  (`src/bootstrap/shared/runtime-service-rebalancer-setup.js`).
- n07 is not lagging CDC and is not a move target. It removed its own replicas (device f-r5, merchant f-r4, account
  2-r5, device -r12, related 4-r7) the same way as others'.
- Of the 116 n07 binding moves: 70 were `add increase_replica_count`, 39 `remove node_not_in_target`, 6
  `replace_replica`.
- The full table pairing each removal with its prior create and next re-add is reproducible from
  `p0b/n07-binding-moves.txt`.

### Grouping by cause

- **A1. Base-placement surplus once pins appear: 2 removals, CONFIRMED timing, HYPOTHESIS cause.**
  - Account r1@n05 (05:16:48.420, op `pl-…-4796-0`, completed 05:16:51.997) and merchant r1@n02 (05:17:01.331).
  - Both replicas were created at 05:14:45-52, during deployment, before any activation lease existed.
  - The first lease insert was 05:15:53.607 (`call_activation_leases` CDC inserts, n01 and n07).
  - With 120 s (or even 60 s) leases, no lease could have expired by 05:16:48. So these are not expiry removals.
  - **HYPOTHESIS:** pin-forced ADDs on shard-host nodes made `currentCount > 3`, and unpinned base replicas fell
    outside the target set.
  - Both nodes were re-added 64-82 s later.
- **A2. Warmup-lease expiry racing r001 measurement traffic: 8 removals, 05:18:06-05:18:40, CONFIRMED thrash.**
  - Warmup and ingress leases were inserted 05:15:53-05:16:37. The r001 measurement window was 05:18:03.5-05:18:53.
    New leases were inserted at 05:18:05, 12, 18, 24, 31 and 38.
  - Removals were followed by re-adds 7-17 s later:

    | Binding | Node | Removed | Re-added | Delay |
    |---|---|---|---|---|
    | device | n05 | 06.670 | 16.037 | 9 s |
    | related | n02 | 07.778 | 18.670 | 11 s |
    | merchant | n05 | 13.165 | 29.727 | 17 s |
    | merchant | n06 | 22.433 | 37.008 | 15 s |
    | device | n04 | 23.961 | 34.033 | 10 s |
    | related | n03 | 26.167 | 42.428 | 16 s |
    | device | n03 | 40.888 | 47.645 | 7 s |

  - Account r3@n04 (05:18:33) was not re-added until r002 warmup.
  - **HYPOTHESIS:** a REMOVE was decided on a planning snapshot that had not yet seen a freshly inserted lease or
    renewal.
  - **Gap:** lease row expiry timestamps are not logged.
- **B. Post-r001 lease expiry: 14 removals, 05:20:10-05:20:46, CONFIRMED timing.**
  - The window closed at 05:18:53. The last r001 lease inserts were 05:18:05-05:18:38.
  - With a 120 s lease, expiry falls at 05:20:05-05:20:53, which matches the removals within about 5-8 s. A 60 s lease
    would put expiry about 60 s earlier than observed.
  - This is consistent with the code default of 120,000 ms, not the documented 60,000 ms.
  - Most were re-added 425-465 s later in r002 warmup; 3 were never re-added.
- **C. Post-r002 lease expiry, delayed by n07's control-plane readiness hold: 15 removals, 05:32:55-05:33:17,
  CONFIRMED.**
  - The r002 lease inserts ended 05:29:37.9 and the window closed 05:29:47.181.
  - n07's planner was held 75 s, then 120 s ("Waiting for local control-plane mutation readiness").
  - Some REMOVEs were deferred with `remove_safety_blocked` / "operation ledger is unavailable for removal
    arbitration".
  - This group includes account `-r10`@n01 (05:33:00.841), the replica that issued the 503 refusal, removed about
    3.5 min after the 503.
  - 12 of 15 were re-added 264-309 s later during r003 ingress and warmup (05:37:39-05:38:12).
  - r003 warmup failed in that same window with 8 "Binding slot pool parent-hold reserve exhausted" errors on
    8fcc-r2/r3 (`src/runtime/wasi-component-cell-slot-pool.js:26`).
  - The overlap with cold re-activation is a HYPOTHESIS for the slot-pool investigator.
  - Warmup latency for comparison:

    | Run | p50 | p90 | max |
    |---|---|---|---|
    | r001 | 8.5 s | 43.9 s | 47.7 s |
    | r002 | 6.8 s | 28.0 s | — |
    | r003 | 12.6 s | 43.6 s | — (8 failures) |

    These latencies are consistent with activation waits (activation `WAIT_MS` 60 s).

None of A1, A2, B or C touched the 503. In r002 n07 performed no binding moves from 05:28:16 to 05:32:55.

## 4. Unavailable capacity versus erroneous refusal

| Observation | Class |
|---|---|
| 503 `measurement:3:5`, n01 refusal of n06's dispatch | **Correct refusal of a stale dispatch.** Capacity existed on n05. The error is in the dispatcher's lagging canonical view plus the missing re-plan. Not capacity loss, not a bad fence |
| 39 `node_not_in_target` removals | **Policy-correct given the inputs** (expired or absent pins, surplus beyond 3). They produce avoidable thrash: A1 and A2 within one run, C across runs. Not a refusal on the request path |
| r002 `measurement:4:2` 502 (05:29:31.659), r003 warmup 8× 502 | **Genuine capacity refusal** (slot-pool parent-hold reserve). Owned by the other investigator |

## 5. Proposed deterministic witness (seven nodes, in process, no cluster)

The witness reuses production seams.

- **Base:** `test/integration/call-cell-two-node-deployment-fixture.js`. It has `seedTableRouting` with
  `hostByPartition` (lines 326-350) and `composeTwoNodeDeployment` (466+). It uses the real RuntimeServiceHandlerSetup,
  attachCallCellInvoker, SQLQueryEngine and real WASI cells.
- **Request layer:** layer the request Cell and bridge as in
  `test/integration/http-to-call-composition.integration.test.js`.
- **Extension needed:** a per-node SystemTableCache. The fixture currently seeds one shared cache. Without it the
  dispatcher and receiver cannot hold divergent canonical views.

**State.**

- Nodes n01-n07.
- Partition P (version 16, NORMAL) with cohort {n01, n05, n07}.
- Account call binding with a ready replica on every node.
- Request Cell on n06, which is a non-member.
- Canonical leader views:

  | Node | View of P's leader | How it got there |
  |---|---|---|
  | n06 | n01 | stale CDC |
  | n01 | n05 | local projection after demotion |
  | n05 | n05 | |
  | n07 | n05 | |

- Count guest executions per node.

**Positive case (fails today, must pass after the fix).**

- n06 dispatches to n01, which refuses with TARGET_STALE / PARTITION_FENCE, invoked=false.
- n06's cache then receives a partitions-row upsert naming n05 within the budget. Trigger it from the test's injected
  clock or CDC seam after the first refusal.
- Expected: the invoker re-plans, `resolveShardHost` returns n05, the fence admits, the account guest runs exactly
  once on n05 and zero times on n01, and the HTTP result is 200.
- Today's expected result is the 503 `request_cell_route_unavailable`. That is the regression witness.

**Negative controls.**

1. The dispatcher view never converges within budget. Expect a typed retryable failure after a bounded number of
   re-plans, invoked=false, and no busy loop.
2. The new leader has no ready Cell. Expect HOST_CELL_UNAVAILABLE, then an activation lease published and a wait.
   Reuse `test/integration/data-local-call-missing-cell-activation.integration.test.js`.
3. P is non-NORMAL (splitting) or the version moved (fenceVer≠ver). Expect refusal, and no re-plan until the version
   advances in the dispatcher's own view.
4. `staleKind=REPLICA`. The existing 50 ms×10 path must be unchanged
   (`call-cell-removing-replica-pre-exec-retry.test.js`).
5. The failure is ambiguous, or happens after execution (invoked=true at the child). Expect no retry.
6. The call deadline is exhausted. Expect no retry.
7. The dispatcher re-plan must never construct a fence from the refusing node's `host=` hint. The fence must come
   from the dispatcher's own view, so the receiver fence is not weakened.

**Rebalancer-side witness, for A1, A2 and C thrash.** Extend `test/rebalancer/call-activation-pin-planning.test.js`
or `runtime-service-placement-stability-witnesses.test.js` (W2 pin accounting, W3 freshness deferral). Use the real
UnifiedRebalancer policy pass over seven nodes:

- A lease expires at T, and a fresh lease for the same (binding, node) is inserted at T+δ, before the REMOVE
  executes. Expect no REMOVE, or a cancelled REMOVE.
- Control: no fresh lease. Expect REMOVE.
- Related existing tests:
  - `failed-replica-remove-precedes-pinned-add.test.js`
  - `move-planner-runtime-service.test.js`
  - `replica-placement-cure-policy.test.js`
  - `test/service/call-activation-lease-renewal-on-hit.test.js`
  - `test/bootstrap/runtime-service-rebalancer-owner.test.js`

## 6. Evidence gaps

- Which CDC row carried the n05 leader to n06, and when n06 converged. CDC logs are throttled.
- The exact execution time of `measurement:10:7`'s account stage on n01, needed for 2e.
- Lease row `lease_expires_at` values. They are not logged, so A2 and B timing is inferred from insert times.
- Whether the deployment overrides the activationLeaseMs or deadline tunables.
- The harness retry policy for a RETRYABLE 503 with `invoked:true`.
- The root cause of n01's 4 s log gap or stall. No event-loop-gap line was logged; the threshold is 1 s.

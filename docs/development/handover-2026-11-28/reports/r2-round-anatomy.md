# R2: anatomy of one consensus round, and what brings it to single-digit milliseconds

Investigator report, 2026-11-28, code at `ab347e962`; no product line was instrumented (wrapping
from outside, the `nodes` sampler, the inspector of unmodified nodes, telemetry export `bbac92457`).
**[V]** measured or read in code, **[I]** inferred. Raw outputs and scripts: `lab/r2-round-anatomy/`
(`tv-a1/` base image, `tv-t1/`, `tv-t2/` telemetry image). Interim: `reports/r2-interim.md`.

## 0. Answer in short

1. **The consensus round itself costs about 6 ms. The other 45-70 ms of an observed round is
   queueing on the event loop of the node that leads the coordinator tables.** In-process (real
   runtime owner, durable store, WASM core, three replicas) a round is p50 6.2 ms: two fsyncs
   1.5 ms and two `setTimeout(0)` drain waits 2.3 ms. On the real one-host cluster a round costs
   `R = 6.3 + k D`. Here D is the measured loop delay of that leader node; k = 2 when the SQL
   endpoint is the leader, and about 4.5 when the metadata write is routed. With 1 / 2 / 4
   clients, D = 5.7 / 17.5 / 64 ms, and the round follows: 19 / 38 / 132 ms. The model holds
   within 14 % in 7 conditions. [V inputs, I model]
2. **The loop is full because the transactions put roughly 3x more consensus work on it than
   the protocol needs.** 100 one-row write transactions committed **36.8 entries each**: 13 for
   the protocol (R1 counts 12) and **23.4 in the three message groups**. Those 23.4 carry the
   internal cache propagation of `sql_transactions` and `sql_transaction_participants` rows
   (`src/cache/cdc-table-policy.js:187-205`). One sequential client already raises the leader's
   ELU from 0.47 to 0.96, i.e. about 125 ms of leader-loop time per one-row transaction.
   - Profiles show every node blocked ~17 % of wall time in synced commits.
   - On the leader, CDC code takes 18-25 %, raft stepping, ticks and WASM about 30 %, transport
     11-18 %.
   - The idle background alone is ELU 0.41-0.47 on every node, at 2.6 entries/s.
   [V]
3. **c, a statement with no round:** `SELECT 1` 0.8-0.9 ms and an autocommit point read
   2.2-2.6 ms on an idle cluster; 1.5 / 3.4 ms with 2 clients; 16 ms while the endpoint's loop
   is saturated. Statements inside a transaction cost 5-15 ms, because each participant hop
   queues on the same loops. [V]
4. **Floor on this architecture:** about 6 ms per round on a lab NVMe host, made of two synced
   commits in sequence, two 1 ms timer clamps and 0.7 ms of CPU. Without the clamp it is about
   3.8 ms (in-process measured 3.2), and with the leader persisting in parallel about 2.4 ms.
   A cloud network disk adds 2 x (its fsync - 1.4 ms). The floor only holds while the leader's
   loop stays below about ELU 0.6. [V parts, I sums]
5. **Levers, in order** (section 4):
   - stop propagating coordinator rows through message-group consensus;
   - spread coordinator leadership, with each session's coordinator on its metadata leader;
   - group-commit or move synced commits off the loop;
   - then R1/R3's round trims, the drain clamp, and a parallel leader persist.
   Predicted with all of them: new_order about 160-210 ms (1468 today), payment about 55-105 ms
   (988 today). [I]

## 1. The decomposition of one round

### 1.0 Instruments and substrates

| Instrument | What it is | Where |
| --- | --- | --- |
| In-process bench | `scripts/consensus-round-bench.mjs`: 3 real operation ports of one group (fixture `test/raft/raft-rs-backend/partition-node-cluster.js`), real RealTimeSource, production DEFAULT timing (tick 20, heartbeat 50; `src/config/network-timing-profile-resolver.js:72-76`), connection at the production `synchronous=NORMAL` (`src/partition/partition-service-raft-init-base.js:250`; the fixture opens at FULL), transport = `setImmediate` hand-off; timestamps from outside: `RaftRsDurableStore.prototype.persistReady` wrapper, the runtime owner's native inbound stage observer, transport and apply hooks. Telescoping segments add up to the total. | workstation, data dir `/tmp/claude-1000/r2-round-anatomy/nvme` (NVMe) or `/dev/shm`; `tools/heavy.sh` = 4 pinned logical CPUs, nice 19, ionice idle |
| Real cluster | `scripts/tv-cluster.sh`: the harness's own first-look deployment (`real-product-deployer-lagrange.js:160-180,194-209,627-645,745-760` at `f11611e7e`), 3 containers on a bridge, storage `/var/tmp` NVMe, product defaults; only change: `node --inspect` (idle until attached). Images: `a1` base `lagrange@sha256:a2c35d37...` (main bytes); `t1`/`t2` telemetry export `bbac92457`, built on tv-dator as `images.md` (id `117371bb6db5`, content `sha256:62fbf65b...`) | tv-dator, under the machine lock |
| Probe | `scripts/round-probe.mjs`: PG-wire statements from the host, 120-200 sequential samples per family; per-node event-loop delay histogram and ELU read through each node's inspector (`perf_hooks` installed by `Runtime.evaluate`); CPU profiles (`Profiler`, 200-500 us); the `nodes` table's resource columns; the telemetry route; raft commit indexes read read-only from every replica database | tv-dator |

tv-dator synced commit (`tools/synced-commit-bench.cjs`, `/var/tmp`, 3 x 500): **p50 1.33-1.43 ms,
p99 1.8**; NORMAL commit 0.02 ms [V]. Caveats [V]: the first ~2.5 min after `SELECT 1` answers are
not steady state (node 1 ELU 0.98 at +1 min, 0.47 from +2.5 min: `tv-t1/probe.log`); a1's `seq`
phase ran there and serves only the "formation tail" comparison. The profiler adds ~0.2 ELU
(idle 0.47 -> 0.65 at 500 us): profile shares are relative, never absolute.

### 1.1 (i) Consensus layer alone, in-process (one group, sequential proposals, n = 300)

| Segment (telescoping, adds up to the total) | p50 ms | p90 ms | Evidence |
| --- | --- | --- | --- |
| A propose -> leader persist starts (propose, take_ready, WASM) | 0.11 | 0.17 | [V] |
| B leader entry persist (mustSync -> synced commit) | 0.76 | 0.92 | [V] `raft-rs-durable-store.js:164-180,459-477` |
| C -> AppendEntries handed to transport | 0.02 | 0.04 | [V] `raft-rs-runtime-owner.js:1198-1208` |
| D transport leader -> follower | 0.19 | 0.33 | [V] (setImmediate; a bridge RTT is 0.09 ms: run record) |
| E follower receive -> its persist starts | 1.46 | 1.82 | [V] |
| E1 of which: `setTimeout(0)` drain wait (Node clamps 0 to 1 ms) | 1.11 | 1.22 | [V] `raft-rs-runtime-owner-constants.js:239`, `raft-rs-runtime-owner.js:1958-1965` |
| F follower entry persist (synced) | 0.75 | 0.89 | [V] |
| G -> AppendResponse handed to transport | 0.02 | 0.04 | [V] |
| H transport back, behind the other follower's turn (single-process artifact) | 1.32 | 1.96 | [V]; [I] ~0.1-0.2 ms between processes |
| I leader receive -> entry applied | 1.47 | 1.90 | [V] |
| I1 of which: `setTimeout(0)` drain wait | 1.18 | 1.41 | [V] |
| I2 of which: commit-index Ready (not mustSync, not synced) | 0.06 | 0.11 | [V] |
| J applied -> proposer resumes (rest of the synchronous turn) | 0.32 | 0.51 | [V] |
| **Total propose -> applied on the leader** | **6.19** | **8.16** | [V] `consensus-variants-workstation-v2.txt` run 1 |

Variations (one at a time, same file): `/dev/shm` 3.82 (B, F 0.07 each); fixture default
`synchronous=FULL` 9.80 (commit-index and apply commits also synced); 60 idle groups x 3 ports
ticking 7.24 p50 / 38.9 p90 (one run; repeat with 4 KiB payload 6.64 / 11.8, so the p90 was disk
noise of the shared workstation [I]); 20 idle groups 5.95. Event-loop delay p50 1.6-2.4 ms in all.
[V] Drain on `setImmediate` (substrate time source mapping 0-delay timeouts to `setImmediate`;
no product change): full run 6.45 -> 3.22 ms (`consensus-drain-variants-workstation.txt`).
**Product-like estimate on tv-dator: 6.2 + 2 x (1.4 - 0.76) - 1.2 (H) = 6.3 ms = P0.** [I]

### 1.2 (ii) Coordinator metadata write through the gateway (= one consensus round)

Real cluster, telemetry route `metadataPersistMs` per submission, steady state. [V `tv-t1/probe.log`]

| Condition | p50 per round | p90 | leader ELU | leader loop delay mean |
| --- | --- | --- | --- | --- |
| 1 client, endpoint = coordinator leader (node 1) | 13.8-18.3 (7 purposes) | 24-35 | 0.957 | 5.7 |
| 1 client, read-only tx, endpoint = leader | 10.9-11.4 | 20 | 0.925 | 3.7 |
| 1 client, endpoint node 2 or 3 (routed) | 17.9-31.4 | 31-51 | 0.91 | 4.2-4.5 |
| 2 clients, endpoint node 2 (routed) | 47-54 | 89-122 | 0.973 | 10.4 |
| Scenario A, 2 workers (retained runs, BEGIN client) | 51 | 140 | not measured | not measured |

Decomposition of the 1-client local case (mean 18.9 ms):

| Component | ms | Evidence |
| --- | --- | --- |
| P0: consensus primitives (2 synced commits 2.8, 2 drain clamps 2.3, CPU ~0.6, bridge ~0.2) | 6.3 | [V] 1.1 + fsync bench; [I] composition |
| Gateway + CDC integration + SQL statement + apply CPU of this write on the leader | not isolated; inside the queueing term | coordinator logic alone ~1.25 ms per one-write tx (reported by the lead, not measured here) |
| Queueing on the leader's loop: 2 macrotask waits (inbound socket read, drain timer) x D = 2 x 5.74 | 11.5 | [V] D; [I] k = 2 |
| **Model / measured** | **17.8 / 18.9 (-6 %)** | `round-model-fit.txt` |

The same `R = 6.3 + 2 D` reproduces three more local conditions (read-only 13.7/13.8; 2 clients
41.4/37.9; 4 clients 133.7/132.2) and `R = 6.3 + 4.5 D` the three routed ones within 5-14 %.
[V inputs, I model] So of a 50 ms Scenario A round about 6 ms is consensus and about 44 ms is
waiting for the leader's loop (D about 10 ms with routed metadata writes, as there) [I].

### 1.3 (iii) A user-table write inside a transaction

| Step | Rounds | p50 ms (endpoint n1 / n2 / n3) | Evidence |
| --- | --- | --- | --- |
| autocommit `UPDATE` (DIRECT_AUTOCOMMIT, `sql-query-engine-write-execution.js:165-184`) | 1 on `r2_kv` | 13.3 / 12.5 / **10.1** (n3 leads `r2_kv`) | [V] |
| first write in a tx: manifest CAS + ACTIVE row (concurrent with the staging hop) | 2 metadata | 40.9 / 45.1 / 41.4 | [V]; R1 1.4 |
| staging hop (`QUERY_WRITE`, no round) | 0 | 6.7 / 3.3 / 1.2 | [V] telemetry |
| repeat write (hop only) | 0 | 15.6 / 7.0 / 5.0 (client) | [V] |
| participant PREPARE / COMMIT (round on `r2_kv`, leader n3) | 1 each | 17.0-18.2 / 15.9-16.6 / 12.3-14.2 | [V] |
| COMMIT P = 1 (8 round-slots): FREEZE 18.5, PREPARE_FANOUT 32.2, PREPARED_STATUS 18.1, DECISION 17.6, COMMIT_FANOUT 36.5, SETTLEMENT 19.0 | 8 | 150 / 180 / 177 (client) | [V] n1 telemetry |

The 10.1 ms of a local 1-round user write = P0 6.3 + c ~1 + leader statement/apply CPU and
queueing at leader ELU 0.78 (~3) [V total, I split].

### 1.4 c: a statement without a round [V]

| Statement | idle cluster, 1 client | 2 clients | node saturated (formation tail) |
| --- | --- | --- | --- |
| `SELECT 1` | 0.79-0.86 | 1.48-1.52 | 16.4 (p90 78) |
| autocommit point SELECT (routed to leader) | 2.15-2.55 | 3.4-3.6 | 26.6 |
| SELECT inside a tx (participant BEGIN hop + QUERY_READ) | 13.8 / 11.2 / 5.9 (n1 / n2 / n3; n3 leads `r2_kv`) | 6.8-20 | - |
| Scenario A, SELECT inside new_order (retained) | 6.5 (p90 45) | | |

c itself is small; what makes in-transaction statements cost 5-15 ms is the same loop queueing,
paid once per hop.

## 2. The dominant terms

### T1. Queueing on the coordinator leader's event loop (about 85 % of a Scenario A round)

- **Cause.** Every step of a round that runs on a node is a macrotask on that node's one loop:
  the inbound consensus frame (`src/transport/message-router-inbound-dispatch.js:67-71`), the
  drain timer (`raft-rs-runtime-owner.js:1948-1965,2005-2037`), the routed engine statement, the
  PG-wire read. All groups of a node, its CDC, control plane and transport share that loop, and
  synchronous SQLite commits block it (`raft-rs-durable-store.js:164-180`). The three coordinator
  tables are one partition each and all were led by one node in every session here (node 1:
  `tv-t1/placement-leaders.json`; node 2 in the retained Scenario A run), so all coordinator
  rounds of all sessions queue on one loop. [V]
- **Experiment.** Same statements, vary only the load on that loop: D (leader loop delay mean)
  5.7 / 17.5 / 63.7 ms with 1 / 2 / 4 clients -> local round 18.9 / 37.9 / 132 ms; formation tail
  (node 1 ELU 0.98, background only) vs steady state (0.47): `SELECT 1` 16.4 -> 0.86 ms, 1-round
  UPDATE 64.6 -> 13.3 ms; endpoint co-located with the leader vs routed: 18.9 vs 26.8-28.0 ms.
  Fit `R = 6.3 + k D` within 14 % in 7 conditions (`round-model-fit.txt`). [V, I model]
- **Lever.** Keep the leader's loop below about ELU 0.6 under the offered load: T2's levers
  (less work per round on it), spread the coordinator tables' leadership, and put the
  coordinator on the node that leads its metadata partition. **A round would then cost
  ~6.3 + 2 x 1.2 = 8.7 ms** (idle D 1.2 ms), measured 10.1 ms for a local 1-round write. Risks:
  fairness between groups is unchanged (FIFO loop); placement changes touch the leader
  placement cure and rebalancer owners. Seals: partitioning coordinator tables changes the TX1
  coordinator record layout (`replicated-transaction-decision-and-apply`, `tx1-single-path-alpha`). [I]

### T2. The work each transaction puts on the loops (why one client already fills node 1)

- **Measured volume.** One sequential client of one-row write transactions raises node 1 from
  ELU 0.47 to 0.957 (`tv-t1`, 120 tx in 30.9 s): **~125 ms of node-1 loop time per one-row
  transaction**, i.e. roughly 10 ms per proposal of R1's 12; nodes 2-3 rise 0.43 -> 0.68
  (~65 ms each). [V ELU, I division]
- **Composition (node 1, CPU profile, same load, endpoint node 2; inclusive shares of wall,
  overlapping):** synced commits 17.2 %, inbound raft steps 17.3 %, transport 17.6 %, CDC 18.0 %
  (of which message-group CDC proposals 6.6 %, propagation coverage 6.4 %), raft ticks 8.2 %,
  apply 8.5 %, WASM core 7.7 %, canonical JSON 7.6 %, control plane (not gateway) 7.6 %, SQL
  engine 3.8 %, deepFreeze 1.8 %. Nodes 2 and 3: synced commits 17.2 / 17.7 %, message-group CDC
  proposals 6.2 / 6.3 %. Idle profile node 1: synced commits 0.6 %, CDC 1.6 %, transport 10.2 %,
  ticks 4.6 %, inbound steps 5.2 %. [V `tv-t1/load-profiles-summary.txt`, `idle-profiles-summary.txt`]
- **Sub-term T2a, synced commits on the loop.** 6.3 s of 36.7 s blocked in `commitDurably`
  under one client, on each of the three nodes; the product's own sampler agrees (node 1 ELU
  99.99 % but main-thread CPU 71 %). Callers on node 1 (a1): message-group CDC proposals
  (`message-group-cdc-committed-acceptance.js:146-188` -> `proposal-queue.js:163`) 1.35 s,
  inbound drains 2.1 s, ticks 0.8 s, coordinator metadata writes via the CDC integration service
  1.5 s (`tv-a1/node-1-roots.txt`). 79 ms blocked per transaction per node against 21-36
  synced appends per node per transaction (T2b) implies 2.2-3.8 ms per commit with three nodes
  on one NVMe (1.4 ms alone); that contention was not measured directly. [V, I]
  Lever: one log per node with group commit across groups (one fsync per loop turn instead of
  one per group Ready), or the store's commit on a worker thread. Gain: up to ~17 % of every
  node's loop under load; unloaded round unchanged. Seal: `preserve-raft-ready-persistence-
  ordering` (`solve/quests/scenario-a-deep-stack-throughput-and-latency/quest.json:19-20`) and O4
  (`raft-rs-durable-store-constants.js:293-302`) stay satisfied if the shared commit precedes the
  sends; the one-database-per-replica layout and its restore paths change. [V, I gain]
- **Sub-term T2b, internal cache propagation of coordinator rows (the largest).** Committed
  entries per group, read from every replica database before and after 100 sequential one-row
  write transactions (25.7 s, `tv-t2/probe.log`): `mg-1`, `mg-...02`, `mg-...03` **780 each**
  (23.4 per transaction), `sql_transactions` 660, `sql_transaction_participants` 342, `r2_kv`
  200, `sql_write_operations` 100, background 41; idle before and after 2.6-2.8 entries/s. So
  **36.8 entries per transaction, 64 % of them message-group entries**; the protocol's own 13
  match R1's 12 plus acknowledgements. [V] Cause: both tables are
  `CONTROL_INTERNAL_PROPAGATION` (`src/cache/cdc-table-policy.js:187-205`; `sql_write_operations`
  is not, `:206-215`); each committed row becomes an obligation delivered serially to every
  message group (`src/topology/cdc-group-propagation-durable-delivery.js:163-180`), and each
  delivery is a Raft proposal there (`message-group-cdc-committed-acceptance.js:146-188`,
  `runCdcProposal` -> `proposeMessageGroupCommand`), followed by `CDC_DELIVERED` proposals back
  on the source (`partition-cdc-delivery.js:154-205`), coverage recomputation per delivery
  (`cdc-delivery-outcome.js:288-377` via `cdc-propagation-progress.js:179`, 6.4 % of node 1) and
  an O(n) dedup trim per event once 10,000 ids are held (`message-group/cdc-handler.js:668-680`).
  Lever: make these two tables non-propagating like `sql_write_operations` (readers read the
  durable owner, rule R10), or propagate once per finished transaction. Gain: 23.4 of 36.8
  committed entries per transaction and their fsyncs on every replica, CDC ~18 % of the leader;
  [I] node-1 loop time per one-row transaction ~125 -> ~60-80 ms. Risk: every reader of the
  cached rows must move to the durable owner; census not done (candidates
  `src/node/replica-handler-release-recovery.js`, `replica-handler-participant-cutover.js`).
  Seal: none found that pins the policy (7 quests mention the table with cdc/cache; 2 read:
  incomplete). Which nodes hold which message-group replicas was not read (the per-node sums,
  2123 of 3683, suggest each node holds one message group's log; unverified). [V code, I gain]
- **Sub-term T2c, raft runtime CPU and wrappers:** ticks of every group every 20 ms, steps, WASM,
  `deepFreeze` of every outcome (`raft-operation-port.js:34-60`, 1.6-1.9 %), canonical JSON 7.6 %;
  background alone ELU 0.41-0.47 per node. Lever: quiescent groups, fewer copies [I].

### T3. Fixed primitives per round (P0 = 6.3 ms on tv-dator)

- Two synced commits in sequence (leader persist before send, then follower): 2 x 1.4 ms.
  Experiment: tmpfs 6.19 -> 3.82 ms. Lever: leader persists in parallel with sending (Raft
  dissertation 10.2.1; raft-rs separates `messages` from `persisted_messages`): -1.4 ms. Seal:
  `preserve-raft-ready-persistence-ordering` and O4 must be superseded. [V experiment, I lever]
- Two 1 ms timer clamps: `INBOUND_DRAIN_DELAY_MS = 0` on `setTimeout`
  (`raft-rs-runtime-owner-constants.js:239`). Experiment (substrate time source mapping 0-delay
  timeouts to `setImmediate`, no product change): **6.45 -> 3.22 ms** (n = 300), 6.16 -> 3.07 ms
  with 60 idle groups; with tmpfs too 0.73 ms. Lever: drain on `setImmediate` (still one owned
  wake per group, capped at 32 envelopes). Risk: deterministic time sources need an equivalent;
  check-phase starvation of timers is bounded by the 32-envelope cap. Seal: `rs-raft-admitted-
  inbound-liveness` (owned, referenced, exactly cancellable wake on the group's clock;
  witness `test/raft/raft-rs-backend/inbound-drain-owned-timer.test.js`). [V]
- Candidate (b) `PERSISTENCE_ADMISSION_WAIT.POLL_INTERVAL_MS = 10`: off the normal path. Only a
  connection held in `BEGIN` defers a Ready; the product opens `BEGIN` only on a separate
  snapshot connection, global-index and migration paths (`partition-service-split-accessor-
  base.js:352`, grep of `BEGIN` in `src`). Untested on the live cluster. [V code]
- Candidate (f) transport: frames are flushed in a microtask, heartbeats on `setImmediate`
  (`message-router-consensus-delivery.js:297-312`); bridge RTT 0.09 ms; transport is 10-18 % of
  loop time but not a latency term of its own. [V]

## 3. The floor

**On this architecture** (one SQLite database per replica, synchronous commits on the loop, one
loop per node, WASM core), with an idle loop:

| Substrate | 2 synced commits in sequence | 2 drain waits | CPU (3 replicas) | network | round | basis |
| --- | --- | --- | --- | --- | --- | --- |
| workstation NVMe (in-process) | 1.5 | 2.3 | 0.7 | - | 6.2 measured (incl. 1.2 single-process artifact) | [V] |
| tv-dator NVMe (fsync 1.4) | 2.8 | 2.3 | 0.7 | 0.2 | **~6.0-6.3 (P0)** | [I] from [V] parts |
| adams-gamla SATA SSD (fsync 0.96) | 1.9 | 2.3 | 0.7 | 0.4 (LAN) | ~5.3 | [I] |
| same, drain on `setImmediate` | | ~0.1 | | | tv-dator ~3.8 (measured in-process 3.22 on 0.7 ms fsync) | [V]/[I] |
| same + leader persists in parallel | 1 fsync | ~0.1 | | | tv-dator ~2.4 | [I] |
| cloud VM, network disk fsync f (not measured; f of 1-3 ms for SSD-class persistent disks is from memory) | 2f | 2.3 / 0.1 | 0.7 | 0.1-0.3 | f = 2: 7.2 / 5.0 / with parallel persist 3.0 | [I] |

Plus `c` 0.8-2.6 ms per statement and the queueing term `k D`, which is zero only while the
leader's loop is below about ELU 0.6. CPU of the consensus layer itself is not the limit
(0.7 ms per round for all three replicas: tmpfs + `setImmediate`, n = 300 [V]).

**Below that floor** (architecture changes): leader persists in parallel with sending (-1 fsync:
1.4 ms here, 2-3 ms cloud); drain without the clamp (-2.3 to -3.2 ms, measured in-process); one
log per node with group commit across groups (TiKV Raft Engine, CockroachDB's one Pebble WAL per
store: the unloaded round is unchanged, but fsyncs per loop turn fall from one per group Ready to
one, removing most of the ~17 % of every loop blocked in commits, which is what keeps D small
under load; changes the per-replica database, snapshot and restore paths); storage and consensus
off the main thread (worker threads per shard of groups, or a writer thread): SQL, CDC and
control-plane work no longer queue in front of consensus turns, the largest structural cut of D,
and a threading-model change for every owner sharing the replica connection; fewer proposals per
transaction (R1, R3) cut rounds and loop work together.

**How TiKV and CockroachDB get a round to a few ms** (statements from memory unless sourced):
- TiKV: raftstore "batch system" pollers (`raftstore.store-pool-size`, default 2) drive many
  regions per poll; raft log writes go to a StoreWriter pool (`store-io-pool-size`, default 1;
  0 = written by the raftstore thread) that writes the raft logs of all regions to one Raft
  Engine and fsyncs once per batch; apply runs in a separate apply pool; leaders send appends
  before their own log write completes (raft-rs `messages` vs `persisted_messages`). Sources:
  docs.pingcap.com tune-tikv-thread-performance (StoreWriter pool, default 1);
  github.com/tikv/raft-engine (multi-Raft log, log batch). The rest from memory.
- CockroachDB: all ranges of a store share one Pebble engine and its WAL, so concurrent raft
  appends share syncs; raft is processed by a scheduler with a pool of goroutines across cores;
  since the "async storage writes" change (etcd-io/raft#8, cockroach#94165) log appends are
  asynchronous to the raft state machine and acknowledged when the fsync completes (reported
  20-40 % lower latency when well utilized; search-result summary); transactions add pipelining
  and parallel commits. Sources: cockroachlabs.com storage-layer docs (Pebble WAL), the issues
  above; scheduler details from memory.
- Common pattern: no consensus step waits behind unrelated work on one thread, and one fsync
  serves many groups.

## 4. Ranked changes and experiments (all predictions [I])

Two regimes, from the measurements above. **Saturated** (today: 2 workers fill the
coordinator leader's loop): with N workers in a closed loop, a transaction lasts about
`N W / (1 - rho_bg)`, where W is the leader-loop time per transaction and rho_bg the background
ELU (0.47). Check: W(new_order) ~ 2.5 x 125 ms (its ~94 committed entries against 36.8 for a
one-row transaction: R1's 36 + 25 propagated rows x 2.34) gives ~1.2 s against 1.47 s measured.
So in this regime latency is proportional to W and to 1/(1 - rho_bg), not to the round count.
**Unsaturated** (leader below ELU ~0.6-0.8): `T = N_rounds (6.3 + 2 D) + S c`, D 1.2-2.5, c ~2.5.
Today: new_order 19 rounds, 46 calls, 1468 ms; payment 17 rounds, 6 calls, 988 ms.

| Rank | Change | Removes | Regime after | new_order | payment | Seals / owners |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Stop propagating `sql_transactions*` rows through message-group consensus (policy as `sql_write_operations`; readers to the durable owner) | 23.4 of 36.8 entries per tx; CDC ~18 % of leader, mg proposals ~6 % of every node | still saturated with 2 workers: W -35-50 % | ~750-950 | ~500-650 | CDC policy owner; readers census first; R10 |
| 2 | Coordinator tables in several partitions over the nodes; each session's coordinator on the node leading its metadata partition | k 4.5 -> 2; leader load / 3 | with 1: unsaturated, D ~2-3 | ~300-400 | ~170-230 | TX1 coordinator record (`replicated-transaction-decision-and-apply`, `tx1-single-path-alpha`); rebalancer placement |
| 3 | One log per node with group commit, or commits on a writer thread | ~17 % of every loop | with 1-2: D ~1.5 | ~270 | ~150 | O4, `preserve-raft-ready-persistence-ordering`, per-replica store layout |
| 4 | Quiescent groups (no tick or heartbeat work without pending entries), fewer per-turn copies (`deepFreeze`, canonical JSON) | part of rho_bg 0.41-0.47 | headroom; lowers D under load | -5-10 % | -5-10 % | runtime tuning owner |
| 5 | R1 ranks 1-3 / R3 A0: 19 -> 11, 17 -> 10 rounds | rounds and their loop work | R ~8.7 | ~210 | ~105 | as R1/R3 state |
| 6 | Inbound drain on `setImmediate` | 2 x 1 ms clamps (-3.2 ms in-process) | R ~5.5 | ~175 | ~70 | `rs-raft-admitted-inbound-liveness`, TimeSource contract |
| 7 | Leader persists in parallel with sending | 1 fsync | R ~4 | ~160 | ~55 | deep-stack seal, O4 |

Ranks 1-4 pay at any protocol and decide whether the others pay at all: in the saturated regime
ranks 5-7 change little (the round count matters only through W). With everything, new_order is
about two thirds `S c` (46 calls x ~2.5 ms), which is R3's c-bound. To leave saturation with 2
workers, the coordinator leader needs `rho_bg + 2 W / T < ~0.7`: about W < 80 ms per new_order
per leader node with rho_bg 0.15, against ~320 ms today. [I]

**Cheapest next measurements:** (1) rank 1 as a research build, then `txload` + `indexes`:
predicted ~13 entries per transaction, leader ELU under one client < 0.8, round p50 10-12 ms;
(2) rank 2 without code: Scenario A with the PG-wire endpoint pinned to the `sql_transactions`
leader (18.9 vs 26.8-28.0 ms per round here): predicted new_order -15-25 %; (3) rank 6 on the
cluster with a `setImmediate`-drain image.

## 5. Not measured, and the smallest measurement that would close each gap

| Gap | Smallest measurement |
| --- | --- |
| D during the retained Scenario A runs themselves (only reproduced with 2 probe clients) | one research run with the inspector attached and `round-probe idle:180` in parallel |
| CPU of gateway + CDC integration + SQL statement per metadata write, separately from queueing | a 1 kHz `cpuprofile` of node 1 under `txload` with per-function inclusive time divided by the entry counts of T2b |
| fsync contention among 3 nodes on one disk (per-commit time under 3 concurrent writers) | run `synced-commit-bench` three at a time on tv-dator |
| Cloud network-disk fsync | `synced-commit-bench` on one GCP VM (pd-balanced, pd-ssd): 5 min |
| Whether the Wi-Fi three-host 77 ms has the same cause | `round-probe seq` against a three-host formation (inspector on) |
| Ranks 1-5 and 7 on a cluster | experiment builds; only rank 6 was measured, and only in-process |
| Readers of the propagated coordinator rows (needed before rank 1) | census of `systemTableCache` reads of `sql_transactions*` in `src` |
| Candidate (b) on the live cluster | count `PERSISTENCE_WAIT` stage reports (test seam only; would need instrumentation) |
| Delivery and stock_level (two-table join) per-round shares | telemetry of a Scenario A run |

## 6. Where this happened before (owner rule 1)

- Seed and leader event-loop starvation recurred in formation and was repaired locally each
  time: quests `raft-follower-append-sqlite-starvation-relief`, `publication-readiness-hotpath-
  starvation-relief`, `movielens-admin-event-loop-isolation-discriminator`, the open epic
  `formation-seed-decoupling`, the sync-section attribution (`src/diagnostics/raft-churn-sync-
  sections.js`). The same structure (one loop per node carrying every group, CDC and control
  plane) now limits OLTP rounds. [V names, I pattern]
- The deep-stack and fast-path epics cut coordinator writes by counting, never timed them, and
  did not look at the propagation of the rows they kept (R1 section 7). [V]
- Here the coordinator leader was node 1 (seed); in the retained Scenario A run node 2, with the
  endpoint on node 3 (routed, k ~4.5). [V]

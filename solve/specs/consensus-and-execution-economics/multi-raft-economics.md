---
audience: development
documentClass: planning
---

# Multi-Raft CPU, transport and durability economics

Status: bounded research; reuse the [Scenario A Raft durability and scheduling efficiency Quest](../../quests/scenario-a-raft-durability-and-scheduling-efficiency/quest.json). Do not open a parallel Raft scheduler, persistence or snapshot owner.

## Baselines and limitations

- 2026-12-12 GCP Scenario B on 6378c4fa6: 7 data VMs + 1 load generator, e2-standard-4 / 100 GB pd-ssd, RF3, 1.0059 GiB / 1,245,184 rows, 53 settled user partitions; 448/448 decisions verified. At w32 15.843 decisions/s, median end-to-end 6.002 s, independently computed queue-delay median 4.73 s and execution median 1.39 s. Do not add independent percentiles. Banked TiDB 49.597/s is not a paired current run or a demonstrated capacity maximum.
- The reported pre-sweep main-thread CPU was 70–71%, but setup and checksums were included; 767.9 s of named synchronous sections across seven nodes and a 28-minute window is about 6.5% of available main-thread elapsed time, not evidence that these functions explain 70% CPU. Distinguish live armed groups from the disk census (300 partition replica databases, 33–65 per node); the initial 455 estimate was not an exact group census.
- The later local shared-process quiet fixture reported 15% to 77% main-thread demand as armed groups per logical node rose from 16 to 256. This is a density signal, not a production per-node slope or maximum. Retain the original local traces with their exact candidate before making causal claims.
- The same GCP campaign reported 1.93 GB Raft log pages versus 7.19 GB previously and 34.5 MB message-group storage versus about 2.1 GB. Physical disk still about 12.05 GB, including WAL 3.46 GB and snapshots 3.13 GB; the reported component sums need the reconciled accounting basis. Source and receipt: [organic adaptation Quest](../../quests/organic-partition-adaptation-liveness-and-efficiency/evidence/receipt.json) and [checkpoint custody transition](../../quests/raft-checkpoint-publication-custody-044/transition.md). Keep all historical results under the actual SHA. These are reported campaign/fixture observations, not new certification.

## CPU and protocol experiments

Use fixed, observed group density (suggested 16, 32, 64, 128, 256 if thermally admissible) and three experiment families: quiet settled groups; one continuously active group among increasingly many quiet groups; fixed density with increasing offered load. Repeat on independently hosted three physical machines. If using seven logical nodes on three hosts, retain truthful host identity and distinguish loopback/physical network paths. Measure main-thread and process CPU seconds, memory per armed group, timer delays, JS/WASM crossings, logical messages per frame, empty/changed/storage-bearing Readies, proposal/Ready/apply batching, SQLite transactions and fsyncs, queueing and foreground p99. Include observer-on/off cost and controls. Do not substitute offered load for achieved throughput.

The [shared tick wheel](../../../src/raft/raft-rs-tick-wheel.js), [clock obligation controller](../../../src/raft/raft-rs-current-authority.js) and transport batching already exist. Investigate unnecessary work first: status materialization, serialization/allocation, no-op step/Ready handling, repeated publication and unchanged planning. A reported planning pair reduced gate builds 163 to 149 while preserving 17/17 selections, with small CPU saving; retain the null/limited effect and revisit only if larger-scale cost merits it. Then test bounded multi-group Rust/WASM invocation, returning only material changes while preserving per-group order and generation fencing. Do not merely add a second timer or skip required consensus processing.

Quiescence is a later protocol decision, not unregistering clocks for idle groups. Require an explicit state and wake protocol, election progress, membership/leader transfer, pending proposal/Ready/apply work, remote higher-term input, failure detection, reconnect and read-authority invalidation. Test a busy group beside quiescent groups, missed wake, leader failure and restart. Stable group ownership across a bounded worker pool is an alternative if measured work remains too costly; no worker per group and no competing SQLite writers. Preserve injected scheduling owners and native check-phase semantics.

## Physical durability plane

Quiet-group CPU and write-active-group fsync amplification are different problems. Count actual synchronization requests, bytes and timings using the existing [durability census](../../../src/diagnostics/raft-durability-census.js) and Raft Ready instrumentation. Measure fixed active density versus total density, group-local batching vs cross-group overlap, batch wait, disk saturation, CPU waiting for I/O and foreground tail latency. Do not equate elapsed sections with CPU time. First improve the existing per-group proposal and Ready batching; then compare host scheduling, a shared SQLite-backed Raft log, and a dedicated shared append-only Raft log. TiKV Raft Engine is a relevant reference, not a requirement to adopt it.

Logical consensus remains independent even if a physical sync covers several groups. A durability completion is valid only for the exact writes included in that sync. Preserve O4 mustSync before dependent responses/messages, votes and log identity, applied-position and state-machine replay boundaries, snapshots, compaction, membership/generation fences, restart, shutdown, error propagation, and bounded per-group fairness. No FULL-to-NORMAL shortcut for required persistence. SQLite connections/files cannot share a logical acknowledgement just because they share a disk. A shared physical log introduces cross-store recovery and truncation obligations; test torn writes, sync failure, crash between log and state apply, old-generation retirement and recovery before recommending separation. Process death tests do not alone prove power-loss behavior.

## Storage lifecycle and adaptation

Retain and extend the current bounded split benchmarks, repeated ingestion/split/compaction/restart/recovery/retirement cycles and storage accounting. Distinguish allocated reusable WAL from uncheckpointed frames; live log bytes from freelist pages; required/pinned checkpoint generations from abandoned or redundant files; logical from physical and replicated bytes. Observe high-water and steady-state footprint, reclamation and failure recovery; never remove a live or sole recovery image to improve a statistic. The latest [checkpoint publication custody repair](../../quests/raft-checkpoint-publication-custody-044/transition.md) is a binding regression concern for all storage proposals.

Coordinate with [metadata consensus](metadata-consensus.md) so group-count reduction and per-group efficiency are measured independently. No claim that a shared log, quiescence, worker migration or large-group density is already proven. No new GCP spend.

## 2026-12-13 measured baseline at `06fd7ab91` (and live 3-host `1d795af79` census)

Measurement definitions (keep strictly disambiguated across all Increment 1/2 comparisons):

- **Group count vs replica count:** One 3-replica Raft group (`G = 1`) hosts `3G` replicas (`G = 64` = `192` replicas). Always report both.
- **Quiet fixture vs production workload:** Local 3-node `PartitionNodeCluster` virtual-clock sweeps (`16/32/64` groups, `2000ms` simulated window, JIT-warmed) isolate per-group protocol/host cost and are not production capacity predictions. Live 3-host measurements use wired physical hosts (`adams-gamla`, `lenovo-laptop`, `tv-dator`, load generator `adam-laptop`).
- **WASM crossings vs CPU cost:** Counted separately via `setActualCoreEntryObserver` (observer-on) vs `process.cpuUsage()` + `PerformanceObserver('gc')` (observer-off). Crossing counts alone do not establish whether JS/WASM boundary overhead, Rust work, or host-side JS/SQLite work dominates CPU.
- **Storage-empty vs semantically empty Ready:** `readies.emptyCount` in `raft-durability-census.js` means no snapshot, no log entries, and no HardState mutation (0 SQLite transactions). It may still carry outbound messages (e.g., `MsgHeartbeat`/`MsgHeartbeatResp`), so it is storage-empty rather than semantically empty.
- **Synchronization count vs elapsed I/O:** Distinguish `sync.commitCount` (`PRAGMA synchronous=FULL`), standalone `readies.unsyncedStorageCount` (`commitOnlyNarrow` `NORMAL` txs), and `applySlices.txCount` (`NORMAL` txs) from elapsed `sync.totalMs` and wall-clock time.

### Live 3-host Scenario B v3 census (`1d795af79`, `bench-20261213T111516Z-40b890-r001`)

- Workload: `b0-lab-partitioned-v3`, `w2@2x10`, 5s accounting window (`10/10` decisions, `seedVerified: true`, `finalStateStatus: reconciled`).
- Node 2 (`66` active Raft groups): `4,556` Readies (`4,374` storage-empty = `96.0%`, `91` synced FULL commits totaling `875.5ms` / `9.62ms` mean, `91` standalone `unsyncedStorage` commits, `91` apply-slice txs totaling `84.6ms`), `5,312` inbound envelopes stepped across `4,914` drain turns, `multiEntryReadyCount: 0`, `batchedProposalTurns: 0`.

### Local fixture baseline (`06fd7ab91`, real file-backed SQLite `PRAGMA synchronous=FULL`)

- **Quiet sweep (`2000ms` simulated window, observer-off CPU/GC vs observer-on crossings):**
  - `16` groups (`48` replicas): wall `89.7ms`, CPU `232.2ms` (includes initial JIT tail), GC `8` (`3.08ms`), `1,920/1,920` storage-empty Readies, `31,776` WASM crossings (`993/group/sim-s`, `331/replica/sim-s`).
  - `32` groups (`96` replicas): wall `128.8ms`, CPU `154.7ms` (`2.418ms/group/sim-s`), GC `13` (`3.00ms`), `3,840/3,840` storage-empty Readies, `63,552` crossings (`993/group/sim-s`).
  - `64` groups (`192` replicas): wall `264.7ms`, CPU `280.5ms` (`2.191ms/group/sim-s`), GC `27` (`9.10ms`), `7,680/7,680` storage-empty Readies, `127,104` crossings (`993/group/sim-s`: `42.3%` `has_ready`, `30.2%` `tick`, `8.0%` `step`, `6.0%` `take_ready`, `6.0%` `advance_append`, `6.0%` `advance_apply`, `1.4%` `status`+`conf_state`).
- **Active & mixed workloads (`24` writes on 1 group, `16` writes across 16 groups):**
  - `active-1g-w1`: `125.7 writes/s`, p50 `7.43ms`, p99 `10.55ms`, `72` FULL syncs (`55.66ms`), `70` standalone `unsyncedStorage` NORMAL txs, `70` apply-slice NORMAL txs (`212` SQLite txs = `8.83 txs/write`), `batchedProposalTurns: 0`, `multiEntryReadyCount: 0`.
  - `active-1g-w4`: `110.2 writes/s`, p50 `38.93ms`, p99 `42.29ms`, `72` FULL syncs (`62.98ms`), `64` unsynced + `64` apply (`200` SQLite txs = `8.33 txs/write`), `batchedProposalTurns: 0`, `multiEntryReadyCount: 0`.
  - `active-1g-w8`: `144.2 writes/s`, p50 `58.32ms`, p99 `65.63ms`, `72` FULL syncs (`58.11ms`), `42` unsynced + `42` apply (`156` SQLite txs = `6.50 txs/write`), `batchedProposalTurns: 0`, `multiEntryReadyCount: 0`.
  - `mixed-1active-31quiet-w1`: `111.7 writes/s`, p50 `8.07ms`, p99 `11.95ms`, CPU `59.6ms` (+29% over quiet-less `46.1ms`), `212` SQLite txs.
  - `mixed-1active-31quiet-w4`: `115.6 writes/s`, p50 `36.25ms`, p99 `40.70ms`, CPU `66.1ms`, `200` SQLite txs, `batchedProposalTurns: 0`.
  - `spread-16g-1each`: `42.7 writes/s`, p50 `340.65ms`, p99 `369.94ms`, `48` FULL syncs (`200.33ms`), `80` SQLite txs (`5.00 txs/write`).
- **Isolated `commitOnlyNarrow` timing probe (`24` sequential writes, 3 replicas):** `72` standalone `commitOnlyNarrow` NORMAL txs took `287.81ms` vs `301.05ms` for `72` synced FULL txs, and `100%` of 3-node commit-only narrow Readies (`10/10` leader + `20/20` follower) carried outbound messages (`MsgAppend` / `MsgAppendResp`) plus non-empty `committedEntries`.
- **Why existing `queuedProposals` batching reported `batchedProposalTurns: 0` even at `w = 8`:** Synchronous `propose()` with `group.tail === null` runs `take_ready -> persistReady(FULL) -> sendMessages -> clear group.tail` synchronously before returning to the caller, so sibling proposals submitted in the same scheduling turn also see `group.tail === null` and never enter `group.queuedProposals`.

### Increment 1a measured delta (host-side JS allocations on storage-empty paths; zero WASM changes)

- Exact changes: pre-frozen `resolveReplicaIdentity` views in `raft-rs-peer-identity.js`, precomputed `distinctPeers` per immutable `statusObservation` in `raft-rs-status-observation.js` (still calling `resolvePeerIdentity` once per distinct peer ID), pre-frozen `ACTIVE_ADMISSION` / `EXECUTION_USABLE_TURN` / `INBOUND_ENQUEUED_OUTCOME` / `TICK_PRIMITIVE`, lazy `LazyTurnTail` in `raft-rs-turn-answer.js`, empty-queue fast path in `perform()`, and flat shallow-freeze in `snapshotEnvelope`.
- Matched quiet sweep (`2000ms` sim window, identical `127,104` crossings):
  - `32` groups (`96` replicas): wall `128.8 -> 105.1ms` (`-18.4%`), CPU `154.7 -> 126.6ms` (`-18.2%`), GC `13 -> 9` (`3.00 -> 1.61ms`).
  - `64` groups (`192` replicas): wall `264.7 -> 216.0ms` (`-18.4%`), CPU `280.5 -> 225.6ms` (`-19.6%`), GC `27 -> 19` (`9.10 -> 4.09ms`, `-55%`).
- Confirms ~18–20% of quiet-group CPU and ~55% of GC time were pure host-side JS allocation/Promise churn independent of WASM crossings. Increment 2 (WASM fused empty-Ready / `tick_batch`) remains design-only pending completion of Increments 1b–1d.

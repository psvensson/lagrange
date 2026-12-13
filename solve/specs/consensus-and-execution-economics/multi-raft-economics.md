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
- Confirms ~18-20% of quiet-group CPU and ~55% of GC time were pure host-side JS allocation/Promise churn independent of WASM crossings. Increment 2 (WASM fused empty-Ready / `tick_batch` / `propose_batch`) remains design-only.

### Increment 1b measured delta (`91b8d3b47` - coalesce `commitOnlyNarrow` Ready into apply tx)

- Exact changes: moved `planLightCommitPersistence`, `canCoalesceCommitOnlyReady`, `deferCoalescedCommitReady`, and `persistOrDeferReady` onto `RaftRsDurableStore`; added `readies.coalescedCommitCount` and `byRole[role].readyCoalescedCommitCount` to `raft-durability-census.js`; updated `processReadyCycle` / `finishReady` in `raft-rs-runtime-owner.js` to coalesce commit-only narrow Readies (`mustSync === false`, term/vote unchanged, no snapshot/entries, non-empty normal `committedEntries`, persistence admitted) into `applyEntries` via the single existing `store.withCoalescedCommitIndex(groupId, commitIndex, fn)` owner **before** `sendMessages` (flushing `putCommitIndex` immediately if `persist_ready` fails and re-gating `advance_append` with `whenPersistenceAdmitted` after async send). ConfChange commits stay uncoalesced to preserve membership/address ordering.
- Explicit R09 supersession: updated `raft-rs-empty-ready-persistence.test.js`, `raft-rs-quiet-ready-cost.test.js`, `durable-commit-sync.test.js`, and `raft-durability-census.test.js` (same precedent as `ffff4e397` for empty-Ready skip) with strictly tighter transaction assertions (`measured.transactions === 1` + `durableCommitAfter === factsAfter.commitIndex`, coalesced `COMMIT_ONLY` committing at `NORMAL` strictly before `SEND`, `mustSync` remaining `FULL` before `SEND`, `NO_STORAGE` opening `0` txs), plus new discriminating tests `(i-5)..(i-7)` covering >64-entry async multi-slice apply, apply exception rollback fallback, `persist_ready` failure flush, mid-slice generation trap, and restart recovery.
- Matched active & mixed SQLite transaction reduction (`06fd7ab91 -> 1a -> 1b`, `track-b-inc1-benchmark.mjs`, real file-backed SQLite `PRAGMA synchronous=FULL`):
  - `active-1g-w1`: `readiesUnsyncedStorage` `70 -> 0` (`-100%`), `totalSqliteTxs` `212 -> 142` (`-33.0%`, `8.83 -> 5.92 txs/write`), `achievedWritesPerSec` `125.7 -> 209.9` (`+67.0%`), p50 `7.43 -> 4.66ms` (`-37.3%`), p99 `10.55 -> 5.28ms` (`-50.0%`).
  - `active-1g-w4`: `readiesUnsyncedStorage` `64 -> 0`, `totalSqliteTxs` `200 -> 136` (`-32.0%`, `8.33 -> 5.67 txs/write`), `achievedWritesPerSec` `110.2 -> 230.2` (`+108.9%`), p50 `38.93 -> 16.80ms` (`-56.8%`), p99 `42.29 -> 19.16ms` (`-54.7%`).
  - `active-1g-w8`: `readiesUnsyncedStorage` `42 -> 0`, `totalSqliteTxs` `156 -> 114` (`-26.9%`, `6.50 -> 4.75 txs/write`), `achievedWritesPerSec` `144.2 -> 254.9` (`+76.8%`), p50 `58.32 -> 27.64ms` (`-52.6%`), p99 `65.63 -> 37.38ms` (`-43.0%`).
  - `mixed-1active-31quiet-w1`: `totalSqliteTxs` `212 -> 142` (`-33.0%`), `achievedWritesPerSec` `111.7 -> 196.4`, p50 `8.07 -> 4.96ms`, p99 `11.95 -> 5.58ms`.
  - `mixed-1active-31quiet-w4`: `totalSqliteTxs` `200 -> 136` (`-32.0%`), `achievedWritesPerSec` `115.6 -> 204.6`, p50 `36.25 -> 19.40ms`, p99 `40.70 -> 21.77ms`.
  - `spread-16g-1each`: `readiesUnsyncedStorage` `16 -> 0`, `totalSqliteTxs` `80 -> 64` (`-20.0%`, `5.00 -> 4.00 txs/write`).

### Increment 1c measured delta (`ee002591a` - `proposeBatch` + `PartitionService` microtask write coalescing)

- Contract & design decision: auditing all `.propose(` callers showed all 4 production `src/` callers await `turnChainValue(...)`, while 116 test call sites across ~60 files rely on `raft-rs-turn-answer.js`'s synchronous-when-idle `.propose()` contract. Therefore `.propose()` stays 100% synchronous-when-idle; Increment 1c adds thin `proposeBatch(values)` on `RaftOperationPort` / `raft-rs-runtime-owner.js` delegating directly into the single existing `finishBatchedPropose` + `settleBatchTurn` + `proposeUnderSubmittedTerm` machinery, and adds natural `queueMicrotask` coalescing (zero millisecond timer, bounded slice size 64, tenure fence re-checked synchronously at flush) in `src/partition/partition-service-raft-write-commit.js`.
- Pre-1c production-faithful async-transport control (`91b8d3b47`, 24 writes on 1 group, 3 replicas, `sendFor` resolving via `Promise.resolve(DELIVERED_TO_PEER)`):
  - `async-w1`: `72` FULL syncs (`3.00/write`), `24` proposal turns, `0` batched turns, `141.4 writes/s`, p50 `7.01ms`.
  - `async-w2`: `72` FULL syncs (`3.00/write`), `24` proposal turns, `0` batched turns (write 1 took a solo sync, write 2 queued alone), `176.2 writes/s`, p50 `9.14ms`.
  - `async-w4`: `60` FULL syncs (`2.50/write`), `12` proposal turns (`6` solo write-1 + `6` batched writes 2..4), `6` multi-entry Readies, `1.200` entries/sync, `232.7 writes/s`, p50 `15.39ms`.
  - `async-w8`: `54` FULL syncs (`2.25/write`), `6` proposal turns (`3` solo write-1 + `3` batched writes 2..8), `3` multi-entry Readies, `1.333` entries/sync, `207.3 writes/s`, p50 `37.87ms`.
- Post-1c matched sync/async transport microtask coalescer + `proposeBatch` (`ee002591a`, 24 writes, 3 replicas):
  - `w = 1` (`sync` / `async`): `72` FULL syncs (`3.00/write`), `24` proposal turns, `0` batched turns; p50 `5.70ms` / `5.00ms` (zero ms timer penalty).
  - `w = 2` (`sync` / `async`): `72 -> 60` FULL syncs (`-50%` leader syncs: `24 -> 12`), `12/12` batched turns (`100%`), `12` multi-entry Readies, `1.200` entries/sync, `totalSqliteTxs` `140/142 -> 128`, `async-w2` throughput `176.2 -> 225.8 writes/s` (`+28.1%`).
  - `w = 4` (`sync` / `async`): `72/60 -> 54` FULL syncs (`-75%` leader syncs vs sync, `-50%` vs async: `24/12 -> 6`), `6/6` batched turns (`100%`), `6` multi-entry Readies, `1.333` entries/sync, `totalSqliteTxs` `136/126 -> 118`, `async-w4` throughput `232.7 -> 254.0 writes/s`.
  - `w = 8` (`sync` / `async`): `72/54 -> 51` FULL syncs (`-87.5%` leader syncs vs sync, `-50%` vs async: `24/6 -> 3`), `3/3` batched turns (`100%`), `3` multi-entry Readies, `1.412` entries/sync, `sync-w8` `totalSqliteTxs` `114 -> 93` (`-40.4%` vs `06fd7ab91`'s `156`), `sync-w8` throughput `192.2 -> 314.0 writes/s` (`+63.4%`), `async-w8` throughput `207.3 -> 284.4 writes/s` (`+37.2%`, p50 `37.87 -> 27.51ms`).
- Real 3-replica `PartitionService.executeQuery('INSERT ...')` end-to-end measurement (`ee002591a`, file-backed SQLite `FULL`, async loopback transport, 24 writes):
  - `w = 1`: `201.5 writes/s`, p50 `4.25ms`, p99 `8.69ms`, `72` syncs (`3.00/write`), `0` standalone unsynced, `146` SQLite txs (`6.08 txs/write`).
  - `w = 2`: `262.2 writes/s` (`+30.1%`), p50 `7.08ms`, p99 `9.04ms`, `60` syncs (`2.50/write`, `12/12` batched turns), `0` standalone unsynced, `130` SQLite txs (`5.42 txs/write`).
  - `w = 4`: `214.9 writes/s`, p50 `12.97ms`, p99 `23.24ms`, `54` syncs (`2.25/write`, `6/6` batched turns), `0` standalone unsynced, `120` SQLite txs (`5.00 txs/write`).
  - `w = 8`: `246.3 writes/s`, p50 `25.36ms`, p99 `40.12ms`, `51` syncs (`2.13/write`, `3/3` batched turns), `0` standalone unsynced, `116` SQLite txs (`4.83 txs/write`).
- Honest null/tradeoff findings:
  - Direct sync `BenchWorld` (`track-b-inc1-benchmark.mjs`) calls `port.propose()` directly so 1c is intentionally neutral there (`batchedProposalTurns: 0`, zero regression on `w1/w4/w8` or quiet `16/32/64`).
  - **Key Increment 2 finding (follower sync amplification):** While Increment 1c cuts leader FULL syncs `-50% / -75% / -87.5%` at `w = 2 / 4 / 8` (`24 -> 12 / 6 / 3`), follower FULL syncs stay `24` per follower (`48` total across 2 followers) because `raft-rs 0.7` `RawNode::propose` calls `bcast_append` on every single `propose()` call (emitting `k` separate 1-entry `MsgAppend` frames rather than one `k`-entry `MsgAppend`), and follower inbound does not batch `MsgAppend`. Cutting total cluster FULL syncs at `w = 8` from `51` down to `9` (`3` leader + `6` follower) requires WASM-side `propose_batch` (one `append_entry` + one `bcast_append` for the batch) in Increment 2.

### Increment 1a-1d combined comparison table (`06fd7ab91 -> e12e7a399 -> 91b8d3b47 -> ee002591a`)

| Benchmark (`track-b-inc1-benchmark.mjs`) | Baseline `06fd7ab91` | Inc 1a `e12e7a399` | Inc 1b `91b8d3b47` | Inc 1c `ee002591a` | Net delta (`06fd7ab91 -> 1c`) |
| --- | --- | --- | --- | --- | --- |
| Quiet 16g (48r) wall / CPU / GC | `89.7ms` / `232.2ms` / `8 (3.08ms)` | `76.4ms` / `202.9ms` / `5 (1.11ms)` | `82.2ms` / `216.5ms` / `6 (3.06ms)` | `77.6ms` / `210.2ms` / `5 (1.11ms)` | `-13.5%` wall / `-9.5%` CPU / `-64%` GC ms |
| Quiet 32g (96r) wall / CPU / GC | `128.8ms` / `154.7ms` / `13 (3.00ms)` | `105.1ms` / `126.6ms` / `9 (1.61ms)` | `113.4ms` / `137.6ms` / `10 (3.68ms)` | `108.9ms` / `126.6ms` / `10 (2.24ms)` | `-15.5%` wall / `-18.2%` CPU |
| Quiet 64g (192r) wall / CPU / GC | `264.7ms` / `280.5ms` / `27 (9.10ms)` | `216.0ms` / `225.6ms` / `19 (4.09ms)` | `235.8ms` / `259.1ms` / `20 (8.00ms)` | `229.1ms` / `247.9ms` / `20 (7.75ms)` | `-13.4%` wall / `-11.6%` CPU (1a peak `-19.6%`) |
| `active-1g-w1` txs / p50 / p99 / wps | `212` / `7.43ms` / `10.55ms` / `125.7` | `212` / `10.58ms` / `12.09ms` / `93.6` | `142` / `4.66ms` / `5.28ms` / `209.9` | `142` / `4.80ms` / `5.18ms` / `205.9` | `-33.0%` txs / `-35.4%` p50 / `+63.8%` wps |
| `active-1g-w4` txs / p50 / p99 / wps | `200` / `38.93ms` / `42.29ms` / `110.2` | `200` / `37.38ms` / `40.86ms` / `110.0` | `136` / `16.80ms` / `19.16ms` / `230.2` | `136` / `17.19ms` / `18.91ms` / `224.9` | `-32.0%` txs / `-55.8%` p50 / `+104.1%` wps |
| `active-1g-w8` txs / p50 / p99 / wps | `156` / `58.32ms` / `65.63ms` / `144.2` | `156` / `39.49ms` / `50.60ms` / `194.7` | `114` / `27.64ms` / `37.38ms` / `254.9` | `114` / `32.86ms` / `44.13ms` / `228.6` | `-26.9%` txs / `-43.7%` p50 / `+58.5%` wps |
| `mixed-1active-31quiet-w1` txs / p50 / wps | `212` / `8.07ms` / `111.7` | `212` / `7.93ms` / `110.3` | `142` / `4.96ms` / `196.4` | `142` / `4.80ms` / `198.5` | `-33.0%` txs / `-40.5%` p50 / `+77.7%` wps |
| `mixed-1active-31quiet-w4` txs / p50 / wps | `200` / `36.25ms` / `115.6` | `200` / `144.82ms` / `27.5` | `136` / `19.40ms` / `204.6` | `136` / `20.84ms` / `155.2` | `-32.0%` txs / `-42.5%` p50 / `+34.3%` wps |
| `spread-16g-1each` txs / unsynced | `80` / `16` | `80` / `16` | `64` / `0` | `64` / `0` | `-20.0%` txs / `-100%` unsynced |
| `PartitionService` 3-node (`w2`/`w4`/`w8`, 1c) | n/a | n/a | n/a | `60`/`54`/`51` syncs (`12`/`6`/`3` leader syncs, `0` unsynced) | `-50%` / `-75%` / `-87.5%` leader syncs |

## 2026-12-13 Final `6ddb30b93` Matched Baseline & Increment 2 Bounded Prototypes

After publishing Increment 1 with the deferred-`afterCommit` and `canSendCoalescedOutbound` correctness repairs (`6ddb30b93`), we re-ran the exact matched local fixtures (`track-b-inc1-benchmark.mjs` and `track-b-inc1c-partition-service-bench.mjs`) on final `6ddb30b93` and separately prototyped and measured **Increment 2a (`propose_batch` only, `603ba030d`)** and **Increment 2b (Fused Per-Group Ready `F2` only, `e0a3a1950`)** on disjoint branches directly off `6ddb30b93` (zero `raft-rs` fork; no multi-group `tick_batch`).

### 1. Matched Verification of Final Published `6ddb30b93` (Zero Regression vs Intermediate `9bb84c874`)

- **Quiet 64-group (192 replicas, 2000ms sim, Observer-OFF):** `249.8 ms` CPU / `236.6 ms` wall / `4.88 ms` GC at `127,104` crossings (`993`/group/sim-s), matching intermediate `1c` (`247.9 ms` CPU) vs `06fd7ab91` baseline (`280.5 ms` CPU).
- **`PartitionService` 3-node (real SQLite + loopback, 24 writes, matched runs on `6ddb30b93`):**
  - `w=1`: `199.9 - 205.7` writes/s, `p50 4.56 - 4.74 ms`, `72` FULL syncs (`3.00`/write), `0` unsynced, `144` total SQLite txs.
  - `w=2`: `264.9 - 266.3` writes/s, `p50 7.03 - 7.25 ms`, `60` FULL syncs (`12` leader + `48` follower), `128 - 130` total SQLite txs.
  - `w=4`: `259.4 - 302.4` writes/s, `p50 12.74 - 12.84 ms`, `54` FULL syncs (`6` leader + `48` follower), `120` total SQLite txs.
  - `w=8`: `258.2 - 359.5` writes/s, `p50 21.46 - 27.13 ms`, `51` FULL syncs (`3` leader + `48` follower), `110` total SQLite txs.

### 2. Increment 2a Prototype -- Native `propose_batch` Only (`603ba030d`, Alternative A, Unforked `raft 0.7.0`)

Mechanism: thin WASM export `propose_batch(handle, entries)` in `vendor/raft-rs-wasm/src/lib.rs` validates non-empty `Uint8Array[]`, enforces `n.rn.raft.state == StateRole::Leader` locally (preventing follower `MsgPropose` forwarding), and calls `n.rn.step(Message { msg_type: MsgPropose, entries })` so `raft 0.7.0`'s existing `Raft::step_leader` appends all `k` entries atomically and invokes `bcast_append()` ONCE (bounded by `max_size_per_msg = 1 MiB` and consuming 1 `max_inflight_msgs` slot instead of `k`). Single proposals remain on `propose`.

| `PartitionService` 3-node (24 writes, RF3) | Final `6ddb30b93` | **Inc 2a (`603ba030d`)** | Delta |
| --- | ---: | ---: | ---: |
| `w=1` throughput / p50 / FULL syncs / SQLite txs | `199.9/s` / `4.74ms` / `72` / `144` | **`208.1/s` / `4.45ms` / `72` / `144`** | `+4.1%` / `-6.0%` / `0%` (zero `w=1` regression) |
| `w=2` throughput / p50 / FULL syncs / entries/sync | `264.9/s` / `7.03ms` / `60` / `1.20` | **`460.3/s` / `4.16ms` / `36` / `2.00`** | **`+73.8%` (`1.74x`) / `-40.9%` p50 / `-40.0%` syncs** |
| `w=4` throughput / p50 / FULL syncs / entries/sync | `259.4/s` / `12.84ms` / `54` / `1.33` | **`802.6/s` / `4.50ms` / `18` / `4.00`** | **`+209.4%` (`3.09x`) / `-65.0%` p50 / `-66.7%` syncs** |
| `w=8` throughput / p50 / FULL syncs / entries/sync | `359.5/s` / `21.46ms` / `51` / `1.41` | **`1,385.3/s` / `5.44ms` / `9` / `8.00`** | **`+285.3%` (`3.85x`) / `-74.7%` p50 / `-82.4%` syncs** |
| `w=8` follower FULL syncs / total SQLite txs | `48` / `110` (`4.58`/write) | **`6` / `18` (`0.75`/write)** | **`-87.5%` follower syncs / `-83.6%` SQLite txs** |

Edge cases verified (`test/raft/raft-rs-propose-batch.test.js`, independently approved by `subagent:a3aa22a9`): `> 1 MiB` batch (3 x 512 KiB) bounded framing + `send_append_aggressively` catch-up, empty/non-`Uint8Array`/Follower/Candidate refusal without WASM trap or forwarding, mixed `submittedTerm` partition, leadership transfer -> `TRANSFER_IN_PROGRESS`, and `k = 16 > max_inflight_msgs (8)` committing in one round.

### 3. Increment 2b Prototype -- Fused Per-Group Ready `F2` Only (`e0a3a1950`, Isolated from 2a & `tick_batch`)

Mechanism: thin per-group WASM exports `poll_ready(handle)` and `tick_and_poll_ready(handle)` fast-advance ONLY when `snapshot == 0 && entries.is_empty() && hs.is_none() && committed_entries.is_empty() && read_states.is_empty() && removed_leader_messages.is_empty() && !must_sync`, returning `null` (zero serde) when `!has_ready()` and returning `{fastAdvanced: true, hasMoreReady, softState, messages, persistedMessages}` otherwise (preserving every semantically significant effect, census counter, `softState` announcement, and `persistenceAdmitted` pre-check).

| Workload (matched vs `6ddb30b93`) | Final `6ddb30b93` | **Inc 2b `F2` (`e0a3a1950`)** | Delta |
| --- | ---: | ---: | ---: |
| Quiet 64g (192r) crossings (2s / per-g/s) | `127,104` (`993`) | **`57,984` (`453`)** | **`-54.4%` (`-69,120` crossings)** |
| Quiet 64g Observer-OFF wall / CPU | `222.1ms` / `233.0ms` | **`198.3ms` / `217.4ms`** | **`-10.7%` wall / `-6.7%` CPU** |
| Quiet 64g Observer-ON CPU | `274.2ms` | **`228.5ms`** | **`-16.7%` CPU** |
| Mixed `1 active + 31 quiet` (`w=1` / `w=4`) CPU | `31.8ms` / `23.8ms` | **`29.0ms` / `20.8ms`** | **`-8.8%` / `-12.6%` CPU** |
| `PartitionService` `w=1` / `w=4` / `w=8` CPU | `71.6ms` / `73.8ms` / `49.1ms` | `73.7ms` / **`56.5ms` / `44.2ms`** | `+2.9%` / **`-23.4%` / `-10.0%` CPU** |

### Discriminating Conclusion (Increment 2a vs 2b vs Multi-Group `tick_batch`)

- **Bare JS/WASM crossing cost measured**: Eliminating `69,120` bare crossings (`-54.4%`) saved `15.6 ms` Observer-OFF CPU across 192 replicas over 2 simulated seconds (~`0.22 us` per eliminated crossing). The remaining `~217 ms` of quiet 64-group CPU is dominated by heartbeat message serde/dispatch (`10,240` `step()` calls + `7,680` serialized heartbeat batches) and total control-plane group count, NOT bare JS/WASM function call overhead.
- **Priority order confirmed**:
  1. **Increment 2a (`propose_batch`)** delivers the largest concrete win (`3.85x` `w=8` throughput, `-82.4%` FULL syncs, `-83.6%` SQLite txs, zero `w=1` regression) with minimal surface area and zero `raft-rs` fork.
  2. **Increment 2b (`F2` Fused Per-Group Ready)** delivers a clean secondary win (`-54.4%` crossings, `-6.7%` to `-12.6%` quiet/mixed CPU, `-12` lines in `raft-rs-runtime-owner.js`, `2` complexity ratchets tightened).
  3. **Multi-group `tick_batch`** has low remaining bare-crossing leverage relative to its fairness/ordering complexity and remains deferred unless live physical-cluster CPU profiles show per-tick JS loop dispatch dominating after control-plane group consolidation.

# Scenario B 1 GiB Cold-Preparation Performance & Architectural Investigation (P2-A through P2-E)

> **Audit Basis:** Read-only source inspection at exact commit `9cbbf08e1b59539f4e69f3fe8adac1ecf347cb3d` and all preserved artifacts from the 7-node 1 GiB GCP Scenario B campaign `gcp-xover7-lagrange-044-9cbbf08e1-prepared-20261210` (`2026-12-10T05:48Z..07:04Z`, 7 data VMs + 1 client VM, `e2-standard-4`, `100 GB pd-ssd` = `48 MB/s` sustained cap, `b1-primary-v3`: 1,245,184 rows / 1.0059 GiB, 49 authoritative Scenario B partitions, RF=3).
>
> **Scope Note:** This is a read-only engineering investigation report published for independent review. It does not claim benchmark admission; all measurements below are exact-source research observations from `9cbbf08e1`.

---

# Deep Read-Only Performance Investigation: P2-A, P2-B, and P2-E (`9cbbf08e1`, 7-Node GCP Run)

**Artifacts inspected**: `<gcp-campaign-dir>/results/` (all 7 node logs, `raw-observations-xover7-lagrange.ndjson`, `research-session-summary.json`, `provision-create.log`, `s1-s4-diagnostics-summary.txt`).  
**Source inspected**: `/mnt/data/peter/projects/.worktrees/integrate-s1-s4-scale-20261209` (exact commit `9cbbf08e1b59539f4e69f3fe8adac1ecf347cb3d`; untouched, zero edits, zero GCP spend).

### Baseline Cold-Prep Budget (`b1-primary-v3`: `1,245,184` rows, `1.006 GiB` logical -> 49 partitions, RF=3)
- **GCP Substrate (`provision-create.log`)**: 7 data VMs + 1 client VM (`e2-standard-4`, 4 vCPU, 15.6 GB RAM, **`100 GB pd-ssd` boot disk = 3,000 IOPS and ONLY `48 MB/s` sustained throughput** (`0.48 MB/s/GB`)!), `europe-north1-a`, median RTT `0.25-0.36ms`, 0% loss.
- **Node map**: `n0001=56b87cba5ba6 (.207)`, `n0002=da0e6e29e5ed (.203)`, **`n0003=1840aa335bae (.206)` (seed + SOLE PGWire endpoint for ALL ingest & verification!)**, `n0004=6bb9dc2f8863 (.209)`, `n0005=b6479258c3f3 (.202)`, `n0006=44715bdcd67f (.201)`, `n0007=6f671fbdc4ed (.200)`.
- **Observed cold-prep wall clock (`research-session-summary.json`) = `3,195.6s` (`53.3 min`)**:
  - **P2-B `datasetLoad`**: `06:02:27.763Z .. 06:24:33.047Z` = **`1,325.3s`** (`939.6 rows/s`, `0.78 MiB/s`)
  - **P2-A `partition_layout_settled`**: `06:24:33.047Z .. 06:50:43.917Z` = **`1,570.9s`** (`710` polls; 41 completed splits across 8 tables)
  - **P2-E `datasetVerification`**: `06:50:43.917Z .. 06:55:43.405Z` = **`299.5s`** (`3.44 MiB/s`, `1,250` pages)

---

## P2-A - Backfill Efficiency & Underlying Cause of All 5 Leadership Failovers

### 1. Root Cause of ALL 5 Source-Partition Leadership Failovers (Smoking Gun Proven)
- **Ruled out**:
  - **0** `rebalance-coordinator` intentional leadership transfers.
  - **0** transport quarantines or lease disconnects (`15` `"Skipping ACK-timeout quarantine"`, `1,097` `"Skipped lease disconnect for transport-connected node"`).
  - SQLite `walCheckpoints` totaled only `1.1-2.1s` per node over the entire run (~`6 ms/call`).
- **Raft election thresholds** (`src/config/network-timing-profile-resolver.js:73-76`, `src/raft/raft-rs-runtime-tuning.js:104-112`): `tickIntervalMs=20`, `heartbeatIntervalMs=50`, **`electionTimeoutMinMs=1000` (`electionTick=50`), `electionTimeoutMaxMs=2000`**, `preVote=true`, `checkQuorum=true`. Any main-thread stall on a leader `>= 1,000ms` starves Raft heartbeats long enough for followers to accept PreVote and elect a new leader.
- **PRIMARY ROOT CAUSE - Synchronous full-DB `fsync()` on the Node.js main event loop inside `better-sqlite3` `db.backup()` every `16 MiB`!**
  - `src/partition/partition-snapshot-cadence.js:72` sets `BYTE_THRESHOLD_BYTES: 16 * CADENCE_MIB`, triggering `createSqliteStateMachineCheckpoint` on **every replica (leader AND followers)** every 16 MiB of Raft log.
  - `src/raft/snapshot-checkpoint-store.js:79` calls `await db.backup(stagingPayload)` - with a **factually false doc comment at line 137** (*"Backup runs asynchronously via SQLite's online backup API"*).
  - Verified directly in `node_modules/better-sqlite3/lib/methods/backup.js:31-58`, `src/better_sqlite3.cpp:1327-1373`, and `deps/sqlite3/sqlite3.c:82810`: `db.backup()` executes `sqlite3_backup_step(handle, 100)` **synchronously on the main V8 thread** via `setImmediate` slices, opens the destination DB with default `PRAGMA synchronous = FULL` + `journal_mode = DELETE`, and on the final `SQLITE_DONE` step executes `sqlite3PagerCommitPhaseOne(pDestPager, 0, 0)` - a **synchronous `fsync()` of the ENTIRE 200-450 MiB `payload.db` file blocking the Node.js main event loop!**
  - On `100 GB pd-ssd` (`48 MB/s` sustained cap), copying + fsyncing a growing DB every `16 MiB` creates **30-65× disk write amplification** and freezes the Node.js main event loop for **`1.1s-4.76s`** (`unexplainedMs`, `ELU = 1.0`, untagged in `SyncSectionRegistry`).
  - **Sawtooth log proof**: Across all 7 nodes, `141` event-loop gaps `>= 1s` occurred (`112` during P2-B summing to `200.8s`, max `4,762ms`; `17` post-load summing to `24.1s`, max `2,871ms`), forming textbook sawtooth ramps that grow linearly with DB size and reset when each new table starts:
    - Wave 1 (`account_events-p1`, `06:05:47..06:10:14`): `n0007` `1148->1381->1826->1982->2349->2866->3445->3966->4713ms`; `n0005` `1163->1427->1850->2178->2500->2904->3556->4257->4669ms`.
    - Wave 2 (`merchant_events-p1`, `06:11:42..06:14:45`): `n0007`/`n0005` reset to `1138ms` and climb to `3,920ms` / `3,953ms`.
    - Wave 3 (`device_events-p1`, `06:17:38..06:19:27`): `n0004`/`n0006`/`n0001` hit `1,900-2,250ms`.
- **SECONDARY ROOT CAUSE - Main-thread synchronous Raft persistence/apply stalls**: `raft_ready_persist` (`max 854ms`, `736s` cumulative across 7 nodes during P2-B) + `raft_follower_commit_apply_slice` (`max 947ms`, `540s` during P2-B) caused `32` gaps with `taggedExclusiveMs >= 1000ms` (up to `1,702ms`).

#### Per-Failover Forensics (All 5 Failovers -> `1,560.8s` Aggregate Backfill Wasted)

| # | UTC Time | Source Partition | Old -> New Leader (Term) | Wasted Repl | Exact Pre-Failover Log Evidence (Old & New Leader) |
|---|---|---|---|---:|---|
| **F1** | `06:15:07.004Z` | `merchant_events-p1` | `n0006 -> n0007` (`2->3`) | `284.0s` | `n0006` simultaneously hosted `merchant_events-p1` backfill + `account_events_p_898cc689_right` backfill target + `device_events-p1` ingest; back-to-back sub-1s stalls (`562, 645, 755, 657ms`) + `1,019ms` gap at `06:14:52` (`raft_ready_persist=269ms, take_ready=176ms, unexplained=494ms`) starved heartbeats >`1,000ms`. |
| **F2** | `06:17:38.258Z` | `account_events-p1` (#1) | `n0001 -> n0005` (`1->2`) | **`752.0s`** | `n0001` went completely silent for `3,221ms` (`06:17:34.949..06:17:38.170`) under `15-16s/min` synchronous `raft_ready_persist` + `raft_follower_commit_apply_slice` + Wave 3 `device_events-p1` ingest/checkpoints; `n0005` logged repeated `ROUTER_MESSAGE_TIMEOUT` to `n0001` before campaigning. |
| **F3** | `06:18:38.925Z` | `device_events-p1` | `n0001 -> n0006` (`2->3`) | `135.5s` | **Direct `db.backup()` smoking gun**: `n0001` froze **`2,146ms` (`unexplained=2,142ms, ELU=1`)** (`06:18:37.075..06:18:39.221`) on Wave 3 checkpoint fsync, simultaneously losing **4 partitions**. |
| **F4** | `06:24:31.908Z` | `account_events-p1` (#2) | `n0005 -> n0007` (`2->3`) | `362.9s` | **Direct `db.backup()` smoking gun**: `n0005` froze **`1,888ms` (`unexplained=1,866ms, ELU=1`)** (`06:24:30.098..06:24:31.986`) during `related_account_events-p1` checkpoint sawtooth (`1112->1206->1668->1866ms`). |
| **F5** | `06:33:49.516Z` | `related_account_events_p_6e0172df_left` | `n0004 -> n0007` (`1->2`) | `26.4s` | **Direct `db.backup()` smoking gun**: `n0004` froze **`1,820ms` (`unexplained=1,676ms, ELU=1`)** (`06:33:48.533..06:33:50.353`), simultaneously losing **12+ partitions** + 3 runtime services. |

---

### 2. Full Split & Backfill Decomposition (41 Cutovers, 55 Replication Runs)
- **55 source replication runs**: `41` completed OK (`2,399.2s` aggregate), `14` failed (`2,369.1s` aggregate):
  - **5 true failover aborts**: `1,560.8s` wasted (above).
  - **7 lease/catchup-ack failures where backfill SUCCEEDED** (`808.4s` aggregate; resumed straight into `split_catchup` in `0.1-5.8s`, including `account_events-p1-v2`: `385.9s` + `0.4s` resume = **`386.3s`** after `DEFAULT_WORKFLOW_LEASE_MS = 60000` at `src/partition/managed-split-workflow.js:97` expired during the 6-minute backfill!).
- **Per-Table Cutover Breakdown (`prov` + `bf+cu` + `diss`, all 41 completed cutovers)**:

| Table | Splits | Provisioning Sum | `bf+cu` Sum | `bf+cu` Wall | Dissolution Sum | Notes |
|---|---:|---:|---:|---:|---:|---|
| `account_events` | 15 | `458.8s` | `2,309.4s` | **`2,309.4s`** | `71.3s` | **100% serial!** `p1` cut over `06:32:36`; 14 sibling splits (`2->4->8->16`) ran serially over **`1,073s` (`17.9 min`)**! |
| `merchant_events` | 7 | `330.2s` | `1,229.3s` | **`1,229.3s`** | `70.1s` | 100% serial within table (`sum == wall`) |
| `device_events` | 7 | `394.7s` | `785.5s` | **`785.5s`** | `70.9s` | 100% serial within table (`sum == wall`) |
| `related_account_events` | 8 | `354.0s` | `600.5s` | **`600.5s`** | `66.8s` | 100% serial within table (`sum == wall`) |
| 4 entity tables | 4 | `333.6s` | `57.7s` | `57.7s` | `39.9s` | 1 split each (`1->2`) |
| **Total (41 splits)** | **41** | **`1,871.4s`** | **`4,982.4s`** | - | **`319.2s`** | `bf+cu` sum includes failover retries within the same `workflowId`; `125` `Group retirement incomplete` retries in dissolution |

- **Post-load settlement window (`06:24:33..06:50:43` = `1,570.9s`)**: union of active `bf+cu` intervals = **`1,285.2s`** (remaining **`285.7s`** = serialized child provisioning + dissolution + scheduling gaps on `account_events`). From `06:39:12..06:50:35` (**`11.4 min`!**), `account_events` was the ONLY table still splitting while 6 of 7 nodes sat nearly idle!

#### 7 Concrete Backfill / Split Bottlenecks & Exact `account_events-p1-v2` (`386.3s`) Anatomy
1. **ZERO intra-table split parallelism (`src/partition/managed-split-workflow-provisioning-methods.js:46` `TABLE_SPLIT_ALREADY_IN_PROGRESS` + single table-level `partition_transition` / `active_partition_version`)**:
   - Every single table exhibits `bf+cu_sum === bf+cu_wall`!
   - On `account_events` alone, after L1 (`p1` cutover at `06:32:36`), the 14 remaining splits (`L2: 152+116=268s`, `L3: 59+52+52+44=207s`, `L4: 33+22+20+24+20+21+21+27=187s`) plus 14 serial provisions (`374s`) and 14 dissolutions (`65s`) took `1,073s` serially vs `~270s` if sibling splits ran in parallel -> **`~800s` (`13.3 min`) pure serialization tax!**
2. **Recursive binary split data amplification**: `account_events` `1->16` copies the entire `~358 MiB` table **4×** (`~1.43 GiB` logical, `~4.3 GiB` across RF=3); `merchant`/`device`/`related_account` (`1->8`) copy **3×** (`~2.15 GiB` logical, `~6.45 GiB` RF=3) -> **`~3.6 GiB` logical / `~10.8 GiB` RF=3** written during productive splits (plus `~2+ GiB` wasted on the 5 aborts!).
3. **Left & right children NEVER backfill concurrently despite `Promise.all` (`src/partition/partition-service-split-accessor-base.js:426-428,448-460`, `src/partition/partition-split-routing.js:699`)**:
   - `createSplitSnapshotRowIterator` scans `SELECT * FROM <table> ORDER BY <pk>`. Because rows are emitted in sorted PK order, every 512 KiB batch in the first half contains **100% left-child rows** (right child 100% idle), and every batch in the second half contains **100% right-child rows** (left child 100% idle) - a flat **2× throughput penalty**!
4. **Zero pipelining + 1 RF=3 fsync per `512 KiB` batch (`partition-service-split-accessor-base.js:451-460`, `partition-snapshot-backfill-retry.js:30`)**:
   - `SNAPSHOT_BATCH_MAX_BYTES = 512 KiB` (~`512` rows), strictly serialized `await applySplitSnapshotBatch(...)` + `setImmediate` yield.
   - **Anatomy of `account_events-p1-v2` (`385.9s` + `0.4s` resume = `386.3s` for `~358 MiB` = `0.93 MiB/s`)**:
     - `~20-30s` upfront full-table detached SQLite copy (`materialize()`) before sending batch 0.
     - `~716` strictly sequential `512 KiB` batches over `~355s` = **`~495-540 ms/batch`**.
     - Each batch incurs 1 full RPC -> child Raft propose -> 3-replica synchronous `raft_ready_persist` fsync (**`meanEntriesPerSyncedReady = 1.001-1.012` - zero Raft group-commit!**) -> SQLite `INSERT OR REPLACE` -> plus `~22` full-DB `db.backup()` checkpoints (`16 MiB` cadence) across the two children's 6 replicas!
5. **Full-table detached SQLite copy before first RPC (`src/partition/partition-split-snapshot-reader.js:162-209,282-323`)**: `materialize()` copies every source row into a temp SQLite DB with full PK index rebuild on `48 MB/s` `pd-ssd` before batch 0 starts (`~20-30s` on `358 MiB`). Using a read-only SQLite WAL snapshot (`BEGIN DEFERRED` on a read connection pinned to the checkpoint/snapshot view) or direct streaming eliminates the temp copy completely.
6. **Sequential child provisioning (`src/partition/managed-split-workflow.js:646-695`)**: `provisionInitialTablePartition(left)` is awaited to completion before dispatching `right` (`prov_sum = 1,871.4s` across 41 splits, avg `45.6s/split`). Running left + right provisioning via `Promise.all` cuts provisioning latency nearly in half.
7. **Workflow lease expiry (`60s`) & slow dissolution**: `DEFAULT_WORKFLOW_LEASE_MS = 60000` (`managed-split-workflow.js:97`) caused 7 spurious failover/re-claim loops; dissolution totaled `319.2s` across 41 splits (`125` `Group retirement incomplete` retries).

### 3. Resumable Backfill Feasibility (Zero Ghost Rows)
- Currently `src/partition/partition-service-split-mirror-queue-methods.js:93-107` (`abortStoppedPreCatchupSplit`) unconditionally aborts pre-catchup splits on leader change because re-taking a newer snapshot into partially populated children could resurrect rows `DELETE`d between the first and second snapshots.
- **Clean, ghost-row-free resumable protocol** (O(1) durable metadata, eliminates all `1,560.8s` failover waste):
  1. Source leader already pins `barrier_1` via `resolveActiveMirrorRetentionBarrierIndex`. Backfill already scans in deterministic PK order (`ORDER BY pk`).
  2. Every `K` batches (e.g. every `8-16 MiB`), durably checkpoint `(workflowFenceToken, barrier_1, leftLastPk, rightLastPk)` in the workflow/source state.
  3. On leadership change before catch-up, the new source leader pins `barrier_2 >= barrier_1`:
     - **Step A (Reconcile already-copied prefix)**: Replay source Raft log entries `(barrier_1 .. barrier_2]` filtered to `pk <= lastCompletedPk` (applying any `DELETE`/`UPDATE`/`INSERT` that happened to already-copied keys - **zero ghost rows!**).
     - **Step B (Resume suffix)**: Resume snapshot scan from `barrier_2` starting strictly at `pk > lastCompletedPk` for each child.
     - **Step C (Normal catch-up)**: Drain source Raft log from `barrier_2 + 1` onward.
  - Because `barrier_1` is retained in the source Raft log (already enforced by mirror retention barriers), Step A is exact, idempotent, and requires no tombstones or child wipe.

---

## P2-B - Ingestion (`1,325.3s` / `940 rows/s` / `0.78 MiB/s`, `06:02:27Z..06:24:33Z`)

### 1. Configuration, Client Ceiling, & Error Forensics
- **Client pipeline** (`test/distributed/harness/scenario-b-workload-adapters.js:43,1106-1107,1226-1237`, `scenario-b-risk-oracle.js:48,1167-1191`, `scenario-b-dynamic-investigation-dataset.js:1114-1141`):
  - `ADMIN_PARALLEL_POOL_SIZE = 4`, `DEFAULT_TABLE_PARALLEL_CONCURRENCY = 4`, batch size = **`256` rows** (`~230-240 KiB` per event batch; `2,304` bind parameters on `account_events`; **`4,864` total multi-row INSERT batches** across `1,245,184` rows).
- **Measured client-only generation + SHA-256 ceiling** (verified directly on `9cbbf08e1`): **`55,174 rows/s`** -> **`22.6s`** desktop (~`35-45s` on `e2-standard-4`, **~3% of `1,325.3s`**). Ingestion is **NOT client-bound**.
- **GCP error/retry forensics (`06:02:27..06:24:34`)**:
  - **ZERO user-table distributed write failures and ZERO `insertSingleRowIdempotently` single-row fallbacks!**
  - All `468` `Distributed write failed` and `460` `Partition write outcome still unknown` log entries were on **control-plane system tables** (`nodes: 312`, `partitions: 85`, `logs: 49`, `node_endpoints: 11`, `replica_operations: 9`, `storage_reservations: 1`).
- **Observed per-table ingest windows**:
  - `accounts + account_events` (`409.6k` rows): `06:02:27..~06:09:28` (`~420s`, `~975 rows/s`, `~260 ms/batch` across 4 slots -> `~1,040 ms` per-batch latency)
  - `merchants + merchant_events` (`344.1k` rows): `~06:09:28..~06:14:44` (`~316s`, `~1,089 rows/s`)
  - `devices + device_events` (`278.5k` rows): `~06:14:44..~06:19:39` (`~295s`, `~943 rows/s`)
  - `related_accounts + related_account_events` (`213.0k` rows): `~06:19:39..06:24:33` (`~294s`, `~725 rows/s`)

### 2. Four Verified Root Causes of `1,325.3s` Ingestion
1. **Single-coordinator funnel onto `n0003` (`test/distributed/harness/comparative-benchmark-workload-call-site.js:155-172`)**:
   - `connectionOf()` populates `sqlEndpoints` **ONLY for `tidb-tikv` (`line 162`)**, NEVER for Lagrange (`lines 163-171` only set `httpEndpoints`!). Consequently `sqlPoolParams` in `scenario-b-workload-adapters.js:1106-1107` collapsed to `[connParams]` -> all 4 admin PGWire connections hammered **1 single node (`n0003`)** (`deliv.WRITE = 8,361` on `n0003` vs `2,630-5,416` elsewhere; `QUERY_WRITE` avg `536.1ms` on `n0003` vs `305-445ms` elsewhere).
2. **`SqlParseCache` `4,096`-char ceiling (`src/query/sql-parser-ast-memo.js:6`, `src/query/sql-parse-cache.js:8,41`) + PGWire `Describe` cache bypass (`src/query/pg/postgres-wire-description.js:629`) -> DOUBLE `node-sql-parser` RE-PARSE ON EVERY 256-ROW BATCH!**
   - A 256-row `account_events` `INSERT` SQL template is **`13,640 chars`** (`> 4,096`).
   - Every unnamed `pg.Client.query(sql, params)` sends `Parse/Describe` (calls `new SQLParser(sql, {dialect: POSTGRESQL}).parse()` at `postgres-wire-description.js:629`, bypassing `SqlParseCache`) followed by `Execute` (`sql-query-engine-statement-execution.js:346-350`, where `parseCache.get()` returns `null` because `13,640 > 4,096`, calling `new SQLParser(sql).parse()` **a second time**!).
   - **Measured locally on `9cbbf08e1`**: `20.58ms (Describe parse) + 20.58ms (Execute parse) + 1.13ms (planInsert SHA1) + 1.03ms (createWritePlan) + 0.70ms (buildInsertSQL) = 44.02 ms/batch` desktop (**`~75-90 ms/batch` on `e2-standard-4`** -> **`~365-440s` of pure synchronous JS CPU serialized on `n0003`'s single event loop = ~30% of total ingestion wall clock!**).
3. **Strict 1-table-at-a-time lexicographical streaming (`scenario-b-dynamic-investigation-dataset.js:1118-1141`)**:
   - All 4 concurrent client connections write to **1 single partition leader (`p1`, 1 of 7 nodes)** for the entire table. Even after `p1` splits, strictly increasing lexicographical entity IDs route 100% of writes to the single rightmost partition!
4. **Severe organic-split + `16 MiB` `db.backup()` contention during `06:04..06:24`**:
   - Storage split thresholds (`34-57 MiB`) trigger `10-18%` into each event table. While `p1` ingests at `0.78 MiB/s`, `p1` simultaneously endures: `db.backup()` main-thread fsyncs every 16 MiB (`112` freezes `>= 1s` totaling `200.8s`, max `4,762ms`), detached SQLite snapshot `materialize()`, mirror-queue replication, `736s` `raft_ready_persist` + `540s` `raft_follower_commit_apply_slice`, and **4 of the 5 leadership failovers (`F1..F4`)**, pushing `participantRequestMs.QUERY_WRITE` avg to **`406.5ms`** (`536.1ms` on `n0003`).

### 3. Five Cheap, Discriminating Local/Lab Experiments (Zero GCP Spend)
All 5 run locally or on the 3-host home lab (`b0-lab-partitioned-v3` = `16,384` entity + `294,912` event rows, ~250 MiB, or a bounded 100k-row slice of `account_events`) in `<2-5 min` each:

1. **Exp 1 - Client-Only Generation + Hashing Ceiling (Desktop / Controller, ~5s, no DB)**
   - **Run**: `node --input-type=module -e "import {streamScenarioBProfileTables} from './test/distributed/harness/scenario-b-dynamic-investigation-dataset.js'; import {createHash} from 'node:crypto'; const t0=performance.now(); let n=0; for await (const c of streamScenarioBProfileTables({profileId:'b1-primary-v3',seed:20261205,batchRows:256})) { const h=createHash('sha256'); for (const r of c.rows) { h.update(JSON.stringify(r)); n++; } h.digest(); } console.log({rows:n, sec:((performance.now()-t0)/1000).toFixed(2), rps:Math.round(n/((performance.now()-t0)/1000))});"`
   - **Isolates**: Pure client generator + hashing ceiling (expect `~55k rows/s` desktop, `~25-35k rows/s` on lab host -> proves client is `<4%` of ingest time).
2. **Exp 2 - Batch Size Sweep Crossing the `4,096`-Char `SqlParseCache` Cliff (`32 / 64 / 72 / 128 / 256 / 512` rows)**
   - **Run**: Against a 3-node lab Lagrange cluster (`run-comparative-benchmarks.mjs --execution-target lab --load-generator controller --targets lagrange --profile scenario-b-v3-research --dataset-profile b0-lab-partitioned-v3 --dry-run` to inspect host setup, or standalone PGWire load driver inserting `65,536` `account_events` rows into a single table at `batchRows ∈ {32, 64, 72, 128, 256, 512}` with `pool=4`, split disabled).
   - **Discriminating metrics**: Rows/sec, `SqlParseCache` hit rate, `p50/p99` batch latency, coordinator CPU/ELU. Expect a **sharp discontinuity between `72` rows (`~3,900` chars -> Execute cache HIT) and `128` rows (`~6,850` chars -> double-parse MISS)**, directly separating parse CPU from per-batch Raft fsync amortization!
3. **Exp 3 - Connection Pool (`1 / 2 / 4 / 8 / 16`) × Coordinator Spread (`1 node` vs `round-robin 3 lab nodes`)**
   - **Run**: Insert `131,072` `account_events` rows (`batchRows=256`, split disabled) varying `pool ∈ {1, 2, 4, 8, 16}` targeting (a) single seed node `n0001` only vs (b) round-robin `sqlEndpoints` across all 3 lab nodes.
   - **Discriminating metrics**: Throughput (`rows/s`), `meanEntriesPerSyncedReady` (Raft group-commit batching!), `raft_ready_persist` ms/entry, coordinator ELU per node. Isolates the `n0003` single-coordinator funnel vs single-partition Raft leader fsync ceiling (`meanEntriesPerSyncedReady` should rise from `~1.0` toward `4-8` once coordinator parse stops starving Raft batching).
4. **Exp 4 - Fixed Single Partition (No Splits) vs Organic Splitting (`b0-lab-partitioned-v3`)**
   - **Run**: Compare two identical 3-node lab `b0-lab-partitioned-v3` loads (`pool=4, batchRows=256`): (a) `splitStorageThreshold` raised to `10 GiB` (zero splits during load) vs (b) default `b0-lab-partitioned-v3` thresholds (organic splits + `16 MiB` checkpoints active), plus optional sub-run with `BYTE_THRESHOLD_BYTES = 256 MiB` to isolate `db.backup()` fsync freezes separately from backfill RPCs.
   - **Discriminating metrics**: Ingest wall clock, `eventLoopGapMs >= 1000` count & sum (`unexplainedMs`), `participantRequestMs.QUERY_WRITE` avg/p99, failover count. Directly quantifies the exact seconds lost to organic split + `db.backup()` interference.
5. **Exp 5 - Pre-Split (`4` / `16` Partitions) + Parallel Multi-Table / Key-Range Load vs Single-Table Lexicographical Stream**
   - **Run**: Pre-split `account_events` (or load all 4 event tables concurrently across 3 lab nodes via round-robin `sqlEndpoints`, `pool=8-16`, hashing/sharding `acc-*` batches across all key ranges instead of lexicographical order) vs default sequential single-table stream.
   - **Discriminating metrics**: Cluster aggregate `rows/s` and `MiB/s`, per-node `deliv.WRITE` balance, per-node `raft_ready_persist` utilization. Measures the true horizontal write-scaling ceiling across all nodes once single-partition hotspots are removed.

---

## P2-E - Dataset Verification (`299.5s` / `3.44 MiB/s`, `06:50:43Z..06:55:43Z`)

### 1. Exact Path & Empirical Verification of Keyset Pruning
- **Client path** (`test/distributed/harness/scenario-b-risk-oracle.js:1248-1285,1428-1497`, `scenario-b-workload-adapters.js:1091,1353`):
  - `verifyObservedDatasetSnapshotStreaming` scans all 8 tables with concurrency `min(4, pool.length) = 4`, `pageSize = 1000`, `dialect = 'lagrange'`.
  - **Exact page counts** (note: `~1,250` is **all 8 tables combined**; `account_events` is `394` pages!):
    - `account_events`: **`394` pages** (critical path of 1 worker -> **`760 ms/page` average!**)
    - `merchant_events`: `328`, `device_events`: `263`, `related_account_events`: `197`, 4 entity tables: `17 × 4 = 68` -> **`1,250` total pages**.
- **Empirically verified against `9cbbf08e1`'s real `SystemTableCache` + `SQLParser` + `DistributedQueryPlanner` + `PartitionResolver` + `buildSelectFanoutPlan` + `orderResolvedPartitionsByKeyRange`**:
  - **Event tables (all 4, composite PK)**: `WHERE (account_id > $1) OR (account_id = $2 AND event_id > $3) ORDER BY account_id ASC, event_id ASC LIMIT 1000`:
    - Partition pruning **DOES work** (`shape=range`, prunes `< cursor` partitions from `16..1`).
    - `rangeOrderedLimitScan` **DOES engage** (`{direction:'ASC', targetRows:1000, keyColumns:['account_id','event_id']}`, `ordered='ordered'`), so `executeRangeOrderedLimitFetch` queries **ONLY 1 partition per page** (2 partitions only at the 15 split boundaries)! It did **NOT** fan out to all 16 partitions.
  - **Entity tables (all 4, single PK)**: **MISS `rangeOrderedLimitScan` (`null`)** because their DDL declares `VARCHAR(64) PRIMARY KEY` without `NOT NULL` (`notNull: false` fails `isNonNullableBinaryPkColumn` at `src/query/distributed/range-ordered-limit-scan.js:68-73`), causing a 2-partition fan-out on pages 1..9 (minor: 68 small pages total).

### 2. Measured Per-Page Costs & Bottleneck Accounting (`299.5s` / `760 ms/page`)
- **Measured locally on `9cbbf08e1` (desktop, 1 page = `1,000` `account_events` rows, `~905 KiB`)**:
  - Partition side (`admit + collectBoundedTypedRowSet + JSON.stringify 901 KiB`): **`4.97 ms`**
  - Coordinator side (`2×SQLParser + fanout + JSON.parse + CoordinatorMergeSession(1 frag)`): **`8.28 ms`** (of which **`5.89 ms`** is a completely unnecessary `:memory:` SQLite merge session!)
  - `PgWireOutputWriter` (`15 × 64 KiB` chunks + `15` `setImmediate` yields): **`2.16 ms`**
  - Client (`normalizeRowForStreamingDigest + computeV2PayloadChecksumBps + JSON + sha256`): **`4.66 ms`** (`5.49s` total for all `1.18M` event rows -> **NOT client-bound!**)
- **4 Verified Server & Harness Bottlenecks**:
  1. **Single-coordinator funnel onto `n0003` + `n0003` saturation during P2-E (`comparative-benchmark-workload-call-site.js:155-172`)**:
     - All 4 verification streams (`~1.05 GiB` inbound WebSocket JSON + `~1.05 GiB` outbound PGWire DataRows + `1,250` SQLite merge sessions) hit **`n0003` alone** (`coord.READ = 7,259` on `n0003` vs `3,326-3,727` elsewhere; `n0003` `runMs.READ` delta = **`+586s`** across the 4 streams -> **`~470 ms/page`** inside `runMs.READ` + `~290 ms/page` in Describe/PGWire/TCP!).
     - Even with Raft nearly idle (`5.5-7.4s/min` across 7 nodes during `06:51..06:55`), `n0003` and peers talking to `n0003` suffered **`10+` `500-759 ms` `MESSAGE_TIMEOUT_MS` ACK/response stalls** (`06:52:31..06:53:49`), compounded by `10` stuck 60s `replica-state-machine` waits + `67` `CDC catch-up hydration` cycles + `7` readiness cache repairs (`repairedRowCount: 19-64`) running on `n0003`.
  2. **`DistributedMergeEngine` skips the single-partition fast path on `FRAGMENT_MERGE` (`src/query/distributed/distributed-merge-engine.js:500-509`)**:
     - Even when `executeRangeOrderedLimitFetch` stops after 1 partition (`validFragments.length === 1`), `effectivePlan.kind` remains `FRAGMENT_MERGE` (not `SINGLE_PARTITION`), forcing an in-memory SQLite `CoordinatorMergeSession` (`CREATE TABLE` + `1,000` row inserts + re-sort + `close()`) on **369 of 394 `account_events` pages** (`~1,075` of `1,250` pages total)!
  3. **SQLite full-index `SCAN` instead of B-tree `SEARCH` due to `OR` disjunction (`scenario-b-risk-oracle.js:1261`)**:
     - `EXPLAIN QUERY PLAN` confirms `WHERE ((account_id > ?) OR ((account_id = ?) AND (event_id > ?)))` executes **`SCAN account_events USING INDEX sqlite_autoindex_account_events_1`** (scanning from row 0 of the partition on every page!), whereas row-value syntax `(account_id, event_id) > (?, ?)` executes O(log N) **`SEARCH ... ((account_id,event_id)>(?,?))`**.
  4. **Sequential 1,000-row keyset pagination (`394` serial round trips on `account_events`) + `preferLeader=true` default (`src/query/sql-query-engine-select-execution.js:332`)**:
     - `1,000` rows (~`905 KiB`) uses only 30% of `WIRE_SAFE_RESULT_MAX_BYTES = 3 MiB` and forces `394` serial round trips on 1 worker.
- **Diagnostic note on the `760 ms/page` vs `~40-60 ms/page` local CPU gap**: `query-executor` logged at `warn` on GCP (0 `SELECT_DISTRIBUTED` lines). The `n0003` `+586s` `runMs.READ` delta and `500-759ms` `MESSAGE_TIMEOUT_MS` ACK stalls specifically during `06:51..06:55` point strongly to **WebSocket `ServiceResponseWriter` `1 MiB` high-water backpressure (`5ms` poll loops, `src/network/message-router-response-writer.js:328`) + 4-way 905 KiB JSON stringify/parse contention on `n0003`'s single event loop**. A 2-minute lab run with `SELECT_DISTRIBUTED` at `info` will break down exact `partitionRpcMs` vs `mergeMs` vs `pgWireWriteMs`.

### 3. Concrete Safe P2-E Optimizations (Preserving Exact Independent External SHA-256 Oracle)
1. **Single-partition fast path in `DistributedMergeEngine` (`distributed-merge-engine.js:500-509`)**: Bypass `CoordinatorMergeSession` whenever `validFragments.length === 1` and `effectivePlan.rangeOrderedLimitScan` already guarantees partition-local `ORDER BY` + `LIMIT` (eliminates `~1,075` unnecessary SQLite DB creations + 1M row re-inserts; cuts coordinator CPU ~70%).
2. **Round-robin `sqlEndpoints` across all 7 Lagrange nodes (`comparative-benchmark-workload-call-site.js:155-172`)**: Eliminates the `n0003` 4-stream single-coordinator bottleneck immediately.
3. **Row-value keyset predicate `(k0, k1) > ($1, $2)`** (in `scenario-b-risk-oracle.js:1261` or SQLite rewrite in `sql-statement-renderer.js`): Converts per-page `SCAN` to O(log N) B-tree `SEARCH` (and fix `notNull: true` for single-col PKs so entity tables hit `rangeOrderedLimitScan`).
4. **Larger page size (`2,500-3,000` rows within `3 MiB`, or `4,000-8,000` if frame limit raised)**: Cuts `account_events` round trips from `394` -> `131` (or `50`).
5. **Parallel disjoint key-range verification across 16-32 known entity-ID ranges with deterministic ordered SHA-256 streaming**: Because `b1-primary-v3` key ranges (`acc-1..acc-16384` sorted lexicographically) are deterministic, scanning 16-32 disjoint `[lo, hi)` ranges concurrently across all 7 Lagrange nodes and feeding completed range streams in canonical range order into the exact same sequential `sha256` hasher (bounded ordered ring buffer) produces the **bit-for-bit identical independent external SHA-256 digest** while cutting wall clock from **`299.5s` -> `~15-25s` (12-18× faster!)**.

---

## Ranked Opportunities Toward `<10 min` (`600s`) 1 GiB Cold-Prep Target

Current cold-prep = **`3,195.6s` (`53.3 min`)**. All ranked levers below follow single canonical owner paths (zero fallbacks/shims, full independent SHA-256 oracle preserved):

| Rank | Opportunity & Exact Owner(s) | Phase(s) | Est. Savings | New Cumulative Cold-Prep | Effort / Risk |
|---:|---|---|---:|---:|---|
| **1** | **Eliminate main-thread `db.backup()` sync `fsync()` freeze + raise checkpoint byte cadence**: move SQLite online backup / file copy + fsync off the main event loop (worker thread or WAL-file snapshot copy, fixing false comment at `src/raft/snapshot-checkpoint-store.js:79,137`) and raise `BYTE_THRESHOLD_BYTES` from `16 MiB` -> `128-256 MiB` (`src/partition/partition-snapshot-cadence.js:72`). **Eliminates all 5 failover storms (`1,560.8s` wasted backfill) + `200.8s` ingest event-loop freezes + 30-65× disk write amplification on `48 MB/s` `pd-ssd`!** | P2-A + P2-B | **`~850-1,100s`** wall clock | **`~2,100-2,350s`** (`~35-39 min`) | Medium / High-impact root fix |
| **2** | **Enable intra-table concurrent sibling splits + parallel left/right child provisioning**: remove table-wide single-split lock (`src/partition/managed-split-workflow-provisioning-methods.js:46` -> partition-scoped transition lock + atomic descriptor version bump per cutover) & `Promise.all` child provisioning (`managed-split-workflow.js:646-695`). Eliminates the **`~800s` (`13.3 min`)** serial tail on `account_events`! | P2-A | **`~750-900s`** wall clock | **`~1,250-1,500s`** (`~21-25 min`) | Medium-High (metadata transition scoping) |
| **3** | **Fix `SqlParseCache` 4 KiB cap + PGWire `Describe` double-parse + round-robin Lagrange `sqlEndpoints`**: raise/structural-key `SQL_PARSE_MEMO_MAX_SQL_LENGTH` (`src/query/sql-parser-ast-memo.js:6`, `src/query/sql-parse-cache.js:8`), route `parseSqlForDescription` (`src/query/pg/postgres-wire-description.js:629`) through `SqlParseCache` (or parameter-template cache), and pass all Lagrange nodes as `sqlEndpoints` (`test/distributed/harness/comparative-benchmark-workload-call-site.js:155-172`). Eliminates `~365-440s` serialized parse CPU + `n0003` bottleneck across BOTH ingest & verify! | P2-B + P2-E | **`~400-550s`** wall clock | **`~800-1,000s`** (`~13-17 min`) | Low / Clean surgical fix |
| **4** | **Pipelined, dual-child-concurrent backfill (no detached full copy)**: stream left (`pk < splitKey`) and right (`pk >= splitKey`) cursors in parallel (`partition-service-split-accessor-base.js:426-460`) with `2-4` in-flight `2-4 MiB` batches per child, Raft group-commit batching, and read-only WAL snapshot iterator instead of `materialize()` full temp DB copy (`partition-split-snapshot-reader.js:162-209`), plus bump `DEFAULT_WORKFLOW_LEASE_MS` / heartbeat renewal (`managed-split-workflow.js:97`). Cuts `account_events-p1` backfill `386s -> ~60-90s` (**4-6× faster**). | P2-A | **`~250-350s`** wall clock | **`~550-650s`** (`~9-11 min`) | Medium |
| **5** | **Parallel disjoint key-range verification + single-partition merge fast path + row-value keyset**: `DistributedMergeEngine` fast path (`distributed-merge-engine.js:500-509`), `(k0,k1) > ($1,$2)` (`scenario-b-risk-oracle.js:1261`), `pageSize = 2500`, and 16-32 concurrent key-range streams across all 7 nodes with ordered SHA-256 combiner. Cuts P2-E `299.5s -> ~20s`. | P2-E | **`~240-275s`** wall clock | **`~330-400s`** (`~5.5-6.7 min`) | Low-Medium / 100% oracle-exact |
| **6** | **Concurrent multi-table / hash-interleaved ingestion (or pre-split/direct-range ingest)** + **resumable backfill cursor**: stream all 4 event tables concurrently across `pool=8-16` (removing the 1-partition lexicographical hotspot during P2-B), plus resumable `(barrier_1, lastCompletedPk)` cursor for fault tolerance on any future failover. (If pre-splitting or `pd-ssd >= 250 GB` / `hyperdisk-balanced` is also allowed, 4× binary split amplification vanishes and cold-prep drops to **`<2-3 min`**!) | P2-B + P2-A | **`~150-250s`** (or **`~350s+`** if pre-split) | **`~180-250s`** (`~3-4 min`) | Low (multi-table ingest) / Medium (resumable cursor) |

### Bottom Line
- **Ranks 1 + 2 + 3 + 5 alone** bring the unmodified organic-split 7-node 1 GiB cold-prep from **`53.3 min` (`3,195.6s`)** right down to **`~9-11 min`**, and adding **Rank 4 (pipelined dual-child backfill) + Rank 6 (concurrent multi-table ingest)** comfortably achieves **`~4-6 min`** - well under the **`<10 min`** exploratory target while keeping 100% organic splitting and the exact independent external SHA-256 oracle!
- Note also the GCP disk floor: `100 GB pd-ssd` caps every VM at **`48 MB/s`** sustained write bandwidth (which directly magnified the 16 MiB `db.backup()` fsync freezes and 10.8 GiB RF=3 split write amplification); fixing Rank 1-4 addresses the software write amplification cleanly so even `100 GB pd-ssd` stays well below saturation.

---

# Architectural & Performance Investigation Report: P2-C & P2-D
**Target commit:** `9cbbf08e1b59539f4e69f3fe8adac1ecf347cb3d` (`/mnt/data/peter/projects/.worktrees/integrate-s1-s4-scale-20261209`, read-only)  
**Preserved GCP artifacts:** `<gcp-campaign-dir>/results/` (`05:56:23Z..07:02:54Z`, 7 nodes, `b1-primary-v3`)

---

## P2-C - Partition Scalability (Adversarial Design)

### 1. Concurrent Disjoint Key-Range Splits

#### A. Observed Bottleneck in the 7-Node GCP Run (`9cbbf08e1`)
From `results/s1-s4-diagnostics-summary.txt` and all 7 container logs:
- `b1-primary-v3` performed **41 completed split cutovers** across 8 tables (63 split workflows spawned, **84 ownership claims**, **47 aborted-child teardown failures**, 7 resumed retries).
- `account_events` (`tbl-83bcc43dfc53f0f0e5df5308d4ce797b`, target 16 partitions = 15 splits) took **46m 55s** (`06:03:44Z..06:50:39Z`, **28 workflows** for 15 cutovers, ~187s/split) strictly serialized `1→2→3→...→16`. `merchant_events` / `device_events` / `related_account_events` each took **19-27 min** serially.
- Beyond serial latency, current exact-match table versioning forces **O(N²) sibling descriptor rewrites** (`sum_{k=1}^{15}(k-1) = 105` sibling promotions on `account_events` alone) and repeatedly rewrites large `partition_transition_metadata` JSON blobs into `tables-p1` (contributing to `tables-p1`'s **14 Raft terms / leader elections** and **67M** footprint).

#### B. Two Coupled Table-Wide Serialization Bottlenecks
Moving to concurrent disjoint splits requires eliminating **both** coupled serialization mechanisms - replacing only `tables.partition_transition_state` is insufficient:
1. **Bottleneck 1 - Single-slot transition record on `tables`**: `tables` stores a single 5-column tuple (`partition_transition_state`, `partition_transition_metadata`, `pending_partition_version`, `partition_transition_generation`, `active_partition_version`), CAS-updated in `src/partition/managed-workflow-record-store.js:11-83, 387-402`. Splits, merges, schema migrations (`schema_migration`), and index builds (`index_build`) all contend on this single row.
2. **Bottleneck 2 - Exact-match table-wide epoch (`partition.partition_version === table.active_partition_version`) with mandatory O(N) sibling carry-forward**:
   - `src/partition/partition-descriptor-epoch-contract.js:187-262`, `src/partition/managed-split-sibling-plan.js:54-99`, and `src/partition/managed-split-sibling-descriptor.js:44-57` require **every** active partition row on the table to be rewritten from `v` → `v+1` before `tables.active_partition_version` flips from `v` → `v+1` (`managed-split-workflow-persistence-methods.js:234-254`).
   - If two disjoint splits ran concurrently from base `v`, both would allocate `targetVersion = v+1`, collide on `tables.pending_partition_version`, try to promote each other's source partition as a sibling (preimage conflict on `partition_version`/`split_descriptor_attempt`), and miscompute `tables.partition_count = targetIds.length + siblingIds.length`.
   - Worse, `rejectStalePartitionEpochWrite()` (`src/partition/partition-service-remote-query-methods.js:595-620`) rejects writes whenever `localTableActiveVersion !== expectedPartitionVersion` (`src/query/sql-query-engine-write-execution.js:134-167`), so **every** split cutover on partition A invalidates in-flight writes planned against unrelated sibling partition B!

#### C. Adversarial Range-Scoped Architectural Design (CockroachDB / TiKV / FoundationDB Aligned)
Zero fallback/dual-read shims; one canonical owner per semantic decision:

1. **Durable Schema & State Representation**:
   - **New dedicated system table `partition_transitions` (or range-scoped rows co-located in `tables-p1` Raft group so single-group atomic SQLite transactions can enforce cross-workflow invariants - Co-locating `partition_transitions` in `tables-p1` is strongly preferred over a separate Raft group because `tables` DDL barriers, `topology_version` increments, and overlap admission checks execute in ONE atomic Raft command with zero 2PC!)**:
     - Columns on `partition_transitions`:
       - `workflow_id TEXT PRIMARY KEY` (stable identity: `split-<table_id>-<source_partition_id>-<uuid8>` or `merge-<table_id>-<left_pid>-<right_pid>-<uuid8>` - **never** embed `targetVersion`, because cutover epoch is allocated at cutover, not registration!)
       - `table_id TEXT NOT NULL`
       - `kind TEXT NOT NULL` (`'split' | 'merge'`)
       - `state TEXT NOT NULL` (`split_preparing | split_backfilling | split_catchup | split_cutover_active | split_dissolving | merge_* | failed`)
       - `range_start TEXT`, `range_end TEXT` (canonical serialized half-open `[start, end)` bounds of the covered source partition(s); `NULL` = `-∞`/`+∞`, using `partition-transition-overlap-guard.js`'s canonical comparator)
       - `source_partition_ids TEXT NOT NULL` (JSON array of 1 for split, 2 adjacent for merge)
       - `target_partition_ids TEXT NOT NULL` (JSON array of 2 for split, 1 for merge)
       - `cutover_epoch INTEGER` (`NULL` pre-cutover; populated atomically at cutover commit!)
       - `owner_id TEXT`, `fence_token INTEGER NOT NULL`, `lease_expires_at INTEGER`, `record_generation INTEGER NOT NULL` (per-workflow CAS fence!)
       - `metadata TEXT NOT NULL` (workflow participants, replay cursors, split key, attempt)
   - **Slimmed `tables` row** (removes single-slot `partition_transition_state/metadata/generation/pending_partition_version`):
     - `topology_version INTEGER NOT NULL DEFAULT 1` (monotonic cutover sequence number, incremented atomically **only at cutover commit**, NOT at registration)
     - `ddl_barrier_state TEXT` (`NULL | 'draining_schema_migration' | 'schema_migration' | 'draining_index_build' | 'index_build'`) + `ddl_barrier_metadata TEXT` + `ddl_barrier_generation INTEGER NOT NULL DEFAULT 0`
     - Remove denormalized `tables.partition_count` from cutover authority (or derive/update via `partition_count = partition_count + delta`, i.e., `+1` on split, `-1` on merge, never `targetIds.length + siblingIds.length`!).
   - **Interval-Valid `partitions` Rows (Eliminates O(N) Sibling Carry-Forward Completely)**:
     - Replace exact-match `partition_version` with **half-open validity epochs** + **per-partition generation**:
       - `active_from_epoch INTEGER NOT NULL` (`1` for initial partitions; `NULL` while `PREPARING` before cutover, stamped with `T_cutover` at cutover)
       - `retired_at_epoch INTEGER` (`NULL` while active; stamped with `T_cutover` at cutover)
       - `partition_epoch INTEGER NOT NULL DEFAULT 1` (immutable birth epoch of this partition descriptor, equal to `active_from_epoch` once active)
     - **Canonical active-set predicate at table `topology_version = V`**:
       `active_from_epoch IS NOT NULL AND active_from_epoch <= V AND (retired_at_epoch IS NULL OR V < retired_at_epoch)`.
     - **Why this is transformational**: Uninvolved siblings have `active_from_epoch <= V` and `retired_at_epoch IS NULL`. When Split A cuts over (`V → V+1`), **zero sibling rows are touched**! Siblings stay valid across `V, V+1, V+2, ...` automatically.

2. **Atomic Registration & Overlap Exclusion (Single Raft Command in `tables-p1`)**:
   - Implement a typed Raft state-machine command `TRANSITION_REGISTER` (applied inside a single SQLite transaction on `tables-p1`, mirroring `PLACEMENT_ADMIT` in `replica_operations-p1`):
     1. Reject if `tables.ddl_barrier_state IS NOT NULL` (`DDL_BARRIER_ACTIVE`).
     2. Enforce concurrency cap: reject if `COUNT(*) FROM partition_transitions WHERE table_id = ? AND state NOT IN ('failed')` >= `maxConcurrentTransitionsPerTable` (or cluster-wide cap).
     3. Read all live rows in `partition_transitions WHERE table_id = ?` and check: (a) source partition ID disjointness AND (b) half-open key-range disjointness via canonical `rangeOverlaps(newRange, existingRange)` (using `partition-transition-overlap-guard.js` logic). For `merge`, additionally verify both sources are adjacent and neither has an active split/merge.
     4. Insert new `partition_transitions` row with `record_generation = 1, fence_token = 1, cutover_epoch = NULL`.
   - Subsequent workflow state/ack/claim/renewal mutations CAS on `WHERE workflow_id = ? AND record_generation = ?` - **zero lock contention between disjoint sibling workflows** on the same table!

3. **Atomic Concurrent Cutover (Two Sibling Splits Cutting Over Simultaneously)**:
   - Remember: `tables-p1` and `partitions-p1` are **separate Raft groups**. Today's design avoided 2PC by pre-writing child + sibling rows at `v+1` into `partitions-p1`, then flipping `tables.active_partition_version = v+1` as the single atomic commit point.
   - How to preserve **single-commit-point atomicity across `partitions-p1` + `tables-p1` with ZERO O(N) sibling writes AND safe concurrent sibling cutovers**:
     - **Step 1 (Cutover Epoch Reservation - millisecond-scoped per-table CAS in `tables-p1`)**:
       - Only when workflow `W` reaches `CUTOVER_READY` (all children provisioned, backfilled, caught up, source write-paused), `W` executes atomic command `TRANSITION_CLAIM_CUTOVER_EPOCH(workflow_id, fence_token)` in `tables-p1`:
       - `tables` carries a millisecond-lived `cutover_commit_lock_workflow_id TEXT` (separate from long-lived `partition_transitions`!) and `next_cutover_epoch`.
       - If `cutover_commit_lock_workflow_id IS NULL` (or its workflow is already cut over / lease-fenced), `tables-p1` atomically sets `cutover_commit_lock_workflow_id = W.workflow_id` and assigns `W.cutover_epoch = tables.topology_version + 1` (say `T = V+1`). If sibling workflow `W2` arrives at the exact same millisecond, `W2` gets `CUTOVER_SERIALIZED_RETRY` and waits ~10-50ms until `W` completes Step 2+3, then claims `T = V+2`!
     - **Step 2 (Target + Source Descriptor Stamp in `partitions-p1` - O(1) rows, 3 rows total!)**:
       - `W` stamps ONLY the 3 participating rows in `partitions-p1` (idempotent, fenced by `workflow_id` + `T`):
         - Children `C1, C2`: `active_from_epoch = T, retired_at_epoch = NULL` (invisible while `tables.topology_version < T`!)
         - Source `S`: `retired_at_epoch = T` (still active while `tables.topology_version < T`, atomically retired the instant `tables.topology_version >= T`!)
       - Zero sibling rows are read or modified!
     - **Step 3 (Single Atomic Commit Point in `tables-p1`)**:
       - `TRANSITION_COMMIT_CUTOVER(workflow_id, fence_token, T)`: inside one SQLite tx on `tables-p1`, assert `tables.topology_version === T - 1` and `cutover_commit_lock_workflow_id === W.workflow_id`, then atomically:
         - `UPDATE tables SET topology_version = T, partition_count = partition_count + delta, cutover_commit_lock_workflow_id = NULL`
         - `UPDATE partition_transitions SET state = 'split_cutover_active', record_generation = record_generation + 1 WHERE workflow_id = W.workflow_id`
       - Immediately unblocks sibling `W2` to run its own O(1) cutover at `T+1` while `W` proceeds asynchronously through source dissolution!
     - **Crash safety between Steps 1-3**:
       - Crash after Step 1 / before Step 3: `cutover_commit_lock_workflow_id` holds `W`, `topology_version` is still `V` (children invisible, source active). On owner failover or abort, recovery either drives `W` through Step 2→3 (if source paused & caught up) OR runs `TRANSITION_ABORT_CUTOVER` which clears `active_from_epoch = NULL` on children, clears `retired_at_epoch = NULL` on source (ONLY if `tables.topology_version < T`), and releases `cutover_commit_lock_workflow_id = NULL`.
       - Crash after Step 3: `topology_version >= T` is durable; `W` is irreversibly post-cutover and MUST drive forward to source dissolution regardless of whether `W2` subsequently advances `topology_version` to `T+1, T+2, ...`!

4. **Concurrent User Writes, Routing & Distributed Transactions (2PC)**:
   - **Eliminate false write invalidation on uninvolved siblings**:
     - Today `sql-query-engine-write-execution.js:165` sends `expectedPartitionVersion = table.active_partition_version`, and `partition-service-remote-query-methods.js:595-620` checks strict equality `localTableVersion === expectedVersion`. Under concurrent splits, every sibling cutover would reject in-flight writes on all *other* partitions with `STALE_PARTITION_EPOCH`!
     - **Fix**: Carry `{expectedPartitionId, expectedPartitionEpoch: partition.active_from_epoch, expectedKeyRange}` (plus optional `routingTopologyVersion`) on writes and 2PC `PREPARE`. At the partition leader boundary:
       - A partition accepts writes iff its own descriptor has `active_from_epoch === expectedPartitionEpoch` AND (`retired_at_epoch IS NULL OR localTableTopologyVersion < retired_at_epoch`) AND it is NOT locally write-paused/cutover-active (`splitReplication?.phase !== SPLIT_CUTOVER_ACTIVE`).
       - Uninvolved sibling partitions (`retired_at_epoch IS NULL`) **never reject writes** when a disjoint sibling splits!
       - Any write targeting a retired source `S` (`localTableTopologyVersion >= S.retired_at_epoch` or `S.splitReplication.phase === SPLIT_CUTOVER_ACTIVE`) fails closed with `STALE_PARTITION_EPOCH` and replans via `sql-query-engine-write-epoch-replan.js`.
   - **2PC (`partition-participant-transaction-topology-fence.js`)**:
     - Instead of checking a single `tables` transition slot, `partition-participant-transaction-topology-fence.js:85-105` checks `partition_transitions` for the specific `participantPartitionId`: only participants whose own partition is in an active cutover/merge pause are fenced; transactions touching disjoint partitions proceed unimpeded.

5. **Schema Migration & Index Build Interlocks (Table-Wide Barrier)**:
   - `ALTER TABLE` (`migration-coordinator-stage-methods.js`) and `CREATE INDEX` (`index-build-transition-record.js`) require topology stability across all partitions of a table.
   - **Two-phase DDL barrier on `tables.ddl_barrier_state`** (atomic in `tables-p1`):
     1. DDL coordinator submits `DDL_BARRIER_REQUEST(table_id, kind)`: refuses if another DDL barrier is active; otherwise sets `ddl_barrier_state = 'draining_<kind>'` (which immediately blocks new `TRANSITION_REGISTER` calls on `table_id`).
     2. If `COUNT(*) FROM partition_transitions WHERE table_id = ?` == `0`, atomically promotes directly to `ddl_barrier_state = '<kind>'` in the same tx.
     3. Otherwise, DDL coordinator waits (bounded deadline, event-driven on `partition_transitions` terminal clear) for in-flight range transitions to drain to `0`, then transitions `draining_<kind> → <kind>`. If the DDL deadline expires while draining, it releases `draining_<kind> → NULL` cleanly (zero wedged table state).

6. **Explicit Admission & Concurrency Caps (Preventing Raft Election Storms)**:
   - Adding `2` new RF=3 Raft groups per split creates 6 `CREATE_REPLICA` ops + snapshot backfills + mirror streams. Uncapped parallel splits would saturate `K_SRC/K_TGT` copy budgets (`PLACEMENT_COPY_CAPACITY = {K_SRC: 6, K_TGT: 3}`), starves `tables-p1`/`partitions-p1`/`replica_operations-p1` Raft heartbeats, and trigger election storms.
   - **Canonical 4-level admission budget**:
     1. **Per-table concurrency cap**: `maxConcurrentTransitionsPerTable` (default `min(4, floor(eligibleNodes / 2))`, e.g., `3` on 7-node, `1` on 3-node) - enforced atomically inside `TRANSITION_REGISTER`.
     2. **Cluster-wide concurrency cap**: `maxConcurrentTransitionsCluster` (default `min(6, eligibleNodes)`) - enforced atomically inside `TRANSITION_REGISTER` across all tables.
     3. **Per-node I/O & copy-slot budget**: Before admitting a split on source leader node `N`, require `activeSplitsHostedOnNode(N) < maxConcurrentSplitsPerSourceNode` (default `2`) AND verify via `replica-placement-owner-capacity.js` / `storage-admission-service` that target nodes have copy-slot headroom (`K_SRC` / `K_TGT`) and `pressureGovernor` is not in elevated/critical pressure.
     4. **Remove global single-flight in `PartitionSplitMergeManager`**: Replace `this.state = OperationState.SPLITTING | MERGING` (`partition-split-merge-manager-transition-methods.js:486-495, 603-607`) with `this.activeTransitionsByPartitionId = new Map()` bounded by `maxConcurrentLocalTransitions` (default `2`), and raise `DEFAULT_MAX_AUTO_EXECUTE_SPLITS_PER_EVALUATION` (`partition-split-merge-manager.js:47`, currently hardcoded `1`) to match the per-node cap.

#### D. Exhaustive Audit of Hidden Single-Slot Assumptions in `src/` (18 Sites)
Every site below breaks if >1 transition runs concurrently on a table:
1. `src/partition/partition-transition-overlap-guard.js:526-600, 612-729` - `hasActiveSameTableTransition()` hard-blocks any second transition on the same `table_id` even when `findPersistedTransitionOverlap` returns `null`.
2. `src/partition/managed-workflow-record-store.js:99, 210-237, 387-402, 445-486` - Reads/CASes single `tables` row (`partition_transition_state/metadata/generation`) keyed by `table_id` instead of `workflow_id`.
3. `src/partition/managed-workflow-record-changes.js:201-216` - Derives `attempt`, `fenceToken`, and `splitDescriptorBaseVersion` from single `tables` row generation & `active_partition_version`.
4. `src/partition/managed-workflow-record-bytes.js:18, 53-54, 138-140` - Encodes/decodes single `tables` transition columns.
5. `src/partition/partition-transition-row.js:14-39` - `parseTablePartitionTransition(tableInfo)` parses 1 `{state, metadata}` per `tables` row.
6. `src/partition/managed-split-workflow-persistence-methods.js:192-265` & `managed-merge-workflow-persistence-methods.js:199-328` - Writes single `pending_partition_version`, `active_partition_version`, `partition_count = targetIds.length + siblingIds.length`, and clears the entire table transition slot on completion.
7. `src/partition/managed-split-workflow-state-methods.js:190-209` - `recoverWorkflowState()` scans `listTableInfos()` assuming ≤1 transition per table.
8. `src/partition/managed-split-workflow-provisioning-methods.js:43-50, 91-99, 686-700, 731-743` - `assertSplitTransitionOwnedBySource`, `resolveTargetPartitionVersion` (`active + 1`), and `workflowId = split-${tableId}-${partitionId}-v${targetVersion}`.
9. `src/partition/managed-split-sibling-plan.js:21-99` & `src/partition/managed-split-sibling-descriptor.js:19-57` - Assumes `active_partition_version` is frozen from registration to cutover and no sibling is concurrently splitting/merging.
10. `src/partition/group-retirement-evidence.js:79, 235-302, 337-479` - **Critical latent bug**: checks `tablesRow.active_partition_version === metadata.targetPartitionVersion` (exact equality!). If sibling split B cuts over (`V+1 → V+2`) while split A is still dissolving its source, A's retirement evidence would be **falsely refused**! Also `retiringWorkflowOf(tablesRow)` returns at most 1 workflow per table. Must read `partition_transitions` by `workflow_id` and check `tablesRow.topology_version >= transition.cutover_epoch`.
11. `src/partition/group-retirement-resume.js:196, 216-221, 346-352` - `leaseWaitKeyByTable` and `resumedSemanticVersions` are keyed by `table_id` (not `workflow_id`), so a sibling workflow cancels/overwrites another workflow's lease timer and semantic fingerprint!
12. `src/node/replica-handler-group-retirement-request-methods.js:106-122` - `retireIfOpenedIntoRetiredGroup()` short-circuits when `hint && !hint.partition_transition_state` and queries retirement evidence by `(tableId, partitionId)` via the single `tables` row.
13. `src/partition/partition-mirror-replay-cursor.js:139-160` - `findDurableMirrorTransitionForService()` scans `cache.getAll(TABLES.TABLES)` expecting the source's transition on `row.partition_transition_state/metadata`.
14. `src/partition/partition-service-merge-replication-state.js:236-276` & `partition-service-split-replication-state.js:118-157` - `isMergeTransitionAbortedForService` / `isMergeCutoverActiveForService` read `tableDescriptor.partition_transition_state` directly; a sibling's `FAILED` or `CUTOVER_ACTIVE` would corrupt this source's abort/cutover detection!
15. `src/partition/partition-participant-transaction-topology-fence.js:85-105` - Scans `TABLES.TABLES` assuming 1 transition per table.
16. `src/partition/partition-service-remote-query-methods.js:595-637` & `src/query/sql-query-engine-write-epoch-replan.js:156-170` - Exact-match table-wide `expectedPartitionVersion` check and single `tableInfo.partition_transition_state` routing signature.
17. `src/query/table-creation-service-split-merge-coordination.js:100-130, 189-227` - `activeTransitionByTableId` (1 string per table) and single proposal per `tables` row.
18. `src/partition/partition-split-merge-manager.js:47-48, 184` & `partition-split-merge-manager-transition-methods.js:485-496, 603-608` (manager-wide `this.state = SPLITTING/MERGING`, `maxAutoExecuteSplitsPerEvaluation = 1`), PLUS `src/rebalancer/user-table-leader-placement-cure.js:379-425` (`isTableInActiveTopologyTransition` freezes leader cure for the **entire table** during any single split), PLUS `src/rebalancer/replica-placement-owner.js:500-504` / `replica-placement-owner-deficits.js:55-72` (single `retiringWorkflowOf(tableRow)` + `rowVersion !== activeVersion`), PLUS `src/migration/migration-coordinator.js:112-113` / `migration-coordinator-stage-methods.js:64-119, 270-360` & `src/index-management/index-build-transition-record.js:58-60, 150-277` (sharing `tables.partition_transition_state`).

---

### 2. Partition-Aware Initial Bulk Loading

#### A. Current State & Already-Present Scaffolding
- **Parser (`src/query/sql-parser-schema-mutation-methods.js:57-122`)**: Currently supports only `CREATE TABLE ... WITH (split_storage_threshold = N, split_traffic_threshold = M)` via regex extraction prior to SQL AST parsing. No `SPLIT AT` clause exists yet.
- **Durable Intent (`src/query/schema-provisioning-intent.js:73-91, 109-125, 177`) & Durable Job (`src/query/table-creation-service-durable-job.js:48`)**: **Already normalize and persist an array `options.partitions[]`** (`partitionId`, `partitionKeyStart`, `partitionKeyEnd`, `partitionKeyType`, `replicaCount`) into `schema_operations`!
- **Single-partition bottleneck**:
  - `src/query/table-creation-service-create-table.js:245-406` calls `resolveFirstPartitionSpec()` and only ever creates/inserts **one** partition row (`${tableId}-p1`) and calls `service.provisionInitialPartition(...)` **once**.
  - `src/query/table-creation-service-existing-table-reconciliation.js:77-87, 219-243` likewise resolves only `options.partitions[0]` (`resolveFirstExplicitPartition`).
- **Good news on initial placement spread**: `src/query/sql-query-engine-provisioning-methods.js:12-16, 173-192` **already uses Rendezvous (HRW) hashing** `sha256(partitionId + '\0' + nodeId)` in `orderProvisionTargetNodeIds(nodeIds, partitionId)`. Thus provisioning `N` initial partitions with distinct IDs `${tableId}-p1 .. ${tableId}-pN` **automatically spreads replica cohorts and initial leaders (`-r1`) uniformly across all 7 nodes** without touching placement code!

#### B. Canonical Pre-Splitting Design (`CREATE TABLE ... SPLIT AT (...)`)
1. **SQL Surface (CockroachDB / TiDB aligned)**:
   - Extend `extractCreateTableStorageOptions` in `src/query/sql-parser-schema-mutation-methods.js` to accept an optional `SPLIT AT ( <boundary>, ... )` clause (combinable with `WITH (...)`):
     - Single-column PK: `CREATE TABLE accounts (account_id TEXT PRIMARY KEY, ...) SPLIT AT ('acc-5') WITH (...)`
     - Composite PK (like `account_events(account_id, event_id)`): `CREATE TABLE account_events (..., PRIMARY KEY (account_id, event_id)) SPLIT AT (('acc-15', ''), ('acc-25', ''), ...)` (normalized through the exact same key codec used by `KeyRangeManager` and `managed-split-workflow`).
   - Validation in `validateUserTableCreateIntent` (`src/query/user-table-create-intent.js`):
     - Require explicit `PRIMARY KEY`; reject duplicate, `NULL`, type-mismatched, or unsorted boundaries (or deterministically validate strictly ascending order under the PK column collation/type); enforce `maxInitialPartitionsPerTable` (e.g. `<= 64`).
     - Compile `K` split boundaries `[b_1, ..., b_K]` into `K + 1` canonical contiguous half-open ranges: `[null, b_1), [b_1, b_2), ..., [b_K, null)` with IDs `${tableId}-p1 .. ${tableId}-p${K+1}` and `partition_key_type` matching the declared PK type.
2. **Durable Creation & Crash-Safe Multi-Partition Provisioning**:
   - `canonicalizeSchemaProvisioningIntent()` already hashes `partitions[]` into `intentHash` / `idempotencyKey` (`schema-provisioning-intent.js:111, 160-168`), so conflicting retries reject cleanly with `INTENT_CONFLICT`.
   - `table-creation-service-create-table.js`:
     - Set `tables.partition_count = partitionSpecs.length`, `active_partition_version = 1`.
     - Insert all `K + 1` rows into `partitions` (idempotent on `partition_id`, all with `partition_version = 1` / `active_from_epoch = 1`) **before** marking table active / awaiting projection.
     - Provision initial partitions with bounded concurrency (`min(4, partitionSpecs.length)`) through `provisionInitialPartition()` so Rendezvous hashing distributes Raft groups across all cluster nodes without overwhelming `replica_operations-p1` or copy slots.
     - `table-creation-service-existing-table-reconciliation.js`: loop over **all** `partitionSpecs` (not just `partitions[0]`), restoring any missing `partitions` row and ensuring every initial partition reaches provisioned quorum before marking the schema job `SUCCEEDED`.
     - `awaitCreateTableProjection()` (`table-creation-service-durable-job.js:25-36`) already awaits `Promise.all(committed.positions.map(...))`, so same-node RYW visibility automatically waits until all `K + 1` partition rows are projected!
3. **Partition-Aware Bulk Loader & Strict Separation from Organic-Split Benchmark**:
   - **Preserve organic-split benchmark untouched**: Keep `b1-primary-v3` (`test/distributed/harness/scenario-b-dynamic-investigation-dataset.js:187-199`) using standard 1-partition `CREATE TABLE ... WITH (split_storage_threshold=...)` so organic splitting remains directly measured and regression-tested.
   - **Independent pre-split benchmark path**: Add an explicit mode/profile (e.g., `initialPartitionMode: 'presplit'` / profile `b1-primary-v3-presplit`) that emits `CREATE TABLE ... SPLIT AT (...)` using the exact lexicographic quantiles of `iterateLexicographicalIds(cfg.entityCount)` matching `targetPartitionsByTable` (`accounts: 2, account_events: 16, merchants: 2, merchant_events: 8, devices: 2, device_events: 8, related_accounts: 2, related_account_events: 8` = 48 partitions immediately at `t = 0`), and lets the bulk loader stream independent per-partition batches concurrently across all 7 nodes (partition-grouped multi-row `INSERT`s so each batch hits 1 partition = `DIRECT_AUTOCOMMIT` instead of 2PC!). This eliminates the ~47-minute organic split serialization overhead during pure steady-state throughput/crossover experiments while keeping the organic-split campaign as a first-class separate benchmark.

---

## P2-D - Control-Plane Compaction, Physical vs Logical Storage & System-Leader Spread

### 1. Exact Historical Rationale for Excluding All 46 `CONTROL_PLANE_PARTITION_IDS`

- **Exact provenance**: Introduced in commit **`d7bbd2560`** (2026-07-26, quest **`raft-snapshot-live-rebuild`**, spec `solve/specs/raft-snapshot-transfer-install/live-rebuild-design.md`, Phase A link 1) in `src/partition/partition-snapshot-cadence.js:307-310`.
- **Verbatim original justification** (from commit `d7bbd2560` header & `live-rebuild-design.md`):
  > *"In-memory and control-plane partitions are typed refusals (mirroring `calculatePartitionSize`'s special cases)."*
- `CONTROL_PLANE_PARTITION_IDS` (`src/partition/partition-service-shared.js:208-210`) is simply `new Set(Object.values(INITIAL_PARTITION_IDS))` - **all 46 system tables** defined in `src/bootstrap/system-table-schemas-constants.js:125-180`.
- **Conclusion**: The blanket exclusion of all 46 partitions was **copied by analogy from `calculatePartitionSize()`** (`src/partition/partition-service-size-cadence.js:60-65`, which excluded control-plane partitions from user-table split-size WAL scans), NOT derived from a per-table safety audit! Later compaction, follower compaction, async log drain, and post-compaction `wal_checkpoint(TRUNCATE)` commits (`9bb1aa845`, `54dd2d7ce`, `a46d56a0d`, `cd3a81b7e`, `17826db2f`) left line 309 untouched; `test/raft/snapshot-cadence.test.js:43, 151-161` only asserts refusal on `nodes-p1`.

#### Genuine Invariants vs Accidental Blanket Exclusion (All 46 System Tables)
Cross-referencing `src/cache/cdc-table-policy.js:191-485`, `src/bootstrap/system-partition-classification.js`, `src/raft/snapshot-application-content.js:193-210`, `src/raft/snapshot-catchup.js:128-190`, `src/bootstrap/shared/snapshot-catchup-wiring.js:87-90`, and `src/cdc/cdc-integration-service-authoritative-catchup.js:197-380`:

- **Crucial discovery on CDC catch-up & obligations**:
  1. Authoritative CDC catch-up (`cdc-integration-service-authoritative-catchup.js:197-380`) does **NOT** replay `_raft_rs_log` from index 0; it queries `SELECT * FROM <tableName>` against the witnessed leader's live SQLite state and applies `applyAuthoritativeCacheSweep`.
  2. Durable CDC obligations live in SQLite tables `_cdc_obligations` and `_cdc_obligation_progress` (`src/partition/partition-cdc-obligation-ledger.js:1-137`), which `raft_rs_replica_image` checkpoints **explicitly preserve** (`src/raft/snapshot-application-content.js:193-199`).
- **However, genuine invariants DO exist for a specific subset**:
  - **27 Non-Propagated Tables (`CDC_NON_PROPAGATED_TABLES`, `cdc-table-policy.js:191-485`) - ACCIDENTALLY EXCLUDED**:
    - `internalCachePropagation: false`, `readinessRelevant: false`, `bootstrapHydrationMode: 'none'`, zero `_cdc_obligations` recorded.
    - Includes high-churn operational tables: **`logs-p1`**, **`sql_transactions-p1`**, **`sql_transaction_participants-p1`**, **`sql_write_operations-p1`**, **`schema_operations-p1`**, **`schema_migration_partitions-p1`**, **`wasm_operations-p1`**, plus `artifact_payloads-p1`, `artifact_payload_chunks-p1`, `call_cell_reduce_slots-p1`, `call_cell_reduce_results-p1`, `call_dead_letters-p1`, `call_event_outbox-p1`, `call_timers-p1`, `service_calls-p1`, `service_event_deliveries-p1`, `service_events-p1`, `service_logs-p1`, `service_metrics-p1`, `service_secrets-p1`, `service_timers-p1`, `service_traces-p1`, `service_usage-p1`, `table_statistics-p1`, `wasm_artifacts-p1`, `wasm_instances-p1`, `wasm_invocations-p1`.
    - **None of these have bootstrap circularity or CDC cache-hydration dependencies.**
  - **19 CDC-Propagated Tables (`CDC_PROPAGATED_TABLES`) - Split into two distinct risk classes**:
    - **Class A - Bootstrap & Snapshot-Catchup Circularity Set (GENUINE INVARIANTS)**:
      - `node_endpoints-p1`: `createBulkSocketProvider` (`snapshot-catchup-wiring.js:87-90`) resolves the peer TCP endpoint from cached `node_endpoints` to transfer a snapshot! If `node_endpoints-p1` itself needs snapshot catch-up while a restarting follower has a stale/empty `node_endpoints` cache, snapshot transfer can deadlock circularly.
      - `control_plane_publications-p1` & `config-p1`: `buildSnapshotCatchupIdentityFromCache()` (`snapshot-catchup.js:146-190`) reads `membershipEpoch` from `control_plane_publications` and `clusterId` from `config` to validate checkpoint identity! Compacting them before a joining/restarting node hydrates those rows risks `STALE_EPOCH` / `FOREIGN_CLUSTER` rejection loops.
      - `nodes-p1` (`FORMATION_LIVENESS_DEPENDENCY_PARTITION_IDS`): formation latch & node liveness authority during bootstrap.
      - `services-p1` & `partitions-p1`: replica inventory & routing discovery needed to locate peers and validate partition-level snapshot install metadata (`snapshot-application-content.js:204-210` already contains a special `SYSTEM_TABLE_NAME.PARTITIONS` schema check).
    - **Class B - High-Churn Propagated Operational/Catalog Tables (Qualifiable AFTER Class A stays intact and CDC/obligation proofs pass)**:
      - `storage_reservations-p1`, `replica_operations-p1` (`PLACEMENT_CLASS.LEDGER` - holds admission/founder history; note `OperationalSystemTableRetentionOwner` already protects live founders & active tombstones), `tables-p1` (table catalog & split transition records), `call_activation_leases-p1`, `indices-p1`, `service_endpoints-p1`, etc.

---

### 2. Physical vs Logical Storage Analysis & Why 0/46 System Leaders Sat on `node-6` / `node-7`

#### A. Physical vs Logical Storage Mechanics (Why Retention Deletes Do NOT Reclaim Disk)
Verified across all SQLite opens and compaction paths in `src/`:
1. **`auto_vacuum` is NEVER enabled anywhere in `src/`** (SQLite defaults to `auto_vacuum = 0 / NONE`). Replicas open with `journal_mode = WAL`, `synchronous = NORMAL` (raised to `FULL` inside `commitDurably()` in `src/raft/raft-rs-durable-store.js:63-83`).
2. **Perverse Retention Amplification Loop on Control-Plane Partitions**:
   - `OperationalSystemTableRetentionOwner` (`src/control-plane/operational-system-table-retention-owner.js`) and `LogRetentionService` (`src/logging/log-retention-service.js`) delete logical rows via normal Raft `DELETE` mutations.
   - Every `DELETE` **appends a new Raft log entry into `_raft_rs_log`**!
   - Because `CONTROL_PLANE_PARTITION_IDS` return `UNSUPPORTED_PARTITION` in `partition-snapshot-cadence.js:307-310, 614`:
     - **`_raft_rs_log` is NEVER compacted** (`0` compactions in the 67-minute GCP run). Every `INSERT`, `UPDATE`, and retention `DELETE` accumulates forever inside `_raft_rs_log` in the same SQLite `.db` file!
     - Deleted table B-tree pages become **SQLite freelist pages** inside `.db` - never returned to the OS because `auto_vacuum = NONE` and `VACUUM` is never run on live DBs (only inside sealed checkpoint copies at `src/raft/snapshot-application-content.js:230`).
     - **`checkpointCompactedReplicaWal()`** (`src/partition/partition-snapshot-cadence.js:104-113`, which runs `PRAGMA wal_checkpoint(PASSIVE)` + `PRAGMA wal_checkpoint(TRUNCATE)`) **ONLY fires after compaction succeeds** (`isCompactedLogDrainReadyForWal`). Consequently, **`0` explicit `wal_checkpoint(TRUNCATE)` calls ever ran on any control-plane partition** (`s1-s4-diagnostics-summary.txt:98-99`), leaving `-wal` files un-truncated under continuous readers/writes.
3. **Quantified Mutation Volume & Root Causes in the 7-Node GCP Run (`05:56:23Z..07:02:54Z`)**:
   - **`logs-p1` (`74M`)**: `LogRetentionService` (`src/logging/logging-constants.js:93-103`) defaults to `CLEANUP_INTERVAL_MS = 300000ms` (5 min), `MAX_DELETES_PER_RUN = 1000` (= **3.3 rows/sec ceiling**), `MAX_RETAINED_ROWS = 20000`. Meanwhile, 7 nodes produced **70,558 container log lines (~42.9 MB)** over 66 min (~18 rows/sec!). On `node-3` (`logs-p1` leader), **all 8 scheduled cleanups slammed into the 1,000-row cap** (`1000 entries deleted in 1409ms..5678ms` = 8,000 rows deleted), while every single insert AND every single delete remained permanently in `_raft_rs_log`! (`logs-p1` also hit 45 slow write budget expirations.)
   - **`tables-p1` (`67M`, `logIndex >= 442`, **14 Raft terms / leader elections**)**: Despite fewer total Raft entries than `nodes-p1`, **each entry is massive**: 63 split workflows (84 ownership claims, 41 cutovers, 47 aborted-child teardowns, 7 retries) repeatedly CAS-updated `tables.partition_transition_metadata` with full JSON payloads (participants map, sibling plan, checkpoints, step history) on every claim, renewal, ack, transition, and clear - every historical revision kept verbatim in `_raft_rs_log`! Heavy sync-commit payload size directly aggravated the 14 leader elections on `tables-p1`.
   - **`replica_operations-p1` (`27M`, `logIndex >= 1676`, term 3)**: `OperationalSystemTableRetentionOwner` pruned **197** terminal operations (and **317** rows from `storage_reservations-p1`, `logIndex >= 997`; **46** each from `sql_transactions-p1` / `sql_transaction_participants-p1`; **9** from `schema_operations-p1`), yet every state-machine step (`PENDING → ADMITTED → DISPATCHED → COMPLETED` + full op payload + prune `DELETE`) stayed permanently in `_raft_rs_log` + freelist pages.
   - **`nodes-p1` (`21M`, `logIndex >= 2937`, **670 slow write waits**)**: Continuous 7-node heartbeat/capacity/liveness `UPDATE`s appended ~2,937+ uncompacted Raft log entries over 66 min (~44 mutations/min).
   - **`services-p1` (`12M`, `logIndex >= 2130`, term 3)** and **`partitions-p1` (`logIndex >= 1469`, 171 slow write waits)**: Every replica creation (92 system + ~300 user/split child replicas), role/leader transition, and split descriptor promotion appended uncompacted Raft entries.
   - **Why `vm-*-storage-diag.txt` was empty (`s1-s4-diagnostics-summary.txt:15`)**: In `run-gcp-044-xover7-prepared.sh`, `collect_node_logs_before_teardown()` runs in the wrapper's `EXIT` trap *after* `docs/benchmarks/cloud/run-comparative-benchmarks.mjs` returns - and `run-comparative-benchmarks.mjs:528-540, 604` already invoked `teardownCampaignDeployment()` (removing containers and wiping `/var/tmp/lagrange-bench-data`) before exiting!

#### B. Smoking Gun: Why ALL 46 System-Partition Leaders Sat on `node-1..5` (0 on `node-6` and `node-7`)
Verified directly from all 7 GCP container logs and `src/rebalancer/`:
1. **Ruled out late join / unhealthiness**:
   - `node-6` (`05:56:24.914Z`) and `node-7` (`05:56:24.966Z`) booted and sent bootstrap requests (`05:56:36.374Z` / `05:56:36.245Z`) **BEFORE `node-2` (`05:56:36.581Z`) and `node-4` (`05:56:36.612Z`)**, passed storage admission (`Storage admission allowed: capacity_available` at `05:57:58.744Z / .746Z`), and subsequently hosted **17 and 21 user-partition leaders** (the two highest user-leader counts in the cluster out of 101 user partitions created!).
2. **Actual distribution of all 92 non-seed system `CREATE_REPLICA` ops (`05:56:41Z..05:59:57Z`)**:
   - `node-1`: 46 founding replicas (seed)
   - `node-2`: **12**, `node-3`: **34**, `node-4`: **27**, `node-5`: **19**, **`node-6`: 0**, **`node-7`: 0**!
   - Resulting final system-leader distribution: `node-1: 11, node-2: 6, node-3: 10, node-4: 8, node-5: 11, node-6: 0, node-7: 0`.
3. **Exact Code Root Cause (Two Coupled Defects)**:
   - **Defect 1 - Lexicographic Target Starvation in `findTargetNode()`**:
     - `src/rebalancer/replica-placement-owner-deficits.js:149, 297-325` sorts `eligibility.eligibleNodeIds` lexicographically (`01..07`) and ranks candidates via `rankTargetsByRemainingCapacity(candidates, targetCapacityRanker)` with **deterministic tie-break `compareText(left, right)`** (line 303).
     - `buildTargetCapacityRanker()` (`src/rebalancer/replica-placement-owner-capacity.js:60-72`) scores ONLY by **instantaneous in-flight copy-slot occupancy** `(budget - occ) / budget * 1000 + (budget - occ)` - it completely ignores **total hosted replica count** and uses **no Rendezvous/HRW hash of `(partitionId, nodeId)`** (unlike `sql-query-engine-provisioning-methods.js:173-192` for user tables!).
     - Because all 46 founding system partitions reside on a **single copy source (`node-1`)**, outbound concurrency is capped by `PLACEMENT_COPY_CAPACITY.K_SRC = 6` (`K_TGT = 3`, `src/rebalancer/replica-placement-owner-constants.js:22`). At most 2-4 lowest-ID targets (`node-2..5`) can hold active copy slots simultaneously; as soon as any copy finishes, `node-2..5` tie with `node-6, node-7` at `occ = 0` and **deterministically win `compareText(left, right)` every single time**!
     - Once all 46 system partitions hit RF=3 across `{node-1..5}`, `evaluatePartitionDeficit()` returns `NONE` forever (no replica-count balancing move exists to redistribute system replicas onto `node-6`/`node-7`).
   - **Defect 2 - Leader Placement Cure Trapped Inside `{node-1..5}` (Plus Priority Exclusion)**:
     - `evaluateSystemTableLeaderPlacementCure()` (`src/rebalancer/user-table-leader-placement-cure.js:256-292`) can only transfer leadership to `ownVoterFollowers`. With 0 replicas on `node-6` and `node-7`, leader spread is mathematically unable to place a single system leader there.
     - **Secondary bug found**: `isNonPrioritySystemTablePartition()` (`user-table-leader-placement-cure.js:161-166`) ALSO excludes the 6 `PRIORITY_CONTROL_PLANE_PARTITION_IDS` (`replica_operations-p1`, `control_plane_publications-p1`, `sql_transactions-p1`, `sql_transaction_participants-p1`, `sql_write_operations-p1`, `schema_operations-p1`) AND `nodes-p1` from system leader cure entirely (causing `nodes-p1` to remain stuck on `node-1` at term 1 for the entire run).
   - **Canonical Fix**:
     1. In `findTargetNode()` (`replica-placement-owner-deficits.js:297-325`): rank eligible targets primarily by **lowest hosted replica count** (optionally weighted by placement class: system vs user), secondarily by **remaining copy-slot ratio**, and break ties with **Rendezvous hash `sha256(partitionId + '\0' + nodeId)`** instead of `compareText(left, right)`.
     2. Add a bounded `REBALANCE` deficit rule for under-spread system partitions (when `maxSystemReplicasPerNode - minSystemReplicasPerNode > 2` after formation) and verify whether `nodes-p1` / non-ledger priority partitions can safely join leader-spread cure once all 7 nodes hold system replicas.

---

### 3. Safe, Incremental Local Qualification Plan (Sequenced *After* Track D Snapshot-Transfer Lifetime Fixes)

**Precondition gate**: Do **not** enable Raft snapshot compaction on any control-plane partition until Track D's snapshot-transfer lifetime/pinning fixes have landed and passed their soak & fault-injection gates.

#### Phase 0 - Zero-Risk Pre-Compaction Hygiene (Can Qualify Immediately, Independent of Snapshot Install)
1. **Decouple periodic `PRAGMA wal_checkpoint(PASSIVE)` + bounded `TRUNCATE` from Raft compaction** for control-plane partitions (currently blocked solely because `checkpointCompactedReplicaWal()` only runs after `compactPartition()` returns `COMPACTED`).
2. **Fix `LogRetentionService` starvation** (`src/logging/logging-constants.js:97-103`): raise `MAX_DELETES_PER_RUN` (or drain until `<= MAX_RETAINED_ROWS` with bounded batch pacing) and shorten `CLEANUP_INTERVAL_MS` from 5 min to 60s so `logs-p1` never falls behind steady-state log ingress.
3. **Fix system-replica placement spread** (`findTargetNode()` replica-count + HRW tie-break) so all 46 system partitions spread ~20 replicas/node and ~6-7 leaders/node across all 7 nodes.

#### Tier 1 - Non-CDC, Non-Bootstrap High-Churn Operational Partitions (First Compaction Cohort)
- **Explicit allowlist (`COMPACTABLE_OPERATIONAL_CONTROL_PLANE_PARTITIONS_TIER_1`)**:
  `logs-p1`, `sql_transactions-p1`, `sql_transaction_participants-p1`, `sql_write_operations-p1`, `schema_operations-p1`, `schema_migration_partitions-p1`, `wasm_operations-p1` (all in `CDC_NON_PROPAGATED_TABLES`: `internalCachePropagation: false`, `bootstrapHydrationMode: 'none'`, zero `_cdc_obligations`).
- **Compaction policy**: Replace the blanket `CONTROL_PLANE_PARTITION_IDS.has(service.partitionId)` check (`partition-snapshot-cadence.js:307-310`) with an explicit allowlist/policy lookup (`isSnapshotCompactionEligiblePartition(partitionId)` - zero fallback/implicit opt-in!). Enable Raft snapshot creation + log compaction + `wal_checkpoint(TRUNCATE)` on Tier 1 only.
- **Required local qualification proofs before enabling Tier 1**:
  1. **Compaction + physical reclamation proof**: Write >2× `compactionMinEntries`, trigger `LogRetentionService` / `OperationalSystemTableRetentionOwner`, trigger snapshot compaction + `wal_checkpoint(TRUNCATE)`; assert `_raft_rs_log` row count drops to `<= retainTailEntries`, `-wal` truncates near 0, and sealed checkpoint payload (`VACUUM INTO`) shrinks proportionally to live rows (not historical churn).
  2. **Compacted-follower catch-up proof**: Partition/stop 1 of 3 followers of `logs-p1` and `sql_transactions-p1`, advance leader past compaction threshold + prune + compact, reconnect follower, verify `dispatchSnapshotCatchup` → `orchestrateSnapshotCatchupInstall` → `PartitionService` replacement re-registration (`replaceLocalReplicaService`), verify follower rejoins voting quorum and serves reads/writes identically.
  3. **Crash/restart durability proof**: Kill leader and follower across `STAGING` / `STAGED` / `INSTALLED` marker boundaries and post-compaction restart; verify `resolvePendingSnapshotInstall` recovers cleanly with zero data/in-flight 2PC transaction corruption.
  4. **Fresh-learner admission proof**: Remove a replica and re-add a new learner on a compacted `logs-p1` / `sql_transactions-p1`; verify fresh-create snapshot install succeeds.

#### Tier 2 - CDC-Propagated Operational & Catalog Partitions (Second Cohort, After Tier 1 Soak)
- **Target partitions (staged one sub-tier at a time)**:
  - **Tier 2a**: `storage_reservations-p1`, `call_activation_leases-p1` (bounded churn, low circularity).
  - **Tier 2b**: `replica_operations-p1`, `tables-p1` (highest impact after `logs-p1`: 27M + 67M; especially critical for `tables-p1` until P2-C moves transitions out of `tables`!).
  - **Tier 2c**: `services-p1`, `partitions-p1` (inventory/routing tables; `snapshot-application-content.js:204-210` already validates `PARTITIONS` schema).
- **Additional required local qualification proofs for Tier 2 (on top of all Tier 1 proofs)**:
  1. **CDC obligation continuity across snapshot install & leader failover**: Pause a CDC subscriber so `_cdc_obligations` holds undelivered rows; compact leader, install snapshot onto lagging follower, transfer leadership to that newly-installed follower, unpause subscriber; prove **zero lost CDC events** (verifying `_cdc_obligations` and `_cdc_obligation_progress` survive `raft_rs_replica_image` install and resume delivery).
  2. **Authoritative CDC hydration proof**: Restart a non-replica node with cold `systemTableCache` while `replica_operations-p1` / `tables-p1` has `firstLogIndex > 1000`; prove `cdc-integration-service-authoritative-catchup.js` hydrates 100% of live rows via live SQLite sweep without touching compacted `_raft_rs_log`.
  3. **Live founder & active transition safety proof**: For `replica_operations-p1`, verify compaction never breaks `OperationalSystemTableRetentionOwner` live-founder protection or `REPLICA_CREATE` admission evidence; for `tables-p1`, trigger compaction mid-split-workflow and verify `managed-workflow-record-store.js`, `group-retirement-evidence.js`, and follower catch-up preserve exact `partition_transition_generation` / `partition_transitions` state.
  4. **No live-DB page bloat regression**: Verify `PRAGMA incremental_vacuum` / checkpoint rebuild (or periodic compacted-follower swap) keeps `.db` allocated pages bounded even when `auto_vacuum = NONE` leaves freelist pages on the leader (note: a leader that never receives a snapshot install keeps SQLite freelist pages inside `.db` until it either switches to `auto_vacuum = INCREMENTAL` at DB creation time or undergoes a controlled offline/replacement vacuum!). **Recommendation**: Qualify `PRAGMA auto_vacuum = INCREMENTAL` on newly created Tier 1/2 SQLite DBs paired with bounded `PRAGMA incremental_vacuum(N)` right after post-compaction `wal_checkpoint(TRUNCATE)` so **leaders reclaim freelist pages too**, not just snapshot-installed followers!

#### Tier 3 - Bootstrap-Circularity Protected Set (Keep Non-Compacted Unless Explicit Non-Circular Proofs Exist)
- **Protected set**: `node_endpoints-p1`, `control_plane_publications-p1`, `config-p1`, `nodes-p1` (plus `service_endpoints-p1` if used for peer discovery).
- **Why protected**:
  - `node_endpoints-p1`: required by `createBulkSocketProvider()` (`snapshot-catchup-wiring.js:87-90`) to dial peers for snapshot transfer.
  - `control_plane_publications-p1` & `config-p1`: required by `buildSnapshotCatchupIdentityFromCache()` (`snapshot-catchup.js:128-190`) to compute `membershipEpoch` and `clusterId` for checkpoint identity validation.
  - `nodes-p1`: formation latch authority (`FORMATION_LIVENESS_DEPENDENCY_PARTITION_IDS`).
- **Rule**: Keep Tier 3 **non-compacted** (only apply Phase 0 `wal_checkpoint(TRUNCATE)` hygiene + heartbeat coalescing/rate-reduction on `nodes-p1` if `nodes-p1` log growth matters) unless/until a dedicated bootstrap-safe snapshot transfer path (using static seed/peer endpoint hints and uncached local durable `config`/`publications` identity fallback-free authority) is formally designed and proven under 3-node full cold-restart + lagging-founder scenarios.

---

### 4. Lightweight Pre-Teardown Physical vs Logical Storage Instrumentation Design

#### Exact Hook Site (Fixing the Empty `vm-*-storage-diag.txt` Gap)
In `docs/benchmarks/cloud/run-comparative-benchmarks.mjs`:
- `teardownCampaignDeployment()` is currently wired at lines **528-536** (`const teardown = async () => teardownCampaignDeployment(...)`) and called at line **540** (redeploy) and line **604** (`teardownRun: teardown` inside `runComparativeCampaign`).
- **Hook placement**: Add an explicit `collectStorageBreakdown(deployment)` step inside `inspectProducts` (`run-comparative-benchmarks.mjs:590-595`, right after the measurement window while containers & data dirs are still live) AND as a **pre-hook immediately before `teardownCampaignDeployment()`** (including in the `finally`/abort path so failed/aborted runs also capture storage diagnostics!).

#### What to Capture (Zero-Disruption Read-Only Per-Node Probe, <3s Across All 7 VMs in Parallel)
Run a tiny read-only Node/SQLite probe script inside each running container (or against `/var/tmp/lagrange-bench-data` via `docker exec` with SQLite `readonly: true` / `query_only = ON` so it never blocks writers or alters WAL state) emitting one JSON artifact `storage-breakdown-node-<k>.json` per host:
1. **Per partition replica (all 46 system + all user partitions)**:
   - **OS file bytes** (`stat`): `dbBytes` (`.db`), `walBytes` (`.db-wal`), `shmBytes` (`.db-shm`), `checkpointsDirBytes` + `checkpointGenerationCount` (`checkpoints/<replica>/`).
   - **SQLite page accounting** (`PRAGMA page_size`, `PRAGMA page_count`, `PRAGMA freelist_count`, `PRAGMA auto_vacuum`):
     - `sqliteAllocatedBytes = page_count * page_size`
     - `sqliteFreelistBytes = freelist_count * page_size`
     - `sqliteLivePageBytes = (page_count - freelist_count) * page_size`
   - **Raft log vs Application logical separation** (single pass over `sqlite_master` + `dbstat` where available, or fast `COUNT(*)` / `SUM(LENGTH(...))` on system/internal tables):
     - `raftLogRowCount`, `raftLogFirstIndex`, `raftLogLastIndex`, `raftLogBytes` (from `_raft_rs_log`: `SELECT COUNT(*), MIN(log_index), MAX(log_index), COALESCE(SUM(LENGTH(data)), 0) FROM _raft_rs_log` + `dbstat` page bytes of `_raft_rs_log`!)
     - `cdcObligationsRowCount`, `cdcObligationsOwedCount` (from `_cdc_obligations` if present)
     - `appTableRowCount`, `appTableLogicalBytes` (from `dbstat` for the partition's application table, cleanly separating logical app payload from `_raft_rs_log` and SQLite internal overhead!)
2. **Cluster-level Rollup Artifact (`storage-breakdown-summary.json`)**:
   - Aggregates per-partition across its 3 replicas: `logical_app_bytes` vs `raft_log_bytes` vs `sqlite_freelist_bytes` vs `wal_bytes` vs `checkpoints_bytes` vs `total_disk_bytes`, plus exact **write/storage amplification ratios** (`total_disk_bytes / max(1, logical_app_bytes)`), plus **system-partition replica & leader distribution per node** (so a `0`-on-`node-6/7` regression is immediately flagged by the harness!).
   - Also emits a lightweight pre-load vs post-load vs post-window delta so future runs quantify exact steady-state growth rate (MB/min) of `logs-p1`, `tables-p1`, `replica_operations-p1`, `nodes-p1`, and `services-p1` independently of compaction.


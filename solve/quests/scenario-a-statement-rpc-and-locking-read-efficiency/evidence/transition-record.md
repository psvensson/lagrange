# Transition Record & Design Note — A3 (D1): Global Index Catalog Refresh & Write Readback Efficiency

- **Quest:** `scenario-a-statement-rpc-and-locking-read-efficiency` (A3)
- **Epic:** `scenario-a-sustained-throughput-and-latency`
- **Source HEAD (unchanged baseline):** `30842fd826ac7b8dd9d3f21918e2fe87cda6e233` (branch `work/scenario-a-a3-global-index-20261201`)
- **Steering Rule-Set Revision:** `rule-set/1`, revision `5` (`docs/steering/rule-set.json`)
- **Loaded Instruction Sources:** `AGENTS.md`, `docs/steering/rules.md`, `docs/steering/router.md`, `docs/steering/workflow-guidelines/solver-quests.md`, `docs/development/quest-subagents.md`, `docs/development/quest-validators.md`, `docs/development/solver-runbook.md`, `docs/development/verification-templates/design-note-template.md`, `solve/specs/scenario-a-sustained-throughput-and-latency/requirements.md`, `solve/quests/scenario-a-statement-rpc-and-locking-read-efficiency/quest.json` + `log.ndjson`, `solve/quests/gsi-completion-handoff-recovery/quest.json` + `log.ndjson`, `solve/quests/gsi-creation-effect-ownership/quest.json` + `log.ndjson`.

---

## 1. Claim, Scope, And Verified Baseline Evidence

### 1.1 Independent Claim (Bounded D1 Repair vs Wider Claims)
- **Bounded repair claim (D1):** Eliminate redundant serial complete-table system reads (`partitions`, `tables`, `indices`) and redundant base-partition SELECT readbacks on transactional writes to indexed tables without weakening atomic index maintenance, generation fencing, or replay determinism.
- **Separate claims (not closed by this deterministic repair):**
  - Physical 3-host lab / public PG-wire Scenario A throughput & latency proof (`same-workload-and-public-protocol-proof`, owned by integration owner / A7).
  - Independent content-bound owner verification (`independent-owner-review`).
  - D2 (`BEGIN` piggyback on first statement per partition — out of scope for this writer because it shares `distributed-transaction-statement.js` with A2; observed in R2 setup where first-contact `INSERT` emitted 1 `BEGIN` + 1 DML write on the base partition while second-statement `UPDATE` emitted 0 `BEGIN` + 1 DML write).
  - Locking-read fusion (`executeLockingReadReservations`) — **already ruled out** for the measured Scenario A workload (`log.ndjson` 2026-12-01 `kind: ruled-out`, verified by R4: `LAGRANGE_OLTP_TRANSLATION_AUDIT.lockingReadMode === 'snapshot-write-conflict'`, all 5 `FOR UPDATE` statements stripped).

### 1.2 Critical Source + Execution Verification (Correcting Investigator Report `a3.md`)
Source verification plus live execution against real `PartitionService` + real `indices-p1` + real CDC + real `ControlPlaneSystemTableGateway` uncovered a **two-layer causal defect** that refines the source-only investigator report (`a3.md`):

1. **Root Cause 1 (Live Scenario A `orders` Defect — Mis-stamped `is_global = 1` on Local `CREATE INDEX`):**
   - `a3.md` assumed `CREATE INDEX` always parses as a global index (`sql-parser.js:375`). **This is false at the parser:** `parseCreateGlobalIndexAst` (`src/query/sql-parser.js:339-343`) ONLY matches `CREATE ... GLOBAL INDEX`. Scenario A's `CREATE INDEX IF NOT EXISTS idx_orders_customer_latest ON orders (warehouse_id, district_id, customer_id, order_id)` (`test/distributed/reference-client/lagrange-oltp-adapter.js:199-200`) parses via `convertCreateIndex` (`sql-parser.js:740-750`, `sql-parser-schema-mutation-methods.js:492-513`) with **no `isGlobal` flag** in both default and `postgresql` dialects.
   - `IndexService.createIndex` (`src/index-management/index-service.js:451-500`) therefore executes the **local SQLite index** path (`createSQLiteIndex`, `state: 'READY'`) and calls `persistIndexMetadata` (`index-service.js:411-433`).
   - **HOWEVER**, `persistIndexMetadata` **omits `is_global: 0`** when inserting into `TABLES.INDICES`, while `INDICES_SCHEMA` (`src/bootstrap/system-table-core-schema-definitions.js:104`) declares `{name: 'is_global', type: COLUMN_TYPE.INTEGER, notNull: true, defaultValue: 1}`!
   - SQLite therefore commits EVERY local index row into `indices-p1` with **`is_global = 1, state = 'READY'`**. When real CDC propagates that row to `SystemTableCache`, `index-service-cdc-handler.js:80` sees `isGlobalCdcRow(record) === true` and hydrates the local index into `GlobalIndexLifecycleCoordinator.catalog`!
   - Consequently, on **every live Scenario A write to `orders`** (`new_order`'s `ORDER_INSERT` and `delivery`'s `DELIVERY_SET_CARRIER` 10x/tx) and every non-transactional `SELECT` on `orders`:
     - `executeEngineWriteWithGlobalIndexes` (`src/query/sql-query-engine-global-index-integration.js:479`) sees `findTableGlobalIndexes(engine.indexService, 'orders').length === 1` and unconditionally runs **`await coordinator.refreshCatalogPartitions()`** -> **3 serial complete-table system reads** (`partitions`, `tables`, `indices[TABLE_LIFECYCLE]`)!
     - Then line 487 checks `coordinator.writeMaintenance.getActiveIndexesForTable('orders')`, which calls `maintainsOnWrite('READY')` -> **`false`** (`WRITE_ONLY | BACKFILLING | READ_WRITE` only)!
     - So line 488 exits to `baseExecuteFn()` with **0** before-image reads, **0** after-image readbacks, and **0** index writes — meaning **in live Scenario A, the 3 serial complete-table system reads per `orders` write (3 per `new_order`, 30 per 10-district `delivery`) happen 100% due to this local-index `is_global = 1` mis-stamping bug**, while Scenario A does **not** actually execute TX1 global index readbacks or index partition writes!

2. **Root Cause 2 (True `CREATE GLOBAL INDEX` TX1 Write Path Overhead — D1 Proper):**
   - On tables with an actual `CREATE GLOBAL INDEX` (`state` in `WRITE_ONLY | BACKFILLING | READ_WRITE`), EVERY transactional write performs:
     - **3 serial complete-table system reads** via `refreshCatalogPartitions -> preloadProductionPartitionMetadata` (`global-index-production-wiring.js:664-667`, `global-index-partition-discovery.js:359-399`) even when the catalog generation is unchanged:
       1. `gateway.readRows(TABLES.PARTITIONS, 'SELECT * FROM partitions', [])` — `strategy = AUTHORITATIVE`, `authoritativeReadMode = OWNER_LOCAL_PREFERRED_OWNER_RPC_FALLBACK` (`control-plane-system-table-gateway-read-contracts.js:141-148, 274-275`). **Local** SQLite full-table scan on nodes hosting a `partitions-p1` replica (all 3 data nodes in RF=3 Scenario A), **network RPC** (`executeAuthoritativeOwnerRpcRead`) on non-hosting nodes or unavailable local replica. Still pays pressure admission, single-flight key serialization, `buildSystemTableOperationDiagnostics` cache scans on `PARTITIONS` and `SERVICES`, full SQLite scan, and operation ledger recording.
       2. `gateway.readRows(TABLES.TABLES, 'SELECT * FROM tables', [])` — identical `AUTHORITATIVE` / `OWNER_LOCAL_PREFERRED_OWNER_RPC_FALLBACK` transport (**local** full-table SQLite scan on hosting nodes; **network RPC** on non-hosting nodes).
       3. `gateway.readRows(TABLES.INDICES, 'SELECT * FROM indices', [], {readProfile: TABLE_LIFECYCLE})` — `strategy = AUTHORITATIVE_REQUIRED`, `authoritativeReadMode = OWNER_RPC_PREFERRED_SQL_FALLBACK` (`preferOwnerRpcRead: true`, `requireOwnerRpcRead: false`, `leaderMode: ANY`; `read-contracts.js:222-224, 516-542`). In `executeAuthoritativeSystemTableRead` (`cdc-integration-service-authoritative-read-flow.js:603-715`), this runs a **local** SQLite scan at line 604 and **discards it** because `preferOwnerRpcRead === true`, skips `executeInProcessLeaderRead` (line 630, which requires `requireOwnerRpcRead || leaderRequired`), and ALWAYS calls `executeAuthoritativeOwnerRpcRead` -> `queryExecutor.executeOnPartition('indices-p1', 'SELECT * FROM indices', [], true, preferLeader=false, false, ...)` (full `queryExecutor` + `messageRouter` RPC path; **network RPC** whenever routed to a remote replica).
     - **Non-indexed `UPDATE` (`DELIVERY_SET_CARRIER`: `UPDATE orders SET carrier_id = ? WHERE ...`):**
       - Verified: **`planUpdateForIndex` (`global-index-write-maintenance.js:178-183`) emits 0 index writes and 0 index enlistments** because `carrier_id` is not in `idx_orders_customer_latest` columns `(warehouse_id, district_id, customer_id, order_id)`.
       - Yet `applyGlobalIndexWriteViaTx` (`sql-query-engine-global-index-tx1.js:269, 379`) STILL executes **1 pre-write before-image SELECT + 1 post-write after-image SELECT readback** on the base partition (2 redundant base-partition SELECT deliveries per UPDATE for 0 index writes!).
     - **`INSERT` (`ORDER_INSERT`):**
       - `planInsertMaintenanceViaTx` (`sql-query-engine-global-index-tx1.js:332-339`) executes **1 post-write after-image SELECT readback** (`SELECT * FROM "orders" WHERE ...`) on the base partition before enlisting and writing the index partition.

### 1.3 Verified Red Witness Measurements on Unchanged HEAD (`30842fd82`)
Executed via `node scripts/quest-evidence/scenario-a-statement-rpc-and-locking-read-efficiency.js`:
- **R1 (`statement-rpc-graph-and-first-divergence`) — RED:**
  - Healthy control (`orders_unindexed`): `INSERT` = `0` complete-table system reads, `UPDATE` = `0` complete-table system reads (**PASS**).
  - Live Scenario A local `CREATE INDEX` through real `indices-p1` + CDC: observed `is_global = 1` (expected `0`), `insReads = 3` (`partitions`, `tables`, `indices[table_lifecycle]`), `updReads = 3` (expected `0`).
  - Explicit `CREATE GLOBAL INDEX` with unchanged catalog generation: observed `insReads = 3`, `updReads = 3` (expected `0`).
- **R2 (`actual-distributed-rpc-reduction`) — RED:**
  - Healthy control (`orders_unindexed`): `INSERT` = `1` base DML write / `0` readbacks, `UPDATE` = `1` base DML write / `0` readbacks (**PASS**).
  - Explicit `CREATE GLOBAL INDEX` on `orders`: `ORDER_INSERT` observed `insertBaseReads = 1` (expected `0`), `insertIndexWrites = 1`; `DELIVERY_SET_CARRIER` observed `updateBaseReads = 2` (1 before-image + 1 after-image, expected `0`), `updateIndexWrites = 0`.
- **R3 (`stale-route-generation-and-conflict-controls`) — PASS (controls green on unchanged tree):**
  - Independent-cache peer CDC-converged concurrent `CREATE GLOBAL INDEX` + TX1 `INSERT` + indexed-column `UPDATE` + `ROLLBACK` atomicity (**PASS**).
  - Negative control (paused `TABLES.INDICES` CDC to lagging peer `cacheB` while `engineA` creates concurrent 2nd global index `idx_users_name`): base write is NEVER committed with a missing entry in `idx_users_name` (**PASS** on unchanged HEAD; fails immediately if `refreshCatalogPartitions` is naively dropped without an index generation fence).
- **R4 (`locking-read-selection-reservation-parity`) — PASS:**
  - Verifies `LAGRANGE_OLTP_TRANSLATION_AUDIT` remains `snapshot-write-conflict` with all 5 `FOR UPDATE` statements stripped and `log.ndjson` retains the `ruled-out` finding.
- **R5 (`same-workload-and-public-protocol-proof`) — RED (honest evidence-dependent):**
  - Fails closed until `solve/quests/scenario-a-statement-rpc-and-locking-read-efficiency/evidence/public-protocol-proof.json` is retained from physical lab / PG-wire run on exact candidate HEAD.
- **R6 (`independent-owner-review`) — RED (honest evidence-dependent):**
  - Fails closed via `verification-check.js` until approving `subagent:<id>` verification is recorded after Phase 2 attempt.

---

## 2. Contract-First Transition Record Checklist

### 2.1 Producer And Consumer Symbols
- **Local index catalog producer:**
  - `IndexService.persistIndexMetadata` (`src/index-management/index-service.js:411-433`) -> `ControlPlaneSystemTableGateway.insertSystemTableRow(TABLES.INDICES, ...)`
  - Schema owner: `INDICES_SCHEMA` (`src/bootstrap/system-table-core-schema-definitions.js:97-112`).
- **Global index catalog & partition projection producers:**
  - `SystemTableCache` (`src/cache/system-table-cache.js`, `src/cache/system-table-cache-observation-methods.js`): `getAll`, `get`, `getTableMutationVersion(tableName)`, `getTableRevisionWatermark(tableName)`, `onCacheApplyChange(listener)`.
  - `indexServiceCdcHandler` (`src/index-management/index-service-cdc-handler.js`): `_attachSystemTableCacheListener`, `applyGlobalIndexCdcChange`, `applyPartitionCdcChange`, `syncGlobalIndexesFromCache`.
  - `global-index-production-wiring.js`: `buildCatalogPersistenceHooks` (`refreshCatalogPartitions`, `refreshCatalogRecord`, `verifyCatalogOwnership`), `hydrateGlobalIndexFromRow`, `syncGlobalIndexesForService`.
  - `global-index-partition-discovery.js`: `preloadProductionPartitionMetadata`, `discoverPartitionsForTargets`, `resolveTableSchemaMetadata`.
- **Write-path consumers:**
  - `executeEngineWriteWithGlobalIndexes`, `hasActiveGlobalIndexes` (`src/query/sql-query-engine-global-index-integration.js:59, 470-542`).
  - `applyGlobalIndexWriteViaTx` (`src/query/sql-query-engine-global-index-tx1.js:473-518`).
  - Caller: `SQLQueryEngine.runOwnedWriteAttempt` and `resolveWriteTransactionOwnership` (`src/query/sql-query-engine-write-execution.js:177, 694`).
- **Optional base-participant staged row-image seam (Design Decision Q2 below):**
  - `stageWrite` / `validateAndCommitStagedOperation` (`src/partition/partition-participant-transaction-staging.js:536-598`) and `DistributedWriteCoordinator.executePlan` (`src/query/distributed/distributed-write-coordinator.js`).

### 2.2 Owner-Defined Shape
- **Catalog row (`TABLES.INDICES`):** Owned by `INDICES_SCHEMA` and `global-index-catalog-contract.js` (`normalizeGlobalIndexRecord`). Local indexes explicitly persist `is_global: 0` (integer) alongside `state: INDEX_READABLE_STATE.READY`; global indexes persist `is_global: 1` alongside `GLOBAL_INDEX_STATE` (`CREATING | WRITE_ONLY | BACKFILLING | READ_WRITE | DROPPING | FAILED`).
- **Index catalog generation fence (`Q1-B'` — owned by `src/index-management/global-index-catalog-contract.js`):**
  - `EXPECTED_ACTIVE_GLOBAL_INDEX_SIGNATURE_FIELD = 'expectedActiveGlobalIndexSignature'`
  - `computeActiveGlobalIndexSignature(indexRows, tableId, tableName)`: sorted comma-joined `index_id`s matching `(table_id || table_name)` with `is_global` truthy and `maintainsOnWrite(state)` (`''` when none).
  - Memoized on the partition leader by `systemTableCache.getTableMutationVersion(TABLES.INDICES)` (O(1) steady-state validation, zero cache scans).
- **No untyped facades, no duplicate shadow stores:** `GlobalIndexLifecycleCoordinator.catalog` and `globalIndexWiringState` remain purely derived projections of `SystemTableCache` / `TABLES.INDICES`, never competing authorities (R05, R10).

### 2.3 Identity And Generation
- **Index incarnation identity:** `index_id` (e.g. `idx_orders_customer_latest-gen1`) + monotonic `index_generation` (integer parsed from `-gen<N>` and tracked in `coordinator.generations`).
- **Cache projection version (local view freshness):** `systemTableCache.getTableMutationVersion(TABLES.INDICES)` — monotonic per-table apply counter on the local `SystemTableCache` instance used strictly to O(1)-memoize the derived active-index signature and avoid redundant re-hydration.
- **Authoritative catalog currency (cross-node fence under Q1-B'):**
  - Single-stream authority over `TABLES.INDICES`: coordinator stamps `expectedActiveGlobalIndexSignature` (computed from the exact `activeIndexes` it maintains, or `''` when 0 active global indexes on an initialized engine) on every user-table base write.
  - Base partition leader validates `expectedActiveGlobalIndexSignature` against its own `systemTableCache.getAll(TABLES.INDICES)` (O(1) memoized) inside `writeRoutingRefusal` (before `resolveParticipantRemoteQueryAnswer`, fencing both TX1 staged writes and direct writes), failing closed with `QUERY_ERROR_CODE.STALE_INDEX_CATALOG` on mismatch or missing cache. This closes both the 0-to-1 and 1-to-2 concurrent global index TOCTOU gaps with zero two-stream CDC split-brain.

### 2.4 Ordering
1. **Local steady-state write order:**
   - Sync coordinator catalog from `SystemTableCache` (O(1) gated by `getTableMutationVersion(TABLES.INDICES)`) -> determine `activeIndexes` for `tableName` -> compute `expectedActiveGlobalIndexSignature`.
   - Stamp `expectedActiveGlobalIndexSignature` on base-partition write options (explicitly stripped from index-partition writes and base-partition reads in `sql-query-engine-global-index-tx1.js`).
   - If `UPDATE` and none of `writePlan.ast.assignments` columns intersect `⋃ activeIndexes[*].columnNames ∪ basePrimaryKeyColumns`: execute ONLY `baseExecuteFn()` (with `expectedActiveGlobalIndexSignature` attached), skipping before/after readbacks and index maintenance.
   - Otherwise: capture before-image (for `UPDATE`/`DELETE`/`INSERT OR REPLACE`) -> execute `baseExecuteFn()` -> verify local active index signature did not drift mid-await -> obtain after-image (readback in Step 1; base-participant staged row image in Step 2 Q2-A) -> plan index ops -> enlist index partitions -> stage index writes.
2. **Distinguishing local view vs cross-owner cut:**
   - `getTableMutationVersion(TABLES.INDICES)` gates local memoization only.
   - Cross-node consistency is enforced at the base partition leader (`writeRoutingRefusal`) over the single `TABLES.INDICES` stream via `expectedActiveGlobalIndexSignature`.

### 2.5 Absent Versus Unavailable
- **Absent (valid empty state):** Table has `0` active global indexes in an initialized, authoritative/CDC-bound `SystemTableCache` (`indexService.initialized === true` and `systemTableCache` attached) -> returns `baseExecuteFn()` cleanly.
- **Unavailable (typed refusal — zero silent cache fallback):**
  - If `indexService` is not initialized or has neither an attached `systemTableCache` nor a reachable `controlPlaneSystemTableGateway` when global-index state must be consulted -> fail closed with `GLOBAL_INDEX_ERROR_CODE.DEPENDENCY_UNAVAILABLE` (never silently guess "no active indexes").
  - If an active global index exists on `tableName` but its index partitions cannot be resolved after syncing -> fail closed with `GLOBAL_INDEX_ERROR_CODE.PARTITIONS_UNAVAILABLE` (never silently skip index maintenance).
  - If the active index generation or state changes mid-write (e.g., concurrent `DROP INDEX`, replacement `-gen2`, or concurrent 2nd index entering `WRITE_ONLY` detected by the fence) -> fail closed with a typed staleness error (`GLOBAL_INDEX_ERROR_CODE.STALE_INDEX_CATALOG` / retryable conflict, aborting the uncommitted TX1 transaction so no partial base write commits).

### 2.6 Durable Commit
- **Index metadata durability:** Committed via `ControlPlaneSystemTableGateway.submitMutation` / `insertSystemTableRow` into `TABLES.INDICES` Raft group (`indices-p1`), persisted before `awaitProjectionAt` returns.
- **Transactional base + index write durability:** Unchanged TX1 atomic commit point — both base partition and enlisted index partitions are staged under `transactionIdentity`, sealed at `PREPARE`, and committed atomically by the TX1 coordinator decision. Neither D1 repair weakens TX1 durability or prepare evidence.

### 2.7 Retained Obligations
- **In-flight TX1 transactions:** If a write fails mid-statement (unavailable index participant, stale index generation fence refusal, or base write failure), `runOwnedWriteAttempt` rolls back the owned write transaction (for statement-autocommit) or surfaces the error to the explicit transaction session without enlisting/committing partial index writes.
- **In-flight `CREATE GLOBAL INDEX` / backfill / recovery:** `createGlobalIndexWithLifecycle`, `resumeBackfill`, `dropGlobalIndex`, and `completeRecoveredProvisioning` **retain** their authoritative `refreshCatalogPartitions()` / `refreshCatalogRecord()` calls! Only the hot DML write path (`executeEngineWriteWithGlobalIndexes`) stops issuing unconditional 3-table full scans per write.

### 2.8 Canonical Wake And Cleanup
- **Event-driven progression:** `SystemTableCache.onCacheApplyChange` (`index-service-cdc-handler.js:70-89`) synchronously updates `coordinator.catalog`, `coordinator.generations`, and `globalIndexWiringState.partitionRows` and clears `coordinator.indexPartitionsByName` whenever `TABLES.INDICES` or `TABLES.PARTITIONS` CDC applies.
- **Cleanup:** `_detachSystemTableCacheListener` on shutdown; no new timers, background loops, or unbounded maps are introduced.

---

## 3. Interaction With Overlapping Open Quests (Read-Only Reconciliation)

Inspected both open unsealed Quests (0 attempts each) under `operation-integrity-and-reliable-formation` without editing their records:

1. **`gsi-completion-handoff-recovery`:**
   - **Scope:** Crash recovery after durable `schema_operations` `SUCCEEDED` before GSI completion callback runs; startup recovery and mid-backfill resumption in `SchemaProvisioningJobOwner`, `IndexService` recovery queue, and `global-index-provisioning-lifecycle.js`.
   - **Interaction with A3 (D1):** Disjoint on steady-state DML writes. A3 **preserves** `refreshCatalogPartitions()` and `refreshCatalogRecord()` inside `completeRecoveredProvisioning` (`global-index-provisioning-lifecycle.js:405`), `resumeBackfill` (`global-index-lifecycle-coordinator.js:502`), and `indexServiceGlobalMethods.recoverIncompleteGlobalIndexesFromSchemaJobs`. No edits to `global-index-provisioning-lifecycle.js` or `index-service-global-methods.js` unless Design Review selects Option Q1-B (which would require coordinating the `WRITE_ONLY` generation bump with the GSI owner).
2. **`gsi-creation-effect-ownership`:**
   - **Scope:** Concurrent identical `CREATE GLOBAL INDEX` admission/identity and destructive reconciliation fencing in `global-index-provisioning-lifecycle.js`, `global-index-distributed-execution.js`, and `global-index-dataset-reconciliation.js`.
   - **Interaction with A3 (D1):** Disjoint on steady-state DML writes. A3 **preserves** `refreshCatalogPartitions()` in `runSingleGlobalIndexCreation` (`global-index-provisioning-lifecycle.js:538`), `dropGlobalIndex` (`global-index-lifecycle-coordinator.js:524`), and `verifyGlobalIndexCatalogOwnership` in `onReconcileIndexDataset`. Note: our proposed fix for Root Cause 1 (`is_global: 0` in `IndexService.persistIndexMetadata`) ONLY touches the local `CREATE INDEX` path (`_isGlobalIndexCreation === false`), never the global creation path.

---

## 4. Approved Design Resolution (Independent Design Review `subagent:b67b1531-7417-4191-970f-50f5a1432cd0`)

Independent design review returned **APPROVE_WITH_MODIFICATIONS**, adopting **Option S1 (two-step sequencing so A3 Step 1 has zero file overlap with A2 or A5S)** and **Option Q1-B' (`expectedActiveGlobalIndexSignature` over `TABLES.INDICES`)**:

### Step 1 (Authorized Now — Zero Overlap With A2/A5S)
1. **Component 1 — Fix Local `CREATE INDEX` Mis-stamping (`src/index-management/index-service.js:411-433`):**
   - Explicitly write `is_global: 0` in `persistIndexMetadata` for local `CREATE INDEX` (fixes both live CDC hydration and restart hydration; eliminates 3 system reads per `ORDER_INSERT` and 30 per `delivery` in live Scenario A).
   - Keep `INDICES_SCHEMA` (`DEFAULT 1`) unchanged and preserve `unique: unique ? 1 : 0` (pinned by `queryable-core-j3-local-compound-index-journey.test.js:134`). Keep `src/index-management/index-service.js` <= 800 lines (799/800).
2. **Component 2 — Option Q1-B' (`expectedActiveGlobalIndexSignature` Over `TABLES.INDICES`):**
   - Replaces naive Q1-B (`TABLES.TABLES.index_catalog_version`), which had a two-stream CDC split-brain race between `TABLES.INDICES` and `TABLES.TABLES`.
   - One canonical helper `computeActiveGlobalIndexSignature(indexRows, tableId, tableName)` in `src/index-management/global-index-catalog-contract.js` computes the deterministic sorted comma-joined list of `index_id`s matching `(table_id || table_name)` with `is_global` truthy and `maintainsOnWrite(state)` (`''` when none).
   - Coordinator computes `expectedActiveGlobalIndexSignature` strictly from the exact `activeIndexes` it maintains (`''` for unindexed user tables when `indexService.initialized === true && engine.systemCache`) and stamps it on base-partition writes via `query-executor-partition-request-builders.js` (explicitly stripped from index-partition writes and base-partition reads in `sql-query-engine-global-index-tx1.js`).
   - On the base partition leader inside `writeRoutingRefusal` (`src/partition/partition-service-remote-query-methods.js`, running before `resolveParticipantRemoteQueryAnswer`, fencing both TX1 staged writes and direct writes), validate `payload.expectedActiveGlobalIndexSignature` against the leader's `this.systemTableCache.getAll(TABLES.INDICES)` signature, **O(1) memoized by `this.systemTableCache.getTableMutationVersion(TABLES.INDICES)`**. Fail closed if `systemTableCache` is unavailable when the signature is present, and refuse mismatch with typed `QUERY_ERROR_CODE.STALE_INDEX_CATALOG` so explicit TX1 aborts cleanly with zero partial base rows (`R3 Control B` PASS).
   - Remove unconditional `await coordinator.refreshCatalogPartitions()` from steady-state DML writes (`sql-query-engine-global-index-integration.js`), retaining it for DDL / backfill / drop / recovery paths. Zero edits to `global-index-provisioning-lifecycle.js` or `TABLES.TABLES`.
3. **Component 3 — Non-Indexed `UPDATE` Fast Path (`DELIVERY_SET_CARRIER`):**
   - Shared helper checks `Array.isArray(writePlan.ast?.assignments) && writePlan.ast.assignments.length > 0`, every assignment has a non-empty string `column`, and no lowercased assigned column intersects `⋃ activeIndexes[*].columnNames ∪ basePrimaryKeyColumns`.
   - When disjoint, skip before-image read, after-image readback, and index writes while STILL stamping `expectedActiveGlobalIndexSignature` on `baseExecuteFn()`.

### Step 2 (Deferred Until After A5S Composes Into Integration)
4. **Component 4 — Option Q2-A (Canonical Base-Participant Staged Row Image):**
   - Option Q2-B (coordinator-only literal evaluation) is **rejected under R11** (dual path).
   - After A5S finishes and composes into integration, implement Option Q2-A across `src/partition/partition-participant-transaction-staging.js`, `src/partition/partition-participant-staged-write-redelivery.js`, `src/query/query-executor-partition-request-builders.js`, and `src/query/distributed/distributed-write-coordinator.js` (`prepareReturningWrite` + `stagedRowImage`) to eliminate the remaining `ORDER_INSERT` post-write readback (`R2 insertBaseReads = 1 -> 0`) while keeping persisted `session.operations` and replay determinism byte-identical.

---

## 5. Superseded Test Expectations & Impact Contracts (R09 Check)

- **Sealed predicates / closed records:** None weakened or superseded. `quest.json` is unchanged.
- **Registered impact contract (`test/shards/impact-contracts.json`):**
  - `gsi-canonical-partition-execution` covers `global-index-production-wiring.js`, `global-index-partition-discovery.js`, `sql-query-engine-global-index-integration.js`; required interaction witnesses:
    - `test/index-management/global-index-production-tx1-distributed.test.js`
    - `test/index-management/global-index-distributed-execution-contract.test.js`
  - All existing assertions in both files remain valid (no test expects 3 full-table reads per write). Note: `test/index-management/global-index-production-tx1-distributed.test.js` subtest 1 hit a pre-existing 30s timeout on unchanged HEAD during unavailable-participant rollback (line 456-471); subtests 2-11 all pass in <1s each.
- **Existing tests affected by Component 1 (`is_global: 0` on local `CREATE INDEX`):** Audit all local-index tests under `test/index-management/` before Phase 2 to confirm none erroneously relied on `is_global = 1` for local indexes.

---

## 6. Approved Step 1 Writable Path List (Option S1)

### Step 1 Paths (Zero Overlap With A2/A5S)
- `solve/epics/scenario-a-sustained-throughput-and-latency.md`
- `src/index-management/index-service.js`
- `src/index-management/global-index-catalog-contract.js`
- `src/query/query-constants.js`
- `src/query/query-executor-partition-request-builders.js`
- `src/query/sql-query-engine-global-index-integration.js`
- `src/query/sql-query-engine-global-index-tx1.js`
- `src/partition/partition-service-remote-query-methods.js`
- `test/index-management/global-index-tx1-write-rpc-efficiency.test.js`
- `test/shards/primary-classes.json`
- `test/shards/resource-classes.json`
- `test/shards/subsystem-classes.json`
- `scripts/quest-evidence/scenario-a-statement-rpc-and-locking-read-efficiency.js`
- `solve/quests/scenario-a-statement-rpc-and-locking-read-efficiency/evidence/`

### Deferred Step 2 Paths (After A5S Composes Into Integration)
- `src/partition/partition-participant-transaction-staging.js`
- `src/partition/partition-participant-staged-write-redelivery.js`
- `src/query/distributed/distributed-write-coordinator.js`

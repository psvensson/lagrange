# Transition Record: `call-shard-read-view-reader-pool` (W3)

- **Quest**: `solve/quests/call-shard-read-view-reader-pool/quest.json` (`class: fix`, epic `scenario-b-nested-query-scaleout`)
- **Base / Sealed Head**: `fc4642888459a988766f34e69a93b4c897648fc6` (`fc4642888`)
- **Worktree / Branch**: `/mnt/data/peter/projects/.worktrees/w3-read-view-pool-20261211` (`work/w3-read-view-pool-20261211`)
- **Governing Contracts / Rules**: R01-R29 (`docs/steering/rules.md`), `architecture/contracts/authority-and-recovery.md`, `docs/steering/workflow-guidelines/solver-quests.md#contract-first-transition-record-checklist`

---

## 1. Claim, Scope, And Baseline Divergence

### 1.1 Bounded Repair Claim

Eliminate four per-invocation overheads in Call Cell local shard read views while preserving 100% of physical storage-incarnation custody, WAL snapshot isolation, `wal_checkpoint(TRUNCATE)` non-blocking idle hygiene, replica artifact removal, and snapshot install fencing:

1. **Per-invocation SQLite handle open/close churn (`openPinnedWalReader` / `closeReaderHandle`)**: Replace per-read `new Database(dbPath, {readonly: true})` and `.close()` with a bounded per-manager idle-reader pool (`src/service/call-shard-read-view-reader-pool.js`) keyed strictly by `incarnation.incarnationKey` (never `dbPath` alone), bounded by `maxIdleReaders` (default `32`, LRU eviction) and `idleReaderTtlMs` (default `60000` ms unref'd timer), integrated into `RetainedReadViewCustodyRegistry` under `POLICY_DOMAIN.IDLE_POOLED_QUERY_READER`.
2. **Uncached `.prepare()` / `.exec()` / `.pragma()` calls (`call-shard-read-view-accounting.js`)**: Route every transaction-control, watermark-observation, `schema_version`, and keyset page query through the canonical per-connection `sqliteConnectionState(readerDb)` owner (`src/storage/sqlite-connection-state.js`: `statement`, `schemaVersion`, `boundedStatement(sql, 64)`).
3. **Single-page `500 ms` `setInterval` reaper churn (`call-shard-read-view-manager.js`)**: In `executeLocalShardPageRead`, defer arming the background reaper interval when `pageRequest.releaseOnFinalPage !== false` and arm it only if a view remains retained after `readPage` completes (`hasMore === true`, `releaseOnFinalPage === false`, exception before release, or unclosed failure custody).
4. **Redundant `-wal` `statSync` syscalls (`call-shard-read-view-accounting.js`, `call-shard-read-view-policies.js`, `call-shard-read-view-manager.js`)**: Replace `fs.existsSync` + `fs.statSync` with single-syscall `fs.statSync(walPath, {throwIfNoEntry: false})`, reuse the `walBytes` observed within a single synchronous `acquireReadView` turn (when no `onSnapshotStage` hook can mutate WAL mid-open), and eliminate redundant `refreshTotals()` in `readPage` and empty-set `closeAndSettleView` while keeping `stats()` and budget checks 100% live and accurate.

### 1.2 Authorized Writable Scope

- `src/service/call-shard-read-view-reader-pool.js` (new, <= 800 lines)
- `src/service/call-shard-read-view-manager.js` (<= 800 lines)
- `src/service/call-shard-read-view-accounting.js` (<= 800 lines)
- `src/service/call-shard-read-view-policies.js` (<= 800 lines)
- `src/service/INDEX.md` (regenerated)
- `src/storage/retained-read-view-custody.js` (<= 795 lines)
- `src/storage/INDEX.md` (regenerated)
- `solve/epics/scenario-b-nested-query-scaleout.md` (quest registration + `src/storage` authorization)
- `test/service/call-shard-read-view-reader-pool.test.js` (new deterministic witness suite)
- `test/shards/` (`impact-contracts.json` + generated shard/graph metadata)

---

## 2. Contract-First Transition Record (8-Point Checklist)

### Item 1: Producer and Consumer Symbols

| Role | Module & Exact Symbols | Current Lines / 800 Cap | Interaction Role |
| --- | --- | ---: | --- |
| **Custody registry owner** | `src/storage/retained-read-view-custody.js`: `POLICY_DOMAIN` (`:52-56`), `IDLE_CLOSABLE_DOMAINS` (new), `RetainedReadViewCustodyRegistry.register` (`:132-151`), `recordUnclosed` (`:161-176`), `closeIdleTermReadersForDbPath` (`:182-189`), `inspectDbPath` (`:191-215`), `hasBlockingWalTruncateReaders` (`:217-228`), `endIncarnation` (`:230-261`), `matchesIncarnationTarget` (`:346-362`), `assertStorageArtifactsUnlinkSafe` (`:364-374`). | 785 -> ~791 / 800 | Single physical custody owner for active, unclosed, and idle closable SQLite readers across query views, CDC images, persisted term readers, and idle pooled query readers. |
| **Per-connection statement owner** | `src/storage/sqlite-connection-state.js`: `sqliteConnectionState` (`:319-325`), `statement` (`:61-63`), `schemaVersion` (`:161-166`), `boundedStatement` (`:175-191`). | 327 / 800 | Single owner of per-connection compiled statements; automatically drops all retained statements when `db.open !== true`. |
| **Idle reader pool owner (new)** | `src/service/call-shard-read-view-reader-pool.js`: `POOL_RETURN_OUTCOME`, `POOL_RETIRE_REASON`, `resolveMaxIdleReaders`, `resolveIdleReaderTtlMs`, `createShardReadViewReaderPool` (module-scoped monotonic `nextPoolSeq` -> `poolEntryId` `pool-rv:<poolId>:<label>:<entrySeq>`). | new (~395) / 800 | Per-manager bounded idle-reader pool keyed by `incarnation.incarnationKey`, owning strict finite/positive option bounds, collision-free process-wide `poolEntryId` custody keys, LRU eviction, unref'd TTL sweep, custody registration under `IDLE_POOLED_QUERY_READER`, and shutdown drain. |
| **Snapshot accounting & query owner** | `src/service/call-shard-read-view-accounting.js`: `readWalFileSizeBytes` (`:54-63`), `readPinnedSnapshotMetadata` (`:110-125`), `recomputeRetainedByteTotals` (`:150-181`), `closeReaderHandle` (`:203-216`), `rollbackReaderTransaction` (new), `openPinnedWalReader` (`:218-233`), `queryRowsFromRetainedView` (`:235-268`). | 370 -> ~385 / 800 | Uses `sqliteConnectionState` for all statements/pragmas/tx verbs, `statSync(..., {throwIfNoEntry: false})`, and optional turn-local `walBytes` cache. |
| **Policy & admission owner** | `src/service/call-shard-read-view-policies.js`: `resolveManagerLimits`, `assertFileWalBudgets`, `openFileSnapshotHandle` (synchronous), `openQuerySnapshotHandle` (`async`). | 232 -> ~250 / 800 | Delegates `maxIdleReaders` / `idleReaderTtlMs` normalization to pool owner, returns observed `walBytes` from `assertFileWalBudgets`, splits file-backed opening into synchronous `openFileSnapshotHandle` (zero microtask yield) and query-backed opening into `async openQuerySnapshotHandle`. |
| **Read-view manager & page read entrypoint** | `src/service/call-shard-read-view-manager.js`: `createShardReadViewManager`, `closeAndSettleView`, `acquireReadView`, `assertHealthyReadView`, `maybeReapOtherViewsOnRead`, `resolveActiveViewForPage`, `readPage`, `stats`, `shutdown`, `executeLocalShardPageRead`. | 600 -> ~725 / 800 | Owns one `readerPool` per manager, runs file-backed `acquireReadView` in one synchronous turn before returning its resolved Promise, samples `nowProvider()` once in `resolveActiveViewForPage` while excluding the current view from `maybeReapOtherViewsOnRead`, routes clean `CLOSE_MODE_RELEASE` to pool and `CLOSE_MODE_INVALIDATE` / `customCloseReader` to hard close, defers single-page reaper arming, disarms reaper on `stats()` reap, and deduplicates turn-local WAL stat checks. |
| **Downstream consumers (unchanged)** | `src/node/runtime-service-call-cell-handler.js` (`:655`), `src/partition/partition-snapshot-cadence.js` (`:125`), `src/partition/partition-service-lifecycle-methods.js` (`:97`), `src/storage/sqlite-store.js` (`:141`), `src/node/replica-storage-artifacts.js` (`:46`), `src/raft/snapshot-install.js` (`:32`). | unchanged | Consume `executeLocalShardPageRead`, `hasBlockingWalTruncateReaders`, `endStorageIncarnationCustody`, `inspectDbPathCustody`, and `assertStorageArtifactsUnlinkSafe` with zero consumer contract changes. |

### Item 2: Owner-Defined Shape

1. **`POLICY_DOMAIN` (`src/storage/retained-read-view-custody.js`)**:
   - Add `IDLE_POOLED_QUERY_READER: 'idle_pooled_query_reader'` to `POLICY_DOMAIN`.
   - Define `IDLE_CLOSABLE_DOMAINS = new Set([POLICY_DOMAIN.IDLE_POOLED_QUERY_READER, POLICY_DOMAIN.PERSISTED_TERM_READER])`.
   - `RetainedReadViewCustodyRegistry.register(entry)` and `recordUnclosed(entry)` store `readerDb: entry.readerDb ?? null` on the custody record so `hasBlockingWalTruncateReaders` inspects the actual pooled `readerDb.inTransaction` for `IDLE_POOLED_QUERY_READER` (failing closed if `!entry.readerDb || entry.readerDb.inTransaction !== false`), distinct from the writer `incarnation.dbInstance`.
2. **Reader pool outcomes and retire reasons (`src/service/call-shard-read-view-reader-pool.js`)**:
   - `POOL_RETURN_OUTCOME`: `{NOT_POOLABLE: 'not_poolable', POOLED: 'pooled', REGISTER_FAILED: 'register_failed', ROLLBACK_FAILED: 'rollback_failed'}`.
   - `POOL_RETIRE_REASON`: `{CAPACITY_EVICTION: 'capacity_eviction', INCARNATION_INADMISSIBLE: 'incarnation_inadmissible', INVALID_HANDLE: 'invalid_handle', MANAGER_SHUTDOWN: 'manager_shutdown', TTL_EXPIRED: 'ttl_expired'}`.
   - Pool stats snapshot (`readerPool.stats()`, frozen): `{closeFailureCount, evictionCount, hitCount, idleCount, maxIdleReaders, missCount, openCount, unclosedCount}`.
   - Manager `stats()` preserves every existing field unchanged and adds `reaperArmed: Boolean(reaperTimer)` and `readerPool: readerPool.stats()`.

### Item 3: Identity and Generation

- **Strict key**: The idle reader pool keys buckets strictly by `incarnation.incarnationKey` (`${dbPath}|${storageIncarnationId}|${checkpointGeneration}|${handleToken}`), NEVER by `dbPath` alone.
- **Same-path reopen / bumped generation / new `SQLiteStore` isolation**:
  - A new `PartitionService` or `SQLiteStore` opening the same `dbPath` receives a distinct `storageIncarnationId`, `storeObjId`, and `dbObjId` -> distinct `incarnationKey`.
  - A bumped `checkpointGeneration` produces a distinct `incarnationKey`.
  - `acquireReader(incarnation)` looks up only `byIncarnation.get(incarnation.incarnationKey)`, so a handle from an older incarnation can NEVER be returned to a newer incarnation even if the older incarnation had not yet retired.
  - On retirement (`endStorageIncarnationCustody(target, reason)`), `matchesIncarnationTarget` matches `IDLE_POOLED_QUERY_READER` entries by both `incarnationKey` AND `dbPath` (via `IDLE_CLOSABLE_DOMAINS.has(entry.policyDomain)`), synchronously closing every idle pooled handle on that path or incarnation.
  - On `returnIdleReader`, `canReturnViewReaderToPool` verifies that `resolveStorageIncarnation(view.partitionServiceRef)` STILL has the exact same `incarnationKey` and passes `isIncarnationAdmissible`, preventing stale views from pooling handles after an incarnation swap.

### Item 4: Ordering

1. **Acquire path (`acquireReadView` -> `openFileSnapshotHandle` / `openQuerySnapshotHandle` -> `openPinnedWalReader`)**:
   - `reapExpiredViewsInternal(nowMs)` retries unclosed views/pool entries and evicts expired active views and expired/inadmissible idle pooled handles; returns `preTotals`.
   - `assertAcquisitionPreconditions` checks shutdown, backend capability, `isIncarnationAdmissible(incarnation)`, deadline, and `maxRetainedViews`.
   - For file-backed incarnations (`incarnation.dbPath`), `openFileSnapshotHandle` runs strictly synchronously (zero `await` / zero microtask yield) through `assertFileWalBudgets` -> `openPinnedWalReader` -> `finalizeOpenedReadView` -> `assertOpenedViewHealthyAndBounded` in one unbroken turn before `acquireReadView` returns its resolved Promise. For query-only services (`!incarnation.dbPath`), `await openQuerySnapshotHandle` awaits `partitionService.executeQuery` and `finalizeOpenedReadView` refreshes totals live.
   - `assertFileWalBudgets` checks `maxRetainedWalBytes` and `maxRetainedBytes`, stat'ing `-wal` at most once per `dbPath` and recording `observedWalBytes` in a turn-local `Map`.
   - `readerPool.acquireReader(incarnation, nowMs)` pops the most-recently-returned healthy (`open && !inTransaction && !expired`) idle handle for `incarnation.incarnationKey`, unregisters its unique `pool-rv:<poolId>:<label>:<entrySeq>` `IDLE_POOLED_QUERY_READER` custody entry synchronously, and returns it (or opens `new Database(dbPath, {readonly: true})`, incrementing `openCount` only after `new Database` succeeds).
   - `onOpenedReader(readerDb)` attaches `readerDb` to `viewRecord` and registers `POLICY_DOMAIN.QUERY_READ_VIEW` synchronously (zero awaits or callbacks between idle unregister and active register).
   - Exact `onSnapshotStage` protocol preserved: `after_open` -> `BEGIN DEFERRED` + `SELECT count(*) AS c FROM sqlite_master` (pins a fresh WAL snapshot!) -> `after_pin` -> `readPinnedSnapshotMetadata` (via `sqliteConnectionState`) -> `after_watermark`.
   - `assertOpenedViewHealthyAndBounded` validates custody health and byte budgets (reusing the turn-local `walBytes` map only when `!options.onSnapshotStage`; when `onSnapshotStage` is set, re-stats `-wal` live and rejects with `READ_VIEW_UNAVAILABLE` + hard close if WAL grew over budget mid-open).
   - On page reads (`resolveActiveViewForPage`), `limits.nowProvider()` is sampled once, passed to `assertHealthyReadView(view, request, nowMs)`, assigned to `view.lastReadAtMs`, and passed to `maybeReapOtherViewsOnRead(nowMs, view.readViewId)` (excluding the active `view.readViewId` from reaping), followed by verifying `activeViews.get(view.readViewId) === view` and `assertViewActive(view)`.
2. **Release path (`CLOSE_MODE_RELEASE`)**:
   - Pooling applies ONLY when `mode === CLOSE_MODE_RELEASE && customCloseReader === null && !isShutdown && view.readerDb && view.incarnation?.dbPath && view.custodyState === CUSTODY_STATE.ACTIVE && readerPool.canPool()` and current incarnation matches `view.incarnation` and is admissible.
   - `readerPool.returnIdleReader`: executes `ROLLBACK` via `sqliteConnectionState(readerDb).statement('ROLLBACK').run()`, asserts `readerDb.open === true && readerDb.inTransaction === false`, ensures bounded capacity (`idleEntries.size + unclosedEntries.size < maxIdleReaders` via retry + LRU eviction), registers `POLICY_DOMAIN.IDLE_POOLED_QUERY_READER` with `readerDb` and exact `closeIdleEntry` callback BEFORE `closeAndSettleView` unregisters `QUERY_READ_VIEW` (zero custody gap!), inserts into `idleEntries`/`byIncarnation`, and arms the unref'd TTL timer if not already armed.
   - If `ROLLBACK` throws, `inTransaction` remains true, capacity cannot be freed (all slots held by unclosed failed handles), or custody registration throws: `returnIdleReader` returns a non-`POOLED` typed outcome and `closeAndSettleView` falls through to hard `closeReaderHandle` + `recordCloseFailure` on failure.
3. **Invalidate / Error / Expiry / Shutdown / `customCloseReader` path**:
   - `CLOSE_MODE_INVALIDATE` (including `assertHealthyReadView` expiry, `reapActiveViews`, version/incarnation mismatch, opening failures, explicit `invalidateReadView`, and `manager.shutdown()`) and any manager with `customCloseReader !== null` NEVER pool: they always execute hard `ROLLBACK` + `readerDb.close()` through `closeReaderHandle`.

### Item 5: Absent Versus Unavailable

- No silent fallback reads, no `catch` returning bare literals/null, no dual-source handle lookup.
- `hasBlockingWalTruncateReaders(dbPath)` inspects `entry.readerDb` exclusively for `IDLE_POOLED_QUERY_READER` (returning `true` fail-closed if `!entry.readerDb || entry.readerDb.inTransaction !== false`), `entry.incarnation?.dbInstance` for `PERSISTED_TERM_READER`, and `true` unconditionally for `QUERY_READ_VIEW`, `CDC_IMAGE`, and `CUSTODY_STATE.CLOSING_FAILED`.
- `closeIdleEntry` failure marks `CUSTODY_STATE.CLOSING_FAILED` via `markCustodyCloseFailed` / `recordUnclosedReaderCustody`, moves the entry out of `idleEntries`/`byIncarnation` into `unclosedEntries`, returns `false` so `endStorageIncarnationCustody` returns `{ok: false, outcome: RETAINED_READ_VIEW_CLOSE_FAILED}`, `inspectDbPath` reports `hasLiveOrUnclosedReaders: true`, and `hasBlockingWalTruncateReaders` returns `true`.

### Item 6: Durable Commit

- Read-only handles perform zero durable writes and introduce no new durable store.
- Every active `QUERY_READ_VIEW` pins its WAL snapshot with `BEGIN DEFERRED` + `SELECT count(*) AS c FROM sqlite_master` and reads `schemaVersion`, `snapshotAppliedIndex`, and `snapshotTerm` inside that pinned transaction.
- Clean `ROLLBACK` releases the SQLite WAL read-mark in `-shm` before entering `IDLE_POOLED_QUERY_READER`, enabling `wal_checkpoint(TRUNCATE)` to truncate `-wal` to `0` bytes (`busy === 0`) while active `QUERY_READ_VIEW` handles keep `TRUNCATE` blocked (`busy === 1`).

### Item 7: Retained Obligations

- **Active / opening / unclosed views**: unchanged manager maps (`activeViews`, `openingViews`, `unclosedViews`), bounded by `maxRetainedViews`, `maxRetainedBytes`, `maxRetainedWalBytes`, `maxViewAgeMs`, `maxIdleMs`, `deadlineMs`.
- **Idle / unclosed pooled readers**: owned per manager by `createShardReadViewReaderPool`, bounded by `idleEntries.size + unclosedEntries.size <= maxIdleReaders` (default `32`) and `idleReaderTtlMs` (default `60000` ms).
- **Prepared statements**: owned per `readerDb` by `sqliteConnectionState` (`boundedStatement` cap `64` for dynamic keyset page queries), automatically cleared when `readerDb.close()` transitions `readerDb.open` to `false`.

### Item 8: Canonical Wake and Cleanup

- **Single-page reaper deferral**: `executeLocalShardPageRead` passes `deferReaper: true` when `!pageRequest.readViewId && pageRequest.releaseOnFinalPage !== false`. Its `finally` block calls `mgr.armReaperIfRetained()`, which arms the `setInterval` reaper only if `activeViews.size > 0 || unclosedViews.size > 0 || openingViews.size > 0 || readerPool.stats().unclosedCount > 0`. Single-page reads that release synchronously create zero `setInterval` timers.
- **Idle TTL sweep**: One unref'd `setTimeout` per pool armed when `idleEntries.size` becomes non-empty; not torn down/re-armed on every hot-path pop/return; on fire, evicts expired/inadmissible entries, reschedules for the earliest remaining entry's deadline if any remain, or goes dormant when empty; cleared unconditionally on `shutdown()`.
- **Custody-driven synchronous cleanup**: `inspectDbPath(dbPath)` (called by `removeReplicaStorageArtifacts` and `assertStorageArtifactsUnlinkSafe` / `requestSnapshotInstall`) and `endStorageIncarnationCustody(target, reason)` (called by `PartitionService.shutdown` and `SQLiteStore.close`) synchronously invoke `closeIdleEntry` on every matching `IDLE_POOLED_QUERY_READER`.
- **Manager shutdown**: `manager.shutdown()` stops the reaper interval, hard-closes all active/unclosed/opening views, cancels the pool TTL timer, closes and drains all idle and unclosed pooled readers, and surfaces any close failure in `failedIds` with `ok: false`.

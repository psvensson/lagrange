# Transition Record — A6: Raft Durability and Scheduling Census (Instrument Stage)

- **Quest:** `scenario-a-raft-durability-and-scheduling-efficiency` (A6)
- **Epic:** `scenario-a-sustained-throughput-and-latency`
- **Base commit:** `30842fd826ac7b8dd9d3f21918e2fe87cda6e233`
- **Branch / Worktree:** `work/scenario-a-a6-raft-census-20261201` (`/mnt/data/peter/projects/.worktrees/scenario-a-a6-raft-census-20261201`)
- **Stage:** Instrument stage ONLY (measurement before any optimization)

## 1. Verified Causal Unit (Source Inspection at `30842fd82`)

All claims from the read-only investigation were verified directly against source at `30842fd82`:

1. **Already implemented (do NOT rebuild):**
   - Busy-only per-group proposal batching (`drainQueuedProposalBatch` / `finishBatchedPropose`, `src/raft/raft-rs-runtime-owner.js:2033-2041, 1797-1817`).
   - Shared-clock fair inbound drain (`SHARED_CLOCK_DRAINS`, `src/raft/raft-rs-inbound-timer-custody.js:152-217`, 32 groups / 64 steps / 16 ms pass bounds, `MAX_SCHEDULED_INBOUND_DRAIN_BATCH = 32`).
   - Single SQLite transaction and at most one FULL fsync per storage-bearing Ready (`persistReady` -> `commitDurably`, `src/raft/raft-rs-durable-store.js:165-181, 459-477`) with synced-before-send ordering (`processReadyCycle` -> `finishReady`, `src/raft/raft-rs-runtime-owner.js:1287, 1197-1206`).
   - Per-group SQLite database (`<dataDir>/partitions/<partitionId>/<replicaId>.db`), single-transaction apply+ConfState+applied_index (`applyCommittedEntrySliceTransaction`, `src/raft/raft-rs-application-transaction-owner.js:152-182`).
2. **Genuine defect / causal gap (verified missing by grep and red witness):**
   - `RaftRsDurableStore.prototype.getDurableSyncStats()` (`src/raft/raft-rs-durable-store.js:441-450`) has **zero production consumers** (only unit tests and two `scripts/checks/scenario-a-*-guard.js` checks call it).
   - `persistReady` has **no watchdog sync section** (`raft_ready_persist` is absent from `src/diagnostics/raft-churn-sync-sections.js` and `event-loop-gap-watchdog.js`).
   - There is **no host-level production Raft durability & scheduling census** anywhere in `src/`. Missing measurements:
     - Storage-bearing synced vs storage-bearing unsynced (commit-only) vs empty (no-storage) vs snapshot-bearing Ready counts, plus leader/follower/candidate/unknown role breakdown.
     - Host-wide FULL fsync commits (both `persistReady` and non-Ready `commitDurably` calls such as opening bootstrap / reseed hold / retirement), failures, total/max sync ms, sync duration histogram, entries per synced Ready histogram, multi-entry Ready counts.
     - Proposal batching occupancy (direct single-proposal turns vs `finishBatchedPropose` batched turns, `extraBatch.length`, max batch size, batch-size histogram).
     - Inbound drain queued depth at drain start (count, sum, max, histogram), stepped envelopes, and Readies drained per inbound envelope.
     - Apply-slice SQLite transaction count, applied entry count, wall time, `putCommitIndex` write count, and explicit `wal_checkpoint(TRUNCATE)` count/time/pages.
3. **Explicit exclusions (out of scope for this stage):**
   - No inbound Ready coalescing (depends on local-log guard transition; explicitly deferred until physical 3-host lab census proves inbound queued depth > 1 and material fsync share).
   - No cross-group group commit (ruled out: no lawful common storage owner; breaks single-transaction apply+ConfState invariant).
   - No off-main-thread persistence, no PRAGMA relaxation, no scheduling or ordering changes, no edits to `src/diagnostics/transaction-telemetry-collection.js`.

## 2. Canonical Diagnostics Owner Choice

Evaluated existing host diagnostics surfaces:

- `GET /api/admin/diagnostics/transactions` (`src/diagnostics/transaction-telemetry-collection.js` + `src/admin/admin-transaction-telemetry-answer.js`): owned by A1 / `transaction-path-telemetry-export`; validator enforces exact two sections `{coordinator, delivery}`. Must NOT be edited here.
- `GET /api/admin/diagnostics/services` (`src/entrypoint-runtime-admin-composition.js:122-154` -> `ResourceDiagnosticsSampler` in `src/diagnostics/resource-diagnostics-sampler.js` -> `ADMIN_WEBSOCKET_DIAGNOSTICS_ROUTE_METHODS.handleServiceDiagnostics`):
  - **Already** the canonical host-level process & subsystem runtime diagnostics owner.
  - `ResourceDiagnosticsSampler.collectComponentStats()` (`src/diagnostics/resource-diagnostics-sampler.js:515-545`) already gathers process-wide singleton subsystem stats (`logging`, `logsTable`) alongside owner component stats and exposes them under `diagnostics.resources.latest.components`.
  - **Already** polled before and after every trial window by the warm-cluster research harness (`test/distributed/harness/raw-observation-transaction-telemetry.js:34, 232`, `SERVICE_DIAGNOSTICS_ADMIN_PATH = '/api/admin/diagnostics/services'`).
- `src/diagnostics/raft-churn-sync-sections.js` + `src/diagnostics/event-loop-gap-watchdog.js`:
  - **Already** owns Raft synchronous-section constants (`RAFT_FOLLOWER_COMMIT_APPLY_SLICE = 'raft_follower_commit_apply_slice'`) and attributes main-thread sync sections to event-loop gaps.

**Chosen lawful owners:**
1. **New pure host census module:** `src/diagnostics/raft-durability-census.js` — single owner of the bounded host-level Raft durability & scheduling counters, fixed-size histograms, snapshot schema, and window-diff helper.
2. **Admin / research export surface:** `ResourceDiagnosticsSampler.collectComponentStats()` (`src/diagnostics/resource-diagnostics-sampler.js`) exports `stats.raftDurability = readRaftDurabilityCensusSnapshot()` under `GET /api/admin/diagnostics/services` (`diagnostics.resources.latest.components.raftDurability`).
3. **Watchdog sync section:** `RAFT_CHURN_SYNC_SECTION.RAFT_READY_PERSIST = 'raft_ready_persist'` and `trackRaftReadyPersist(fn)` in `src/diagnostics/raft-churn-sync-sections.js`, injected into `createRuntimeDispatcher` via `src/raft/raft-rs-operation-port.js` (`runPersistReady: trackRaftReadyPersist`), mirroring the existing `runApplySlice: runRaftApplySlice` restore-path fence pattern.

## 3. Contract-First Transition Record Checklist

### 3.1 Producer and consumer symbols
- **Census owner (`src/diagnostics/raft-durability-census.js`):**
  - Exported constants (kept minimal to respect `check-unused-exports.js` zero-headroom ratchet; unconsumed bounds/schema constants stay module-private): `RAFT_DURABILITY_CENSUS_DIFF_STATE = Object.freeze({COMPARABLE: 'COMPARABLE', INCOMPARABLE: 'INCOMPARABLE'})`.
  - Module-private fixed histogram bounds: 23-bucket base-2 microsecond duration histogram (`2^4..2^25` us + overflow, matching `telemetry-histogram.js`), 9-bucket entries-per-synced-Ready histogram (`[0, 1, 2, 4, 8, 16, 32, 64]` + overflow), and 8-bucket proposal-batch / inbound-queue-depth histogram (`[1, 2, 4, 8, 16, 32, 64]` + overflow).
  - Exported recorders (O(1), synchronous, zero-allocation; all durations measured with `performance.now()` rather than 1 ms `Date.now()`):
    - `recordRaftSyncedCommit(durationMs, committed)` — called from `commitDurably` (`src/raft/raft-rs-durable-store.js`) across BOTH branches (`level >= FULL_LEVEL` and `level < FULL_LEVEL`, plus nested-transaction refusal).
    - `recordRaftPersistReady({raftState, storageBearing, synced, snapshot, entriesCount, syncDurationMs})` — called from `RaftRsDurableStore.prototype.persistReady(groupId, ready)` (`src/raft/raft-rs-durable-store.js`), preserving the exact 2-argument `persistReady(groupId, ready)` contract required by `durable-commit-observer.js`. `runPersistReady` (default `DIRECT_RUN_PERSIST_READY = (fn) => fn()`) and `readRaftState` (default `ABSENT_RAFT_STATE = () => undefined`, wired in `createRuntimeDispatcher` to `() => group.lastStatus?.raftState`) are injected via `new RaftRsDurableStore(db, {clock, runPersistReady, readRaftState})`.
    - `recordRaftCommitIndexWrite()` — called from `RaftRsDurableStore.prototype.putCommitIndex` (`src/raft/raft-rs-durable-store.js`).
    - `recordRaftProposalBatch(batchSize)` — called from `settlePrimitiveInvocation` (`src/raft/raft-rs-runtime-owner.js`), explicitly gated on `command.type === PROPOSE_COMMAND`, for both single-proposal (`batchSize = 1`) and `finishBatchedPropose` (`batchSize = 1 + extraBatch.length`) turns.
    - `recordRaftInboundDrainTurn(queuedDepth)` — called once at the single non-recursive call site in `perform()` (`src/raft/raft-rs-runtime-owner.js`) when `initialQueueLength > 0` (preventing async-recursion double-counting in `drainInbound`).
    - `recordRaftInboundEnvelopeStepped()` — called in `stepOneInbound` (`src/raft/raft-rs-runtime-owner.js`) when an envelope enters `invokeCoreAt(..., 'step', ...)`.
    - `recordRaftInboundReady()` — called in `processReadyCycle` (`src/raft/raft-rs-runtime-owner.js`) when `drainState?.inbound === true` and `take_ready` succeeds (zero added branches in `drainReady`).
    - `recordRaftApplySlice(entryCount, durationMs)` — called in `applyEntrySliceDurablyOrFailure` (`src/raft/raft-rs-runtime-owner.js`) using `performance.now()` when `applyCommittedEntrySliceTransaction` completes.
    - `recordRaftGroupOpened()` / `recordRaftGroupClosed()` — called on `groups.set(...)` and via `removeRegisteredGroup(group)` at all three `groups.delete(...)` sites (`src/raft/raft-rs-runtime-owner.js:660, 713, 2094`).
    - `recordRaftWalCheckpoint({durationMs, busyPages, logPages, checkpointedPages})` — called around `service.db.pragma(WAL_CHECKPOINT_TRUNCATE_PRAGMA)` in `runServiceLogCompaction` (`src/partition/partition-snapshot-cadence.js:489`), normalizing `const row = Array.isArray(rows) ? rows[0] : rows;` and timing with `performance.now()`.
  - Exported readers:
    - `readRaftDurabilityCensusSnapshot()` — pure, non-mutating, synchronous snapshot of all host counters and histograms.
    - `diffRaftDurabilityCensusSnapshots(later, earlier)` — computes window delta of cumulative monotonic counters and histograms only (lifetime maxima `sync.maxMs`, `proposals.maxBatchSize`, `inbound.maxQueuedDepth`, `applySlices.maxMs`, `walCheckpoints.maxMs` are intentionally omitted rather than subtracted; window distribution bounds come from the diffed histograms; `groups` reports `{activeCountStart, activeCountEnd, openedTotal, closedTotal}`), or typed `{state: 'INCOMPARABLE', reason}`.
- **Sync-section owner (`src/diagnostics/raft-churn-sync-sections.js`):**
  - Adds `RAFT_CHURN_SYNC_SECTION.RAFT_READY_PERSIST = 'raft_ready_persist'` and `trackRaftReadyPersist(fn)`.
- **Operation-port injection (`src/raft/raft-rs-operation-port.js`):**
  - Imports `trackRaftReadyPersist` from `../diagnostics/raft-churn-sync-sections.js` and passes `runPersistReady: trackRaftReadyPersist` into `createRuntimeDispatcher(dispatcherOptions)`.
- **Export consumer (`src/diagnostics/resource-diagnostics-sampler.js`):**
  - Imports `readRaftDurabilityCensusSnapshot` from `./raft-durability-census.js` and publishes `stats.raftDurability = readRaftDurabilityCensusSnapshot()` in `collectComponentStats()`.
  - Served to operators and the research harness via existing `GET /api/admin/diagnostics/services` (`ADMIN_WEBSOCKET_DIAGNOSTICS_ROUTE_METHODS.handleServiceDiagnostics`).

### 3.2 Owner-defined shape
`readRaftDurabilityCensusSnapshot()` returns one fixed-key, bounded object (zero dynamic maps, zero per-group or per-transaction arrays):

```js
{
  schemaVersion: 1,
  censusEpoch: 1, // positive integer, constant per process lifetime
  availability: {state: 'measured'},
  groups: {
    activeCount, // exact live registered raft-rs groups (openedTotal - closedTotal)
    openedTotal,
    closedTotal,
  },
  readies: {
    totalCount,           // syncedCommitCount + unsyncedStorageCount + emptyCount
    syncedCommitCount,    // storage-bearing Readies committed at FULL
    unsyncedStorageCount, // storage-bearing Readies committed at NORMAL (mustSync === false)
    emptyCount,           // no-storage Readies (opened no SQLite tx)
    snapshotCount,        // Readies carrying a snapshot
  },
  sync: {
    commitCount,          // ALL commitDurably FULL commits (synced Readies + bootstrap/lifecycle)
    failureCount,         // failed commitDurably calls
    totalMs,
    maxMs,
    batchedEntryCount,    // entries persisted across synced Readies
    multiEntryReadyCount, // synced Readies with entries.length > 1
    durationHistogram: {count, sumMs, bucketCounts: [/* 23 numbers */]},
    entriesPerSyncedReadyHistogram: {count, sum: entriesSum, bucketCounts: [/* 9 numbers */]},
  },
  byRole: {
    leader:    {readyTotalCount, readySyncedCommitCount, readyUnsyncedStorageCount, readyEmptyCount, batchedEntryCount, multiEntryReadyCount, totalSyncMs},
    follower:  {readyTotalCount, readySyncedCommitCount, readyUnsyncedStorageCount, readyEmptyCount, batchedEntryCount, multiEntryReadyCount, totalSyncMs},
    candidate: {readyTotalCount, readySyncedCommitCount, readyUnsyncedStorageCount, readyEmptyCount, batchedEntryCount, multiEntryReadyCount, totalSyncMs},
    unknown:   {readyTotalCount, readySyncedCommitCount, readyUnsyncedStorageCount, readyEmptyCount, batchedEntryCount, multiEntryReadyCount, totalSyncMs},
  },
  proposals: {
    turnCount,           // all PROPOSE_COMMAND turns (single + batched)
    batchedTurnCount,    // turns with extraBatch.length > 0 (finishBatchedPropose)
    submittedCount,      // total proposals across all proposal turns
    extraBatchedCount,   // sum(extraBatch.length)
    maxBatchSize,
    batchSizeHistogram: {count, sum: submittedCount, bucketCounts: [/* 8 numbers */]},
  },
  inbound: {
    drainTurnCount,        // non-empty drainInbound passes
    envelopesSteppedCount, // envelopes stepped into core
    readiesDrainedCount,   // Readies taken during stepOneInbound -> drainReady
    queuedDepthSum,
    maxQueuedDepth,
    queuedDepthHistogram: {count, sum: queuedDepthSum, bucketCounts: [/* 8 numbers */]},
  },
  applySlices: {
    txCount,
    entryCount,
    totalMs,
    maxMs,
  },
  commitIndexWrites: {
    count,
  },
  walCheckpoints: {
    count,
    totalMs,
    maxMs,
    busyPages,
    logPages,
    checkpointedPages,
  },
}
```

### 3.3 Identity and generation
- `censusEpoch` is a process-lifetime monotonic positive integer (`1` in a process) paired with `schemaVersion: 1`; callers comparing snapshots across nodes or restarts must also bind `nodeId` and `bootIncarnation` (as `raw-observation-transaction-telemetry.js` already does).
- No group `runtimeGeneration`, `lifecycleIncarnation`, or `membershipGenerationIndex` semantics are altered. `group.lastStatus?.raftState` (via injected `readRaftState`) and `ready.softState?.raftState` are mapped passively via a frozen lookup table (`0 -> follower`, `1 -> candidate`, `2 -> leader`, `3 (pre-candidate) -> candidate`, otherwise `unknown`) solely to bucket `byRole`.

## 3.9 Design Review Approval (`subagent:c5af7172-709e-4cf9-8144-03812bae2cd9`)
Independent design review returned `APPROVE_WITH_MODIFICATIONS`. All 5 required modifications are incorporated into §3.1, §3.3, §5, and the Phase 2 implementation:
1. Preserved exact 2-argument `persistReady(groupId, ready)` contract via constructor-injected `runPersistReady` and `readRaftState`.
2. Used `performance.now()` for all census durations (`commitDurably`, `persistReady`, `applySlices`, `walCheckpoints`) and wrapped both `commitDurably` branches (`level >= FULL_LEVEL` and `level < FULL_LEVEL`).
3. Recorded `recordRaftInboundDrainTurn` once in `perform()` (preventing async-recursion double-counting) and explicitly gated `recordRaftProposalBatch` on `command.type === PROPOSE_COMMAND`.
4. Mapped `raftState` `3` (`pre-candidate`) -> `candidate` via frozen lookup table without `state_read_defaults`, omitted lifetime maxima from `diffRaftDurabilityCensusSnapshots`, and normalized `Array.isArray(rows) ? rows[0] : rows` for `wal_checkpoint(TRUNCATE)`.
5. Pre-empted static ratchets (zero relative imports / zero `Map`/`Set` / bottom `export {}` / private unconsumed constants / `<= 800` and `<= 2323` line limits / zero branches added to `drainReady`) and added `diffRaftDurabilityCensusSnapshots` positive and negative controls.

### 3.4 Ordering
- **Synced-before-send invariant preserved verbatim:** `persistReady` runs `commitDurably` inside `runPersistReady` (when storage-bearing), records Ready counters after the SQLite transaction commits, and returns before `persist_ready` and `sendMessages`.
- **`commitDurably` restoration order preserved verbatim:** `PRAGMA synchronous` is still raised before `BEGIN` and restored in `finally`; host sync counter recording happens inside `finally` after restoration and never throws.
- **No reset on read:** counters are strictly monotonic; concurrent readers (`ResourceDiagnosticsSampler`, admin requests, research harness) take independent snapshots and subtract them without perturbing one another.
- **Exclusive watchdog nesting:** `raft_ready_persist` is strictly synchronous around the storage-bearing SQLite transaction in `persistReady`; `trackSyncSection` uses `try/finally` and propagates return values and thrown errors unchanged.

### 3.5 Absent versus unavailable
- When the census module is composed on a node that has opened zero Raft groups, `availability: {state: 'measured'}` with `groups: {activeCount: 0, openedTotal: 0, closedTotal: 0}` honestly reports zero observed groups (not unavailable).
- If `GET /api/admin/diagnostics/services` has no `serviceDiagnosticsProvider`, `handleServiceDiagnostics` continues returning `503 SERVICE_UNAVAILABLE`.
- `diffRaftDurabilityCensusSnapshots(later, earlier)` refuses mismatched `schemaVersion`, mismatched `censusEpoch`, non-object inputs, or any regressed monotonic counter with `{state: 'INCOMPARABLE', reason}` — zero silent defaults or negative counts.
- **SQLite automatic WAL checkpoints (`wal_autocheckpoint`):** SQLite executes autocheckpoints synchronously inside `COMMIT` with no `better-sqlite3` callback; their wall duration is captured inside `sync.totalMs` / `raft_ready_persist` (or `raft_follower_commit_apply_slice`), while explicit `wal_checkpoint(TRUNCATE)` calls in `partition-snapshot-cadence.js` are counted directly in `walCheckpoints`.

### 3.6 Durable commit
- **Not applicable (no new durable state store or persistence point).** All census state is volatile in-memory counters; no owner decision, scheduler, budget, retry, or recovery path reads it. Every existing durable commit point (`commitDurably`, `applyCommittedEntrySliceTransaction`, `putCommitIndex`) is unchanged.

### 3.7 Retained obligations
- Zero retained per-group, per-proposal, or per-transaction objects; memory is strictly O(1) fixed-size counters and typed arrays.
- Closing a group decrements `groups.activeCount` and increments `groups.closedTotal` via `removeRegisteredGroup` at every `groups.delete` site (`raft-rs-runtime-owner.js:660, 713, 2094`), while retaining all cumulative counters monotonically.
- A failed synced transaction increments `sync.failureCount` (without incrementing `sync.commitCount` or `readies.syncedCommitCount`), rolls back SQLite, and restores `PRAGMA synchronous`.

### 3.8 Canonical wake and cleanup
- **Not applicable (zero timers, zero background sweeps, zero open handles, zero cleanup debt).** `readRaftDurabilityCensusSnapshot()` performs no I/O and no awaits.

## 4. A1 Interface Handshake Proposal (Without Editing `transaction-telemetry-collection.js`)

`src/diagnostics/transaction-telemetry-collection.js` is owned by A1 (`transaction-path-telemetry-export`) and enforces an exact two-section set `{coordinator, delivery}`; A6 does **not** edit it.

Proposed two-step handshake with A1:
1. **Immediate zero-breaking consumption via existing `GET /api/admin/diagnostics/services`:**
   - `test/distributed/harness/raw-observation-transaction-telemetry.js` already polls `GET /api/admin/diagnostics/services` on every `lagrange-node` before and after each trial window (`fetchNodeResourceDiagnostics`).
   - A1's harness can read `diagnostics.resources.latest.components.raftDurability` from those same pre/post responses and diff them with `diffRaftDurabilityCensusSnapshots(post, pre)` to compute per-committed-tx Raft synced commits, sync ms, entries/synced Ready, proposal batch occupancy, inbound queue depth, apply-slice tx/ms, and WAL checkpoints — alongside `event-loop-gap-watchdog` `raft_ready_persist` + `raft_follower_commit_apply_slice` vs ELU/main-thread CPU.
2. **Optional future `GET /api/admin/diagnostics/transactions` section (A1-owned):**
   - If A1 later performs its own contract transition to add a `raft` section to `TRANSACTION_TELEMETRY_SECTION`, `src/diagnostics/raft-durability-census.js` already exposes the exact side-effect-free producer functions (`readRaftDurabilityCensusSnapshot`, `diffRaftDurabilityCensusSnapshots`) with compatible 23-bucket base-2 microsecond histogram bounds (`SYNC_DURATION_HISTOGRAM_UPPER_BOUNDS_US`), requiring zero duplicate counters.

## 5. Restore-Path Fence, File-Size Ratchet, and Scenario B Overhead

1. **Restore-path import-closure fence (`test/raft/raft-rs-backend/restart-from-durable-record.test.js`):**
   - `restart-from-durable-record.test.js` parses the transitive static import closure of `src/raft/raft-rs-runtime-owner.js` and `src/raft/raft-rs-durable-store.js` and rejects any module whose basename matches `/cache|service|system[-_]?table|registry|metadata/iu`.
   - `src/diagnostics/event-loop-gap-watchdog.js` imports `src/logging/logging-service.js` (matches `service`), and `src/diagnostics/telemetry-histogram.js` imports `event-loop-gap-watchdog.js`.
   - Therefore:
     - `src/diagnostics/raft-durability-census.js` has **zero** imports from `event-loop-gap-watchdog.js`, `telemetry-histogram.js`, `logging-service.js`, or any cache/service/registry/metadata module (only pure JS + `node:perf_hooks` if needed, or clock argument).
     - `trackRaftReadyPersist` is injected from `src/raft/raft-rs-operation-port.js` (outside the restore-path closure, exactly like `runApplySlice: runRaftApplySlice`).
2. **File-size ratchet (`scripts/checks/file-size-change-ratchet.js`):**
   - `src/raft/raft-rs-durable-store.js` is currently 799 lines (threshold 800): edits will keep it strictly `<= 800` lines.
   - `src/raft/raft-rs-runtime-owner.js` is currently 2323 lines (inherited oversized): edits will keep it strictly `<= 2323` lines.
   - `src/raft/raft-rs-operation-port.js` is currently 786 lines (threshold 800): +2 lines -> 788 lines (`<= 800`).
3. **Navigability audit (`scripts/check-guideline-navigability.js`):**
   - Zero module-scope `Map`/`WeakMap`/`Set`/`WeakSet` in `src/diagnostics/raft-durability-census.js` (avoids `identity_keyed_module_state`).
   - Default `runPersistReady = DIRECT_RUN_PERSIST_READY` (avoids `typeof_dual_paths` and `owner_port_feature_detection`).
   - Explicit role lookup helper without `||`/`??` default on a state field (avoids `state_read_defaults`).
4. **Scenario B shared-thread overhead:**
   - Scenario B (`src/wasm-service/wasm-service-consensus-port.js`, `src/message-group/message-group-service-state.js`) shares `createRaftRsOperationPort`, `raft-rs-runtime-owner.js`, `raft-rs-durable-store.js`, and the main thread.
   - All census recorders are synchronous O(1) numeric increments + `Math.clz32` into pre-allocated `Float64Array` buckets (zero heap allocation per event). `trackRaftReadyPersist` runs only around storage-bearing SQLite transactions (not empty Readies), adding ~50-100 ns against 50 µs - 10 ms SQLite WAL writes/fsyncs (< 0.2% of persist time). No scheduling, timer, or admission behavior changes. Exact measured overhead will be reported in Phase 2.

## 6. Superseded Test Expectations (R09)

- **None.** No existing sealed Quest acceptance or test expectation is weakened or superseded.
- Existing `RaftRsDurableStore.prototype.getDurableSyncStats()` preserves its exact 6-field shape (`batchedEntryCount`, `maxSyncMs`, `multiEntryReadyCount`, `syncCommitCount`, `syncFailureCount`, `totalSyncMs`).
- Existing `RAFT_CHURN_SYNC_SECTION` tests (`test/diagnostics/raft-churn-sync-section-attribution.test.js`) assert `names.length >= 4`, snake_case, and distinct names; adding `RAFT_READY_PERSIST: 'raft_ready_persist'` satisfies all assertions unmodified.
- `ResourceDiagnosticsSampler` adds ~55 bounded numeric leaf signals (well under `MAX_SIGNAL_COUNT = 2048` and `MAX_FLATTEN_DEPTH = 4`).

## 7. Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| Breaking `restart-from-durable-record.test.js` restore-path import fence | Keep `raft-durability-census.js` free of watchdog/logging/service imports; inject `runPersistReady` from `raft-rs-operation-port.js`. Verified by `native-restart-and-foreground-progress` receipt. |
| Growing `raft-rs-durable-store.js` (>800) or `raft-rs-runtime-owner.js` (>2323) | Keep all census state/helpers in `src/diagnostics/raft-durability-census.js`; verify `npm run audit:file-size` in Phase 2. |
| Double-counting synced commits between `commitDurably` and `store.transaction` | Record host `sync.*` ONLY in `commitDurably`; record `readies.*` / `byRole.*` ONLY in `persistReady`; store-local `getDurableSyncStats()` remains store-local. Verified 1-for-1 against `durable-commit-observer`. |
| Shared file `src/diagnostics/raft-churn-sync-sections.js` (owned jointly with Formation) | Additive-only change: one constant (`RAFT_READY_PERSIST`) + one 6-line wrapper (`trackRaftReadyPersist`). Existing formation sections and `raft-formation-attribution.js` are untouched. |
| `groups.activeCount` drift on failed open or runtime replacement | Use one helper `removeRegisteredGroup(group)` at all 3 `groups.delete` sites (`660`, `713`, `2094`). |
| Lab measurement receipt prematurely claimed green | `measured-batching-or-scheduling-reduction` remains an honest failing `--not-yet-measured` receipt in the harness until physical 3-host lab Scenario A census evidence is retained. |

## 8. Proposed Writable Path List

Production & diagnostics source:
- `src/diagnostics/raft-durability-census.js` (new)
- `src/diagnostics/raft-churn-sync-sections.js`
- `src/diagnostics/resource-diagnostics-sampler.js`
- `src/raft/raft-rs-durable-store.js`
- `src/raft/raft-rs-runtime-owner.js` (aggregation hooks only)
- `src/raft/raft-rs-operation-port.js` (`runPersistReady` injection only)
- `src/partition/partition-snapshot-cadence.js` (4-line explicit WAL checkpoint census hook)

Witness, harness, and Quest record:
- `test/raft/raft-rs-backend/raft-durability-census.test.js` (new)
- `scripts/quest-evidence/scenario-a-raft-durability-and-scheduling-efficiency.js` (new)
- `solve/quests/scenario-a-raft-durability-and-scheduling-efficiency/`

Generated manifests (to refresh in Phase 2 / integration via existing generators):
- `src/diagnostics/INDEX.md` (`npm run generate:source-owner-index`)
- `test/shards/primary-classes.json` (`node scripts/generate-test-primary-classes.js`)
- `test/shards/resource-classes.json` (`node scripts/generate-test-resource-classes.js`)
- `test/shards/subsystem-classes.json` (`node scripts/generate-test-subsystem-classes.js`)

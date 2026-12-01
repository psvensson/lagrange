---
audience: evidence
recorded: 2026-12-01
quest: scenario-a-incremental-staging-validation
---

# Transition Record - `scenario-a-incremental-staging-validation` (A5S)

- **Quest**: `scenario-a-incremental-staging-validation` (Epic: `scenario-a-sustained-throughput-and-latency`)
- **Worktree / Base HEAD**: `/mnt/data/peter/projects/.worktrees/scenario-a-a5s-staging-20261201` (`work/scenario-a-a5s-staging-20261201`, HEAD `30842fd826ac7b8dd9d3f21918e2fe87cda6e233`)
- **Status**: Phase 2 implemented under approved design review (`subagent:532ba7c0-98df-48d2-9ae1-27fc153ea389`, verdict `APPROVE_WITH_MODIFICATIONS`: M1–M6 and Q1–Q3 applied)

## 1. Verified Causal Defect

Source inspection and measuring witnesses at `30842fd82` confirm both components of the A5S causal unit:

1. **Quadratic SQLite staging executions under interleaved disjoint commits**:
   - `canDirectValidateDisjoint` (`src/partition/partition-participant-transaction-staging.js:427-438`), `replayStagedOperations` (`canFastReplay`, `:368-371`), and `isSessionValidationCurrent` (`:638-644`) all require strict `generation === session.lastValidatedGeneration`.
   - Whenever any unrelated commit lands on the partition between statements of an active session, the partition write generation advances, forcing `validateOverReplay` with `canFastReplay = false`. Every prior staged operation re-executes through `runStaged` -> `runCommittedPartitionStatement` (full statement admission, `RETURNING *` capture via `.all()`, meta `SELECT`, and rowid-ceiling savepoint/check).
   - `executeReplayedSessionRead` (`staging.js:658-674`) never records `session.lastValidatedGeneration` or `session.lastValidatedSchemaVersion` after a successful replay, causing the immediately following write to replay every prior operation again even when no commit intervened.
   - Measured red baselines on `30842fd82` (N=10 composite-PK `stock` updates):
     - Interleaved disjoint autocommit between writes: **55** real SQLite UPDATE executions (`N(N+1)/2`, bound `<= 22`).
     - Interleaved disjoint participant commits between read+update pairs: **100** real SQLite UPDATE executions (`N^2`, bound `<= 22`).
     - Disjoint write immediately after a replayed own-row read (5 prior ops, no new commit): **6** real SQLite UPDATE executions (expected **1**).
     - Healthy controls verified on `30842fd82`: no-interleaving staging runs **10** (= N); PREPARE dry run runs **10** (= N); COMMIT apply runs **10** (= N).

2. **Inflated `fastReplayedOperations` counter**:
   - `validateDirectDisjointWrite` (`staging.js:421`) adds `session.operations.length` to `stats.fastReplayedOperations` even though only the new statement runs and **0** prior operations are replayed.
   - Measured red baseline on `30842fd82` (N=10 disjoint updates, zero interleaving): `deltaFastReplayed = 45` (`0 + 1 + ... + 9`) against `0` observed compiled `Statement.run` replay executions.
   - Closed-quest consumer `test/query/scenario-a-transaction-coordination-fast-path.test.js:252` passes solely because of this inflation (`txA` stages disjoint `k-a` and `k-shared` with zero compiled replays). All other consumers (`scenario-a-transaction-coordination-fast-path-guard.js:497`, `scenario-a-deep-stack-throughput-and-latency.test.js:440`, `scenario-a-deep-stack-throughput-and-latency-guard.js:542`, `partition-participant-durable-read-dependencies.test.js:831,877`) perform genuine same-row or own-row read replays and remain honest.

3. **Report-only A1 parse ledger (out of scope for A5S repair, recorded under R17)**:
   - On `30842fd82`, one N=10 disjoint stock-update transaction invokes `SQLParser.prototype.parse` **81** times for the identical `UPDATE stock ...` SQL string (`stageParses=21`, `prepareParses=30`, `applyParses=30`) because `parseSqlAstSafely` (`partition-write-footprint-contract.js:714-724`) has no memo and callers (`recordSessionStagedWriteClaims`, `extractOperationsRowKeyFootprint`, `inspectRetainedPreparedObligations`, lock checks) pass `sql` without a cached `ast`.

---

## 2. Contract-First Transition Record Checklist

### 2.1 Producer and consumer symbols
- **Session validation owner (producer)**: `src/partition/partition-participant-transaction-session.js`
  - Existing internal collaborators: `isRowKeyConcurrencyEnabled`, `isSessionSchemaCurrent`, `areIntermediateGenerationsScoped`, `COMMITTED_ROW_KEY_GENERATIONS`, `SCOPED_COMMIT_GENERATIONS`, `hasUnmodifiedRowKeySet`.
  - New strictly additive export: `canAdvanceSessionValidation(service, session, fromGen, toGen, currentSchemaVersion)`.
  - Internal helper extraction: `hasUnmodifiedRowKeySetSince(service, fromGen, rowKeys)` (existing `hasUnmodifiedRowKeySet` delegates to it with `session.generationBase`).
- **Staging owner (consumer & stats producer)**: `src/partition/partition-participant-transaction-staging.js`
  - Consumers of `canAdvanceSessionValidation`:
    - `canDirectValidateDisjoint(service, session, rowKeyCheck, validationState)`
    - `isSessionValidationCurrent(service, session, validationState)`
    - `replayStagedOperations(service, session, validationState)` (`canFastReplay`, approved under Q1)
  - Advancement of `session.lastValidatedGeneration` & `session.lastValidatedSchemaVersion`:
    - `appendValidatedOperationToSession` (existing)
    - `executeReplayedSessionRead` on successful replay+read (`failure === undefined`, threading `validationState` into `validateOverReplay`, approved under Q1/Q3)
    - `readInSession` after successful `STAT_DISJOINT_DIRECT_READS` ONLY (NEVER on `STAT_EMPTY_READ_DIRECT`, approved under Q3)
  - Stats surface (`getStagingReplayStats(service)` -> `PartitionService.getStagingReplayStats()`, approved under Q2):
    - Drops `stats.fastReplayedOperations += session.operations.length` at `staging.js:421`.
    - Increments `directStatementExecutions += 1` on **all** direct non-replay SQLite executions (`validateDirectDisjointWrite` and `executeDirectRead` for both `disjointDirectReads` and `emptyReadDirectExecutions`).
    - Increments `avoidedReplayOperations += session.operations.length` on both successful `validateDirectDisjointWrite` and successful `STAT_DISJOINT_DIRECT_READS` (not `STAT_EMPTY_READ_DIRECT`).
    - Keeps `fastReplayedOperations` strictly equal to actual `compiledStatement.run` replay executions.
- **Unaffected authoritative owners**:
  - `src/partition/partition-participant-transaction-request.js` (`sealSession`, `session.generationBase`, `validationTextOf`)
  - `src/partition/partition-participant-transaction-apply.js` (`dryRunCarriedOperations`, `canAdvanceCommittedValidationText`, `runCommittedOperations`)

### 2.2 Owner-defined shape
- `canAdvanceSessionValidation(service, session, fromGen = session?.lastValidatedGeneration, toGen, currentSchemaVersion = null) -> boolean`:
  - Returns `true` **only** when proof holds; returns `false` (forcing canonical full replay) on any missing/evicted/unscoped/conflicting/schema-changed condition.
- `getStagingReplayStats(service)` frozen-field shape (all non-negative integers):
  - `disjointDirectValidations`: count of successful direct disjoint write validations
  - `disjointDirectReads`: count of successful direct disjoint read executions
  - `emptyReadDirectExecutions`: count of direct reads with 0 staged operations
  - `directStatementExecutions`: count of actual new-statement SQLite executions inside `validateDirectDisjointWrite`
  - `avoidedReplayOperations`: count of logical prior staged operations avoided by direct disjoint write validation or direct disjoint read
  - `fastReplayedOperations`: count of actual `compiledStatement.run(...)` executions inside `replayOneStagedOperation`
  - `fullReplayedOperations`: count of actual `runStaged(...)` (`runCommittedPartitionStatement`) executions inside `replayOneStagedOperation`

### 2.3 Identity and generation
- **Two distinct generations are preserved without conflation**:
  - `session.generationBase`: the transaction's snapshot conflict base read at `BEGIN` (and carried into `PARTICIPANT_PREPARE` `validationText` unless explicitly rebased by `sealSession` / `prepareWaitingRowKeySessionForReevaluation`). **A5S never mutates `session.generationBase`.**
  - `session.lastValidatedGeneration` + `session.lastValidatedSchemaVersion`: volatile leader-local watermark recording the latest partition write generation and SQLite `PRAGMA schema_version` at which all `session.operations[0..k-1]` were proven valid against committed state.
- Routing/membership epochs (`transactionEpoch`, `originIndex`) are unchanged and remain owned by `request.js` and `apply.js`.

### 2.4 Ordering
- Monotonic local partition write generation `g` (`_partition_write_generation`) advances strictly on committed write apply inside the single SQLite apply transaction (`partition-service-entry-apply-base.js:307`, `partition-participant-transaction-apply.js:531`).
- Every scoped commit at generation `g` records `g` in `SCOPED_COMMIT_GENERATIONS` and maps every committed row key `rk -> g` in `COMMITTED_ROW_KEY_GENERATIONS`. Unscoped writes, DDL (`ALTER TABLE`), and control-plane system commits do **not** enter `SCOPED_COMMIT_GENERATIONS`.
- Predicate proof for advancing staging validation from `fromGen` to `toGen` (M1 + M2):
  1. Entry guard (M2): `!session || !Number.isSafeInteger(fromGen) || !Number.isSafeInteger(toGen) || toGen < fromGen` returns `false`.
  2. Schema currency: `isSessionSchemaCurrent(service, session)` holds (table `schemaVersion === session.schemaVersionBase`), and if `schemaVer !== null && session.lastValidatedSchemaVersion !== null`, `schemaVer === session.lastValidatedSchemaVersion`.
  3. Read-dependency base guard (M1): whenever `session.generationBase !== toGen`, if `session.hasUnscopedRead === true` return `false`; if `(session.readKeyCount ?? 0) > 0`, let `readBase = Number.isSafeInteger(session.generationBase) ? Math.min(fromGen, session.generationBase) : fromGen` and require `areIntermediateGenerationsScoped(service, readBase, toGen)` and `hasUnmodifiedRowKeySetSince(service, readBase, session.readRowKeys)` - even when `toGen === fromGen` after a prior replayed read advanced `lastValidatedGeneration` above `generationBase`.
  4. If `toGen === fromGen` (and read dependencies passed above), return `true`.
  5. Otherwise (`toGen > fromGen`): require `isRowKeyConcurrencyEnabled(service)`, `session.hasUnscopedWrite !== true`, `session.stagedLockClaims?.hasUnscopedWrite !== true`, `areIntermediateGenerationsScoped(service, fromGen, toGen)`, and `hasUnmodifiedRowKeySetSince(service, fromGen, ...)` for both `session.touchedRowKeys` and `session.stagedLockClaims?.rowKeys`.
- Note on newly staged write key: `stageWrite` calls `checkAndRecordSessionRowKey` before `validateAndCommitStagedOperation`, so the incoming write's row key is already in `session.touchedRowKeys`. Checking `session.touchedRowKeys` therefore conservatively forces full replay if the incoming row key itself was committed above `fromGen`, while allowing direct validation when intermediate commits touched only keys outside `session.touchedRowKeys ∪ stagedLockClaims.rowKeys ∪ readRowKeys`.
- **Consistent cut / durability authority**: staging validation is strictly a leader-local provisional check. Authoritative cross-operation serializability remains enforced on every replica by `canAdvanceCommittedValidationText` + `dryRunCarriedOperations` during `PARTICIPANT_PREPARE` and re-verified on `PARTICIPANT_DECISION(COMMIT)`.

### 2.5 Absent versus unavailable
- No silent fallback or guessed currency:
  - When `SCOPED_COMMIT_GENERATIONS` has evicted any generation in `(fromGen, toGen]` (> `MAX_RETAINED_COMMITTED_GENERATIONS = 1024`), or was cleared by `resetParticipantRowKeyHistory`, or `service.db` schema changed, or any footprint is unscoped, `canAdvanceSessionValidation` returns `false` and staging executes the single canonical full replay (`validateOverReplay` with `canFastReplay = false`).
  - Stale reads remain explicitly refused with `CODE.STALE_READ` (`sessionReadDependenciesCurrent` runs before direct validation in `validateAndCommitStagedOperation`), and replay divergence remains explicitly doomed with `CODE.REPLAY_DIVERGED`.

### 2.6 Durable commit
- **No durable schema, wire format, or commit point changes.** Staging remains volatile on the leader inside one synchronous `db.transaction(() => { ...; throw VALIDATION_COMPLETE; })()` that always rolls back.
- Durable commit points remain unchanged in `partition-participant-transaction-apply.js` (`PARTICIPANT_PREPARE` and `PARTICIPANT_DECISION` inside the single Raft application SQLite transaction).

### 2.7 Retained obligations
- Volatile staging sessions create no durable obligation.
- `session.stagedLockClaims`, `session.touchedRowKeys`, `session.readRowKeys`, `PREPARED_PARTICIPANT_ROW_KEYS`, and `REPLAY_BOUND` (`MAX_OPERATIONS = 256`, `MAX_BYTES = 1 MiB`) remain unchanged.
- Failed staging statements revert `rowKeyCheck` (`revertSessionRowKeyCheck`) and do not advance `lastValidatedGeneration` or `lastValidatedSchemaVersion`.
- `findMinActiveGenerationBase` continues to anchor history retention at `session.generationBase`. Note (M2 correction): `prepareWaitingRowKeySessionForReevaluation` (`staging.js:734`, unchanged by A5S) can rebase `session.generationBase` to `currentGeneration` while keeping `session.lastValidatedGeneration` at its earlier value, so `session.generationBase` may temporarily exceed `session.lastValidatedGeneration`; `canAdvanceSessionValidation` handles both orderings via `readBase = Math.min(fromGen, session.generationBase)`. Retention stays bounded by `MAX_RETAINED_COMMITTED_GENERATIONS = 1024` and `MAX_RETAINED_COMMITTED_ROW_KEYS = 16384`.

### 2.8 Canonical wake and cleanup
- Unchanged: `notifyRowKeySettlementWaiters` wakes row-key waiters on doom/revert/end/commit; `endParticipantSession`, `discardParticipantSessions`, and `sweepExpiredParticipantSessions` release volatile sessions and prune history; `db.transaction` always rolls back synchronously via `VALIDATION_COMPLETE` so `service.db.inTransaction` is never left `true`.

---

## 3. Composition with A5C (PK-Prefix Span Footprints)

The future A5C writer will add canonical PK-prefix span footprints in `src/partition/partition-participant-transaction-session.js` (alongside `partition-write-footprint-contract.js` and `partition-participant-read-dependencies.js`).

- **A5S change in `session.js` is strictly additive**: exports one new predicate `canAdvanceSessionValidation` plus internal helper `hasUnmodifiedRowKeySetSince` (called by `hasUnmodifiedRowKeySet` and `canAdvanceSessionValidation`), touching no existing data structures or exports.
- **How spans compose cleanly**: When A5C introduces PK-prefix spans on `session.touchedRowKeys` / `session.touchedSpans`, `session.readRowKeys` / `session.readSpans`, `session.stagedLockClaims`, and `COMMITTED_ROW_KEY_GENERATIONS` / generation history, A5C only extends the single disjointness helper inside `session.js` (`hasUnmodifiedRowKeySetSince` / span-overlap check) consumed by both `canSessionTolerateCommittedGenerations` and `canAdvanceSessionValidation`. Staging call sites in `partition-participant-transaction-staging.js` require **zero** further contract changes to inherit span-aware staging validation.

---

## 4. R09 Supersession of Sealed Closed-Quest Witness

- **Superseded assertion**: `test/query/scenario-a-transaction-coordination-fast-path.test.js:252` (from closed quest `scenario-a-transaction-coordination-fast-path`):
  - **Previous assertion**: `assert.equal(replayStats.fastReplayedOperations >= 1, true);`
  - **Why superseded**: In that test, `txA` stages `k-a` then `k-shared` with no interleaving and no own-row read; zero compiled replay operations execute. The assertion passed only because `validateDirectDisjointWrite` (`staging.js:421`) erroneously incremented `fastReplayedOperations` by `session.operations.length` without executing any replay.
  - **Replacement (Phase 2 only)**: Assert `replayStats.disjointDirectValidations >= 1` and `replayStats.avoidedReplayOperations >= 1` with an inline R09 supersession comment referencing `scenario-a-incremental-staging-validation`.
  - **Original closed quest log**: untouched (append-only under R21).

---

## 5. Risks & Mitigations

| Risk | Analysis / Mitigation |
| --- | --- |
| Provisional `lastInsertRowid` on direct path | Already documented as provisional (`staging.js:18`); COMMIT answers authoritative results (`operationResultsOf`). Unchanged. |
| Bounded history eviction (> 1024 gens / > 16384 keys) | Eviction removes proof from `SCOPED_COMMIT_GENERATIONS`; `canAdvanceSessionValidation` returns `false` and falls back to canonical full replay. Covered by `bounded-resource-and-recovery-proof`. |
| File-size ratchet (800-line limit) | `partition-participant-transaction-staging.js` is currently 770 lines (30 lines headroom) and `partition-participant-transaction-session.js` is currently 782 lines (18 lines headroom). Phase 2 must keep both files `<= 800` lines (compact helper extraction, no bloat). |
| Lazy internal commit-table creation on fresh DB | First committed write on a fresh SQLite DB lazily creates `_partition_write_generation_history` and `_partition_statement_outcomes`, bumping `PRAGMA schema_version` once. Any session opened prior to that first commit sees a schema-version change and conservatively runs full replay (and refuses rebase at PREPARE); steady-state partitions have stable `schema_version`. |
| `canFastReplay` after disjoint commit | See Open Question 1 below. |

---

## 6. Exact Writable Path List

Phase 1 (written now):
- `test/partition/scenario-a-incremental-staging-validation.test.js`
- `scripts/quest-evidence/scenario-a-incremental-staging-validation.js`
- `solve/quests/scenario-a-incremental-staging-validation/evidence/receipt.json`
- `solve/quests/scenario-a-incremental-staging-validation/evidence/transition-record.md`

Phase 2 (implemented after `subagent:532ba7c0-98df-48d2-9ae1-27fc153ea389` `APPROVE_WITH_MODIFICATIONS`):
- `src/partition/partition-participant-transaction-staging.js`
- `src/partition/partition-participant-transaction-session.js` (additive export `canAdvanceSessionValidation` + private `hasUnmodifiedRowKeySetSince` & `areSessionReadsCurrentThrough`)
- `test/query/scenario-a-transaction-coordination-fast-path.test.js` (single R09-superseded assertion at line 252 in place, keeping file `<= 1845` lines)
- `test/shards/primary-classes.json`, `test/shards/resource-classes.json`, `test/shards/subsystem-classes.json`, `test/shards/impact-graph-seal.json` (M3 scope amendment for `npm run test:metadata:refresh`)
- Re-run `scripts/quest-evidence/scenario-a-incremental-staging-validation.js` to refresh `solve/quests/scenario-a-incremental-staging-validation/evidence/receipt.json`

---

## 7. Design Review Decisions (`subagent:532ba7c0-98df-48d2-9ae1-27fc153ea389`)

1. **Q1 (`canFastReplay` in `replayStagedOperations`)**: Approved - uses `currentSchema === session.lastValidatedSchemaVersion && Array.isArray(session.compiledOperations) && canAdvanceSessionValidation(...)`; `executeReplayedSessionRead` passes `validationState` into `validateOverReplay`.
2. **Q2 (Counters & R09 supersession)**: Approved - `directStatementExecutions += 1` on all direct non-replay runs (`validateDirectDisjointWrite`, `disjointDirectReads`, `emptyReadDirectExecutions`); `avoidedReplayOperations += session.operations.length` on successful `validateDirectDisjointWrite` and `STAT_DISJOINT_DIRECT_READS` (not `STAT_EMPTY_READ_DIRECT`); R09 supersession recorded in `log.ndjson`.
3. **Q3 (Advancing validation state on reads)**: Approved - single `readValidationState(service.db)` threaded through `readInSession`; advances `lastValidatedGeneration` & `lastValidatedSchemaVersion` only on successful `STAT_DISJOINT_DIRECT_READS` (never `STAT_EMPTY_READ_DIRECT`) or successful `executeReplayedSessionRead`. Never mutates `session.generationBase`.
4. **M1–M6**: All applied (M1 `readBase = Math.min(fromGen, session.generationBase)`, M2 safe-integer entry guard + §2.7 prose fix, M3 shard metadata scope amendment + refresh, M4/M5 file-size and unused-export ratchets, M6 negative controls and new-counter assertions).

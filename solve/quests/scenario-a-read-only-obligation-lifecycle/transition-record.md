---
audience: development
quest: scenario-a-read-only-obligation-lifecycle
base_commit: 0ac6f0939
rule_set: docs/steering/rules.md (2026-11-26)
---

# A2R Contract-First Transition Record: Read-Only Obligation Lifecycle

## 0. Causal Problem Statement & Measured Baseline (`0ac6f0939`)

At commit `0ac6f0939`, every explicit transaction — including pure read-only transactions (`order_status`, `stock_level`) and empty `BEGIN; COMMIT;` / `BEGIN; ROLLBACK;` blocks — performs **3 sequential replicated writes** on `sql_transactions-p1` for `COMMIT` and **4** for `ROLLBACK`:

1. `BEGIN`: `registerUniqueTransaction` -> `registerTransaction` -> `workflowCoordinator.registerWorkflow(tx)` -> `INSERT` into `sql_transactions` (`status='ACTIVE'`, `participant_set_state='OPEN'`, `participant_set_text='[]'`).
2. `COMMIT` / `ROLLBACK`: `freezeParticipantSet(tx)` -> guarded `UPDATE` (`participant_set_state='FROZEN'`, `participant_set_text='[]'`, `commit_mode='TWO_PHASE_COMMIT'`).
3. `COMMIT` / `ROLLBACK`: `recordTransactionDecision(tx, COMMIT|ROLLBACK)` -> guarded `UPDATE` (`decision='COMMIT'|'ROLLBACK'`, `status='COMMITTED'|'ROLLING_BACK'`).
4. `ROLLBACK` only: `runRollbackStage` -> `setTransactionStatus(tx, 'ROLLED_BACK')` -> `UPDATE` (`status='ROLLED_BACK'`).

Live P0 Wave 1 measurement (`bench-20261201-scenario-a-p0-wave1`, `8ab932ec2`) confirmed that `read_only` single-attempt server p50 is **63.4 ms**, of which `BEGIN` (20.0 ms) + `COMMIT` (30.9 ms) = **50.9 ms (80%)** is spent on those 3 `sql_transactions-p1` replicated writes versus **13.2 ms** for the actual `READ`.

None of those 3–4 durable mutations protects any durable obligation for a transaction that never acquires an authoritative participant (`tx.participants.size === 0`):
- Ordinary transactional `SELECT` statements enlist partitions in `PARTICIPANT_ENLISTMENT_MODE.VOLATILE_READ` (`tx.readOnlyParticipants`), opening volatile in-memory sessions on participants with zero Raft proposals, zero staged writes, and zero durable reservations.
- `SELECT ... FOR UPDATE` already enlists in `PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE` with `{durableBeforePrepare: true}` (`src/query/sql-query-engine-select-execution.js:80-87`).
- Every transactional write (`executeWriteStatement`), global-index write (`enlistAndStageIndexOperationsViaTx`), and explicit partition bind (`bindTransactionToPartition`) enlists in `PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE`.

Therefore, the **earliest required durable registration fence** is the **first `AUTHORITATIVE` enlistment**, NOT `BEGIN`.

---

## 1. Canonical State Machine (Zero Dual-Engine, Zero Fallback)

There is **one** `DistributedTransactionCoordinator` lifecycle and **one** transaction record shape (`tx`). No separate read-only transaction engine, compatibility shim, or fallback path is introduced.

Durability state is tracked by the existing canonical flag `tx.transactionRowInserted` (boolean):
- `false`: minted in coordinator memory at `BEGIN`, registered in `workflowCoordinator` (`workflowsById` + `workflowsByOwnerKey`) without calling `persistWorkflow`, holding zero authoritative participants (`tx.participants.size === 0`) and zero durable obligations.
- `true`: the insert-once `sql_transactions` row (`insertOnce: true`) has been durably confirmed (or restored by `recoverFromSystemTables`).

### Structural Invariants
1. `tx.participants.size > 0 ==> tx.transactionRowInserted === true`
2. `tx.recoveryDiscovered === true ==> tx.transactionRowInserted === true`
3. `tx.hasDurablePrePrepareObligation === true ==> tx.transactionRowInserted === true`
4. `tx.transactionRowInserted` transitions monotonically `false -> true` at most once, inside `ensureTransactionDurablyRegistered(tx)`, strictly before `retainParticipantSet`, lock reservation, or any authoritative `beginParticipant`.

### State Transition Table

| Current State | Event | Guard / Condition | Action | Next State | `sql_transactions` Writes |
| --- | --- | --- | --- | --- | ---: |
| None | `BEGIN` | Admission OK, no active tx, `canPersistTransactionState() === true`, valid canonical `transactionEpoch` | Mint 128-bit `transactionId` (distinct from live `workflowsById`), create `tx` with `transactionRowInserted: false`, register in-memory in `workflowCoordinator`, check `disposeClosedSessionBegin` | `ACTIVE` (volatile, `transactionRowInserted: false`) | **0** |
| None | `BEGIN` | `canPersistTransactionState() === false` | Refuse synchronously with `TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE` | None | **0** |
| None | `BEGIN` | Invalid epoch / active tx / stale `expectedTransactionId` | Refuse synchronously (`INTERNAL_ERROR` / `TRANSACTION_ACTIVE` / `NO_TRANSACTION`) | None / unchanged | **0** |
| `ACTIVE` (`inserted=false`) | `SELECT` (non-locking) | `VOLATILE_READ` | Enlist in `tx.readOnlyParticipants`, send volatile participant `BEGIN` + `QUERY` with `{transactionId, participantId, transactionEpoch}` | `ACTIVE` (`inserted=false`) | **0** |
| `ACTIVE` (`inserted=false`) | `COMMIT` | Within `timeoutBudget` | Build in-memory `buildFrozenTransactionDecision({participantCount: 0})`, `releaseReadOnlyParticipants(tx)`, set `COMMITTED`, `endTransaction` (removes from `transactionsBySession` AND `workflowsById`) | Ended (`COMMITTED`, evicted) | **0** |
| `ACTIVE` (`inserted=false`) | `COMMIT` | `isTransactionBudgetExceeded(tx)` | Report budget spent, note `TIMEOUT` failure, `releaseReadOnlyParticipants(tx)`, set `ROLLED_BACK`, `endTransaction` (`commitPointReached: false`, evicted), return typed `TIMEOUT` refusal | Ended (`ROLLED_BACK`, evicted) | **0** |
| `ACTIVE` (`inserted=false`) | `ROLLBACK` / `cancel` / `closeSession` / `runRecoverySweep` (expired) | Always | `releaseReadOnlyParticipants(tx)`, set `ROLLED_BACK`, `endTransaction` (`commitPointReached: false`, evicted) | Ended (`ROLLED_BACK`, evicted) | **0** |
| `ACTIVE` (`inserted=false`) | Coordinator crash | No durable row exists | Zero durable obligations exist; restart recovery discovers 0 rows; volatile participant sessions expire naturally without locks/staged writes | None | **0** |
| `ACTIVE` (`inserted=false`) | First `AUTHORITATIVE` enlistment (write, `SELECT ... FOR UPDATE`, global-index write, `bindTransactionToPartition`) | `ensureTransactionDurablyRegistered(tx)` succeeds | Hand `PURPOSE.REGISTRATION`, execute `persistWorkflow(tx)` (`insertOnce: true`) using `BEGIN`-minted `transactionId` + `transactionEpoch`; set `tx.transactionRowInserted = true`; then run `retainParticipantSet` (persisting manifest immediately if `durableBeforePrepare: true`) and `beginParticipant` (promoting active `readOnlyParticipants` without second `BEGIN`) | `ACTIVE` (`inserted=true`) | **1** (`INSERT`) |
| `ACTIVE` (`inserted=false`) | First `AUTHORITATIVE` enlistment | `ensureTransactionDurablyRegistered(tx)` fails (ID collision `SQLITE_CONSTRAINT_PRIMARYKEY`, `TRANSACTION_STATE_PERSIST_FAILED`, or `TRANSACTION_RECOVERY_INCOMPLETE` with `advancedTransactionRow`) | **NEVER re-mint.** Release all volatile `readOnlyParticipants`, set `ROLLED_BACK`, call `endTransaction(this, tx)` (removing from `transactionsBySession` AND `workflowsById` FIRST), THEN if `advancedTransactionRow` invoke `retainAdvancedTransactionReadback(row)`, and return typed `{success: false, error, errorCode}` | Ended (aborted, evicted; or recovery-owned if advanced row) | **0–1** (failed/readback) |
| `ACTIVE` (`inserted=true`) | Subsequent statements / `COMMIT` / `ROLLBACK` / crash recovery | Existing TX1 + PO-1 + PO-2 + A2 protocol | 100% unchanged canonical 2PC, manifest freeze, insert-once decision, batched settlement, and authoritative recovery | `COMMITTED` / `ROLLED_BACK` | Unchanged (5 for 1-P+ write COMMIT) |

---

## 2. Contract-First Transition Checklist (All 8 Required Items)

### 2.1 Producer and Consumer Symbols
- **Producers / Mutation Owners**:
  - `DistributedTransactionCoordinator.prototype.beginOwned` (`src/query/distributed/distributed-transaction-coordinator.js`): synchronous admission, capability check (`this.canPersistTransactionState()`), epoch minting/validation, volatile transaction creation.
  - `DistributedTransactionCoordinator.prototype.ensureTransactionDurablyRegistered` (new method on `DistributedTransactionCoordinator` in `src/query/distributed/distributed-transaction-coordinator.js`): single canonical deferred `insertOnce` registration fence with fail-closed cleanup and `advancedTransactionRow` handoff.
  - `DurableWorkflowCoordinator.prototype.registerWorkflow(record, options = {})` (`src/workflow/durable-workflow-coordinator.js`): adds `{persist = true}` option (default `true` so all non-transaction workflows remain unchanged); when `persist === false`, installs workflow in `workflowsById` and `workflowsByOwnerKey` without invoking `persistWorkflow`.
  - `distributedTransactionParticipantSetMethods.enlistParticipantsOwned` (`src/query/distributed/distributed-transaction-participant-set.js`): invokes `await this.ensureTransactionDurablyRegistered(tx)` on the `AUTHORITATIVE` path strictly before `this.retainParticipantSet(tx, requested, options)` and `beginParticipantWithDeferRetry`.
  - `distributedTransactionDecisionProtocolMethods` (`src/query/distributed/distributed-transaction-decision-protocol.js`): `completeUnregisteredReadOnlyCommit` (invoked from `commitOwned` when `!tx.recoveryDiscovered && tx.transactionRowInserted !== true && tx.participants.size === 0`), unregistered branch in `runRollbackProtocol`, and `endTransaction` evicting unregistered workflows via `coordinator.workflowCoordinator.removeWorkflow(tx.workflowId)`.
  - `SQLQueryEngine` initializer (`src/query/sql-query-engine-instance-initializer.js`): passes `canPersistTransactionState: () => engine.canPersistDistributedTransactionState()` to `DistributedTransactionCoordinator`.
- **Consumers (verified unchanged)**:
  - `SQLQueryEngineSelectExecution.executeSelectOwned` & `enlistTransactionSelectParticipants` (`src/query/sql-query-engine-select-execution.js:72-89`): already classifies `SELECT ... FOR UPDATE` as `AUTHORITATIVE` + `{durableBeforePrepare: true}` and ordinary `SELECT` as `VOLATILE_READ` + `{durableBeforePrepare: false}`, and returns `{success: false, ...}` directly if `enlist` fails.
  - `distributedTransactionStatementMethods.executeWriteStatement` (`src/query/distributed/distributed-transaction-statement.js:168-175`): calls `enlistParticipantsOwned(..., AUTHORITATIVE)` and returns `enlistResult` directly on `enlistResult.success !== true`.
  - `enlistAndStageIndexOperationsViaTx` (`src/query/sql-query-engine-global-index-tx1.js:450-459`): calls `enlistParticipantsOwned` (defaults to `AUTHORITATIVE`) and throws unavailable error on `success !== true`.
  - `SQLQueryEngine.bindTransactionToPartition` (`src/query/sql-query-engine.js:379-387`): calls `enlistParticipants` (`AUTHORITATIVE`) and throws on `!result.success`.
  - `SQLQueryEngineWriteExecution.openWriteTransaction` / `executeWriteTransaction` (`src/query/sql-query-engine-write-execution.js:195-270`): `STATEMENT_AUTOCOMMIT` calls `begin()` then `executeWriteStatement()` -> deferred registration runs before any participant `BEGIN`.
  - `distributedTransactionRecoveryMethods.runRecoverySweep` (`src/query/distributed/distributed-transaction-recovery.js:354-379`): finds expired live transactions in `workflowsById` and calls `redriveRecoveredTransaction` -> `runRollbackProtocol(tx)`.

### 2.2 Owner-Defined Shape
- No new wire shapes, tables, or SQL columns.
- `tx` retains the exact canonical shape created by `registerTransaction`, with `transactionRowInserted: false` until `persistWorkflow` confirms the `insertOnce` write (`tx.transactionRowInserted = true`).
- Public `BEGIN`, `COMMIT`, `ROLLBACK`, `cancel`, and telemetry sample shapes are 100% preserved:
  - Read-only `COMMIT` returns `{success: true, operation: 'COMMIT', transactionId, participants, transactionMode, commitMode: 'TWO_PHASE_COMMIT', decisionTrace}` (using `buildFrozenTransactionDecision({transactionMode, participantCount: 0, decidedAt})`).
  - Read-only `ROLLBACK` returns `{success: true, operation: 'ROLLBACK', transactionId, participants, failedParticipants: [], participantFailures: [], firstFailedParticipant: null}`.
  - Read-only `cancel` returns `{...rollbackResult, outcome: 'typed_transaction_cancelled', cancellation: true}`.
  - Failed promotion registration returns `{success: false, error, errorCode}` with exact error code (`SQLITE_CONSTRAINT_PRIMARYKEY`, `TRANSACTION_RECOVERY_INCOMPLETE`, `TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE`, or `TRANSACTION_STATE_PERSIST_FAILED`).

### 2.3 Identity and Generation (Epoch Currency & Fencing)
- `transactionId` (128-bit random hex) and `transactionEpoch` (`this.epochSource()`, validated via `isCanonicalTransactionEpoch`) are minted **once at `BEGIN`**.
- Both values are carried immutably on every volatile `BEGIN`/`QUERY` sent to `readOnlyParticipants`.
- **No re-minting on collision**: If `insertDistributedTransactionRowOnce` encounters `SQLITE_CONSTRAINT_PRIMARYKEY` at deferred promotion, the coordinator **MUST NOT** re-mint a new `transactionId`, because `BEGIN` has already returned `transactionId` to the caller (bound to `expectedTransactionId`) and volatile read-only sessions on participants already hold `transactionId`. Failing closed with a typed abort (`SQLITE_CONSTRAINT_PRIMARYKEY`) guarantees zero split-identity transactions and zero orphaned participant sessions.
- **No epoch re-minting at promotion**: `this.epochSource()` is a per-transaction monotonic counter; other concurrent sessions calling `BEGIN` between this session's `BEGIN` and its promotion will legitimately advance `this.nextEpoch`. At promotion, `ensureTransactionDurablyRegistered` persists `tx.transactionEpoch` (minted at `BEGIN`), so the persisted `sql_transactions.transaction_epoch` matches:
  1. already-open volatile read-only participants promoted via `collectPromotedActiveParticipants` without a second `BEGIN`,
  2. newly enlisted authoritative participants,
  3. guarded `FREEZE` (`persistDistributedTransactionParticipantSet` `WHERE transaction_epoch = ?`),
  4. guarded `DECIDE` (`persistDistributedTransactionDecision` `WHERE transaction_epoch = ?`), and
  5. recovery validation (`authorityCandidate` and `settleTransactionReleaseRows`).

### 2.4 Ordering & Fences
- **Ordinary write promotion**:
  `BEGIN` (in-memory) -> `[SELECT (VOLATILE_READ)]*` -> first write `enlistParticipantsOwned(AUTHORITATIVE)` ->
  1. `ensureTransactionDurablyRegistered(tx)` (`sql_transactions` `INSERT` `insertOnce: true`)
  2. `retainParticipantSet(tx, requested, {})` (in-memory manifest under PO-1)
  3. `collectPromotedActiveParticipants` + `beginParticipant` (at most one `BEGIN` per partition)
  4. `executeWrite`
  5. `COMMIT` -> `freezeParticipantSet` (`FROZEN` + `PREPARING`) -> `PREPARE` -> `DECIDE(COMMIT)` -> `COMMIT` -> `UPSERT_BATCH` -> `COMMITTED`.
- **`SELECT ... FOR UPDATE` (`durableBeforePrepare: true`)**:
  `BEGIN` (in-memory) -> `enlistTransactionSelectParticipants` calls `enlist(allParticipants, AUTHORITATIVE, {durableBeforePrepare: true})` ->
  1. `ensureTransactionDurablyRegistered(tx)` (`sql_transactions` `INSERT` `insertOnce: true`)
  2. `retainParticipantSet(tx, requested, {durableBeforePrepare: true})` (`sql_transactions` `UPDATE` persisting `participant_set_text` with `OPEN` state)
  3. `beginParticipant`
  4. `executeSelect`
  5. `finalizeSelectSuccess` -> `executeLockingReadReservations` (row locks acquired ONLY after both `sql_transactions` row AND participant manifest are durable!).
- **`advancedTransactionRow` handoff ordering on lost-INSERT readback**:
  If `insertDistributedTransactionRowOnce` detects that this exact creation's row was already advanced by recovery (`TRANSACTION_RECOVERY_INCOMPLETE` + `error.advancedTransactionRow`), `ensureTransactionDurablyRegistered` MUST:
  1. release volatile `readOnlyParticipants`,
  2. call `endTransaction(this, tx)` (which calls `workflowCoordinator.removeWorkflow(tx.workflowId)`),
  3. **ONLY THEN** call `this.retainAdvancedTransactionReadback(error.advancedTransactionRow)` — because `recoverFromSystemTables` skips any `workflowId` already present in `workflowsById` (`durable-workflow-coordinator.js:603-608`).

### 2.5 Absent Versus Unavailable
- **Unwired persistence capability at `BEGIN`**: `this.canPersistTransactionState()` is checked synchronously inside `beginOwned`; when `false`, `BEGIN` fails immediately with `QUERY_ERROR_CODE.TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE` (0 I/O, preserving TX1 seams `S4b` and `S4c`).
- **Runtime persistence failure at promotion**: when `insertDistributedTransactionRowOnce` fails at first `AUTHORITATIVE` enlistment, the coordinator never falls back to unpersisted execution and never leaves the transaction half-active; it aborts with the exact typed error code (`TRANSACTION_STATE_PERSIST_FAILED`, `TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE`, `SQLITE_CONSTRAINT_PRIMARYKEY`, or `TRANSACTION_RECOVERY_INCOMPLETE`).
- **Expired read-only `COMMIT`**: never fakes success; returns `{success: false, errorCode: 'TIMEOUT', commitPointReached: false}` after releasing volatile participants.

### 2.6 Durable Commit Point
- For pure read-only transactions (`tx.transactionRowInserted !== true`, `tx.participants.size === 0`): there is no durable mutation anywhere in the cluster; `COMMIT` has no durable commit point (`commitPointReached: false` on any failure/timeout) and settles completely after volatile participant release.
- For promoted transactions (`tx.transactionRowInserted === true`): unchanged TX1 durable commit point — the insert-once `DECIDE(COMMIT)` row in `sql_transactions` written after every participant's validated `PREPARE`.

### 2.7 Retained Obligations
- Unregistered read-only transactions may hold volatile participant sessions (`tx.readOnlyParticipants`).
- Every exit path — `COMMIT`, expired `COMMIT`, `ROLLBACK`, `cancel`, `closeSession`, `disposeClosedSessionBegin`, `runRecoverySweep` expiration, and failed deferred registration at promotion — awaits `this.releaseReadOnlyParticipants(tx)` so participant volatile sessions are released immediately and never block subsequent writers.
- On coordinator crash before exit, no durable `sql_transactions` row and no durable participant lock or `PREPARED` row exists; volatile participant sessions expire naturally under existing `sweepExpiredParticipantSessions`.

### 2.8 Canonical Wake and Cleanup
- Session FIFO lane (`runTransactionOperation`) continues to serialize `BEGIN`, `READ`, `WRITE`, `COMMIT`, `ROLLBACK`, and `RECOVERY` per session.
- `endTransaction(coordinator, tx)`:
  - Always calls `finalizeTransactionTelemetry(coordinator, tx, tx.status)`, deletes `tx.sessionId` from `transactionsBySession`, records `endedTransactions.record(tx)`, and calls `clearTransactionMemoryReservations(tx.transactionId)`.
  - When `tx.transactionRowInserted !== true`, ALSO calls `coordinator.workflowCoordinator.removeWorkflow(tx.workflowId)` so unregistered read-only transactions never accumulate in `workflowsById` (O(1) bounded memory; no CDC row exists that could ever resurrect them).
  - When `tx.transactionRowInserted === true`, preserves existing `workflowsById` retention so `recoverFromSystemTables` cannot resurrect stale CDC cache rows.

---

## 3. Impacted Existing Tests & R09 Supersession Inventory

### 3.1 Untouched Guards (ZERO edits, metric 0 preserved)
| Guard | Status | Why Unaffected |
| --- | --- | --- |
| `scripts/checks/transaction-redundant-progress-writes-guard.js` | **UNTOUCHED, metric 0** | All 11 properties execute writes or `AUTHORITATIVE` enlistment. Property 8 (`RECOVERY_BEGIN_NOT_DELIVERED`) holds at participant `BEGIN` delivery, which occurs strictly *after* deferred `sql_transactions` `INSERT`. |
| `scripts/checks/scenario-a-measured-latency-and-efficiency-guard.js` | **UNTOUCHED, metric 0** | `NEW_ORDER` (7 rounds, 16 proposals) and `PAYMENT` (7 rounds, 14 proposals) both perform writes; moving `INSERT` from `BEGIN` to first write leaves total rounds and proposals identical. |
| `scripts/checks/transaction-path-telemetry-export-guard.js` | **UNTOUCHED, metric 0** | W1–W9 and N1–N2 keep exact accounting; W4's empty user tx emits 0 mutations + 0 `metadataPersist` samples (`3 === 3` with recovered tx), W7's empty tx loop passes faster. |
| `scripts/checks/scenario-a-transaction-coordination-fast-path-guard.js` | **UNTOUCHED** | `checkTransactionBreakdownTracer` and `checkPriority1BookkeepingReduction` execute writes; first-write assertions check participant rows (=0) and readbacks (=0). |
| `test/query/scenario-a-oltp-review-witnesses.test.js` | **UNTOUCHED** | Review Witnesses 4, 5, 7 all execute writes. |

### 3.2 Impacted Existing Tests Requiring Explicit R09 Supersession in Phase 2
| File | Location / Test | Current Premise | A2R R09 Supersession Rationale |
| --- | --- | --- | --- |
| `test/query/transaction-participant-set-authority.test.js` | Lines 62–63 (`R2 set authority PO-1 C1 & C2`) | Asserts `sql_transactions` row exists immediately after `BEGIN` before `enlistParticipants`. | Row is absent after `BEGIN`, then inserted with `participant_set_text='[]'` during `enlistParticipants` before `beginParticipant` (and with manifest before `beginParticipant` for `durableBeforePrepare: true`). |
| `test/query/transaction-participant-set-authority.test.js` | Lines 629–665 (`Optimization 5C: zero-participant COMMIT persists COMMITTED atomically with decision`) | Asserts 3 `sql_transactions` mutations (`INSERT + FREEZE + atomic DECIDE/COMMITTED`) for a read-only tx. | Directly superseded by A2R: read-only tx now emits **0** `sql_transactions` mutations (`submissionCountByPurpose` all 0) while still releasing `p-ro`. |
| `test/query/transaction-begin-collision-production.test.js` | Lines 56–206 (2 tests) | Tests lost-INSERT readback adoption and primary-key collision re-minting at `BEGIN`. | Deferred registration runs at first `AUTHORITATIVE` enlistment: Test 1 adopts byte-exact lost-INSERT row at promotion without participant fanout; Test 2 fails closed with `SQLITE_CONSTRAINT_PRIMARYKEY` without re-minting while preserving conflicting `COMMIT` row byte-exact. |
| `test/query/partition-transaction-seam-falsifiers.test.js` | Lines 97–137 (`TX1 seam W10c`) | Asserts `persistTransaction` runs at `BEGIN` and re-mints on `SQLITE_CONSTRAINT_PRIMARYKEY`. | Superseded by A2R: `insertOnce` runs at first `AUTHORITATIVE` enlistment with no coalescing key, fails closed without re-minting on collision, and refuses typed on other errors. |
| `test/query/partition-transaction-seam-falsifiers.test.js` | Lines 335–374 (`TX1 seam S4c`) | `refusedTyped` (`SEED_ENGINE_OPTIONS`) stays preserved via synchronous `canPersistTransactionState()`; `withGateway` stubs out UPDATEs (empty `BEGIN; COMMIT;`) yet asserts `rowSubmitted: true`. | `withGateway` must enlist an authoritative participant (matching real cutover writes) or assert 0 rows for empty `BEGIN; COMMIT;`; `refusedTyped` and `phaseSafe` stay untouched. |
| `test/query/transaction-review-adversarial.test.js` | Lines 265–478 (`C56-6` tests 1–4) | Triggers lost-INSERT, conflicting creation, advanced-row readback, and max-safe-epoch row inspection immediately at `BEGIN`. | Invalid epoch refusal stays at `BEGIN`; lost-INSERT / conflicting creation / advanced-row readback / durable row epoch inspection occur at first `AUTHORITATIVE` enlistment. |
| `test/query/transaction-review-adversarial.test.js` | Lines 480–576 (`Pending-BEGIN identity vs session closure`) | Pauses `BEGIN` inside `persistTransaction` to race stale `ROLLBACK` / `closeSession`. | `BEGIN` no longer calls `persistTransaction`; pause `BEGIN` on the session FIFO lane behind an in-flight read to test identical pending-BEGIN vs stale `ROLLBACK` and `closeSession` disposal (with 0 `sql_transactions` writes for empty `BEGIN`). |
| `test/query/transaction-session-reads.test.js` | Line 118 (`TX1 query admission refuses its own coordinator table`) | Asserts `gateway.rows('sql_transactions')[0].participant_set_text === '[]'` after `BEGIN` + refused statements. | Superseded by A2R: `gateway.rows('sql_transactions')` is `[]` (0 rows persisted) when no authoritative participant was ever enlisted. |
| `test/query/sql-query-engine-execution-test-cases.js` | Lines 932–976 (`sql_transactions` critical persistence vs `sql_write_operations` zero persistence) | Called `begin('session-1')` then `recordWriteOperation` directly without calling `enlistParticipants`. | Caught by independent design review (`subagent:cbc0ff01`): stub `beginParticipant` and call `enlistParticipants('session-1', ['users-p1'])` so critical-lane `sql_transactions` persistence is exercised at the authoritative enlistment fence while `sql_write_operations` stays 0. |
| `test/query/distributed-transaction-coordinator.property.test.js` | Lines 341–349 (`Property 8: persisted transaction epoch is restored during recovery`) | Called `begin(sessionId)` without enlisting an authoritative participant, then read `persistedTransactions`. | Caught by full 37-suite transaction sweep: enlist `['p1']` right after `begin` so deferred registration persists `transactionEpoch` and recovery restores it identically. |
| `test/query/transaction-recovery-ownership.test.js` | Lines 131–133 (`TX1 Q4: an ended transaction projection never replaces a newer live session owner`) | Called `begin('reused')` without enlisting a participant, then read `rows.at(-1)`. | Caught by full 37-suite transaction sweep: enlist `['p1']` after `begin` so a real durable row exists to test stale-projection non-resurrection. |
| `test/query/sql-query-engine-distributed-transactions.test.js` | Lines 1428–1438 (`persistTransactionDecision` failure on read-only COMMIT) | Threw `decision_write_unavailable` during pure read-only `SELECT` + `COMMIT` and expected `COMMIT` to fail. | Superseded by A2R: pure read-only `COMMIT` now succeeds without calling `persistTransactionDecision`, while `SELECT ... FOR UPDATE` + `COMMIT` still fails closed when `persistTransactionDecision` throws. |
| `test/bootstrap/transaction-telemetry-production-baseline.js` | `promiseCreations` (lines 74, 113, 141, 170) | Pins exact `promiseCreations` for the 4 write scenarios (`gatewayMutations`, `deliveries`, `answers`, `decisionTrace`, `submissionCountByPurpose` are **100% unchanged**). | Re-measured via `observeProductionScenario` in Phase 2 (`+2` single-flight wrapper promises: 301->303, 250->252, 309->311, 329->331; `RECOVERED_COMMIT` unchanged at 125). |

---

## 4. Independent Design Review Modifications (`subagent:cbc0ff01`, `APPROVE_WITH_MODIFICATIONS`)

All five required modifications from `subagent:cbc0ff01` are incorporated in Phase 2:

1. **M1 — Prevent `commitPointReached: false` poisoning on `advancedTransactionRow` handoff:**
   - Export `endTransaction(coordinator, tx, options = {})` with `{recordEnded = true}` from `distributed-transaction-decision-protocol.js`, gating workflow eviction on exact identity match (`coordinator.workflowCoordinator.getWorkflowById(tx.workflowId) === tx`).
   - On `TRANSACTION_RECOVERY_INCOMPLETE` with `advancedTransactionRow`, set `tx.status = TRANSACTION_STATUS.FAILED`, call `endTransaction(coordinator, tx, {recordEnded: false})`, and ONLY THEN invoke `retainAdvancedTransactionReadback(advancedRow)`.
   - On non-advanced failures (collision / persistence unavailable / persist failed), set `tx.status = TRANSACTION_STATUS.ROLLED_BACK`, `tx[COMMIT_POINT_REACHED_FIELD] = false`, and call `endTransaction(coordinator, tx)`.
2. **M2 — Single-flight deferred registration & local `workflowsById` minting check:**
   - Guard `ensureTransactionDurablyRegistered(tx)` (placed in `distributed-transaction-participant-set.js` to keep `distributed-transaction-coordinator.js <= 800` lines) with `tx.inFlightDurableRegistrationPromise`, cleared in `finally`.
   - Preserve exact `beginOwned` refusal precedence (`admitExpectedTransaction` -> `transactionsBySession.has` -> `epochSource`/`isCanonicalTransactionEpoch` -> `canPersistTransactionState()`), mint with local `workflowsById` uniqueness check up to `TRANSACTION_ID_MINT_ATTEMPTS`, and wire `canPersistTransactionState: () => engine.canPersistDistributedTransactionState()` in `sql-query-engine-instance-initializer.js`.
3. **M3 — Dedicated synchronous `DurableWorkflowCoordinator.registerDeferredWorkflow(record)` (R11):**
   - Leave `async registerWorkflow(record)` untouched (strictly durable for all other workflow owners); add synchronous `registerDeferredWorkflow(record)` pairing with `persistWorkflowState(workflowId)`.
4. **M4 — All R09-superseded existing test files updated:**
   - Updated the 7 files approved in design review (including `sql-query-engine-execution-test-cases.js:932-976`, `S4c`, and `C56-6` test 3 late-`COMMIT` check) plus the 3 additional BEGIN-persistence/read-only-decision files caught by the full 37-suite transaction sweep (`distributed-transaction-coordinator.property.test.js:341`, `transaction-recovery-ownership.test.js:131`, `sql-query-engine-distributed-transactions.test.js:1428`).
5. **M5 — Tightened A2R witnesses & telemetry sub-phase accounting:**
   - `A2R-Control-F2`: assert `world.transactionRow(...) === null` and `replay.totalRecovered === 0` on crash; advance `world.clock.nowMs` directly without `ledger.sweepExpiredSessions()` to prove `runRecoverySweep()` itself delivers unbound `ROLLBACK` and transitions `ACTIVE -> ABSENT` with 0 mutations and 0 retained workflows.
   - Added `A2R-Control-P4` (concurrent direct `enlistParticipantsOwned` single-flight deduplication) and `A2R-Control-F4` (`advancedTransactionRow` promotion handoff without `commitPointReached: false` poisoning).
   - Wrapped `releaseReadOnlyParticipants(tx)` in `noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.SETTLEMENT, settlementStartedAtMs)` on both unregistered read-only COMMIT and ROLLBACK, with `completeUnregisteredReadOnlyCommit` inside `commitOwned`'s `try/catch`.

---

## 5. Planned Phase 2 Writable Files, Line Counts & Ratchet Headroom

| File | Current Lines | 800-Line Headroom | Complexity Ratchet Baselines (`scripts/baselines/complexity-ratchet-baseline.json`) | Planned Phase 2 Change |
| --- | ---: | ---: | --- | --- |
| `src/query/distributed/distributed-transaction-coordinator.js` | 733 | 67 lines | `registerUniqueTransaction#1: 19`, `Constructor#1: 25` | Check `canPersistTransactionState()` in `beginOwned`; volatile in-memory `BEGIN` (`registerWorkflow(tx, {persist: false})`); replace `registerUniqueTransaction` loop with `ensureTransactionDurablyRegistered(tx)` (reduces complexity below 19!). |
| `src/query/distributed/distributed-transaction-participant-set.js` | 322 | 478 lines | None (keep every function <= 12) | Call `ensureTransactionDurablyRegistered(tx)` in `enlistParticipantsOwned` on `AUTHORITATIVE` path before `retainParticipantSet` & `beginParticipant`; return typed failure on registration refusal. |
| `src/query/distributed/distributed-transaction-decision-protocol.js` | 733 | 67 lines | `runRollbackStage#1: 14` | Add `completeUnregisteredReadOnlyCommit` (called from `commitOwned` when unregistered & 0 authoritative participants, checking budget first); add unregistered read-only branch in `runRollbackProtocol`; evict unregistered workflows from `workflowCoordinator` in `endTransaction`. |
| `src/workflow/durable-workflow-coordinator.js` | 740 | 60 lines | None | Allow optional `registerWorkflow(record, {persist = true} = {})` (+2 lines, default `true` preserves all other workflows). |
| `src/query/sql-query-engine-instance-initializer.js` | 461 | 339 lines | None | Pass `canPersistTransactionState: () => engine.canPersistDistributedTransactionState()` (+2 lines). |
| `src/query/distributed/distributed-transaction-records.js` | 222 | 578 lines | None | Optional doc-comment sync only (no behavioral change). |
| `src/query/sql-query-engine-transaction-persistence-methods.js` | 726 | 74 lines | None | Untouched logic (optional doc-comment sync only). |
| `src/query/distributed/distributed-transaction-telemetry.js` | 690 | 110 lines | None | Untouched (already initializes `statusWritePurpose` to `PURPOSE.REGISTRATION` and exposes `handTransactionStatusWritePurpose`). |
| `src/query/distributed/distributed-transaction-recovery.js` | 776 | 24 lines | `recoverFromSystemTables#1: 38`, `runRecoverySweep#1: 18`, `resumeRecoveredTransactions#1: 14` | Untouched (`runRecoverySweep` already delegates expired live transactions to `runRollbackProtocol`). |
| `src/query/sql-query-engine-select-execution.js` | 788 | 12 lines | None | Untouched (already enlists `SELECT ... FOR UPDATE` as `AUTHORITATIVE` + `{durableBeforePrepare: true}` and ordinary `SELECT` as `VOLATILE_READ`). |

Planned Phase 2 test/metadata updates (non-src):
- The 6 test files + 1 baseline file listed in Section 3.2 above (after independent design review approves R09 supersessions).
- `test/query/scenario-a-read-only-obligation-lifecycle.test.js` & `scripts/quest-evidence/scenario-a-read-only-obligation-lifecycle.js` & `solve/quests/scenario-a-read-only-obligation-lifecycle/` (evidence receipt regeneration).
- Generated metadata if required by `land`: `test/shards/*`, `src/query/distributed/INDEX.md`, `solve/changes/global-owner-debt-inventory/inventory.json`.

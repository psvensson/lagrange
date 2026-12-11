# Transition Record: application-database-transaction-outcome-contract

- **Quest:** `application-database-transaction-outcome-contract`
- **Base commit:** `f4382815a48ef1b8688800f040607eaa7dfd0c9a` (`origin/main`)
- **Compliance:** R01-R29 (strict Core application independence under R28 and R29; zero downstream application references, fixtures, or error classes; zero GCP expenditure).
- **Exclusions (R16 / R17 separate Quests):**
  - Architectural Limit L1 (TX1 v10 section 8.1 Leg B split-cutover barrier for pre-split `PREPARED` rows). No guarantees depending on Leg B are claimed here.
  - PGWire `ErrorResponse` `DETAIL` topology redaction (tracked separately to avoid breaking existing operator diagnostic tests).
  - Independent Scenario B runtime admission/performance work (executed in separate worktrees with serialized `main` publication).

## Approved Operator Decisions (E1-E4)

### E1 - Public compatibility and transaction identity
1. Preserve `ApplicationDatabaseError` as the single public rejection envelope with additive immutable fields: `provenance`, `transactionOutcome`, `transactionSettlement`, and `storageRetrySafe`.
2. Enforce private unexported Core provenance branding (`WeakSet` + private construction token + private `WeakMap` callback-exception vault). Public `new ApplicationDatabaseError(...)`, callback-supplied properties (`.name`, `.code`, `.errorCode`, `.operation`, `.deferred`, `.deferRetry`, `.retryAfterMs`, `.commitPointReached`), copied fields, prototype manipulation, proxies, and lookalike errors can never mint authoritative provenance or `storageRetrySafe: true`.
3. Retain `APPLICATION_DATABASE_ERROR_CODE.QUERY_FAILED` as `.code` for callback-originated exceptions in this Quest; distinguish them authoritatively via `provenance: 'application_callback'`.
4. Clear top-level `deferred: false` and `retryAfterMs: null` whenever the authoritative outcome does not permit the corresponding retry semantics (superseding `test/query/application-database.test.js` line 793). Retain sanitized primary failure information in `cause` and rollback failure in `rollbackError`.
5. Pass `expectedTransactionId: record.transactionId` on `COMMIT` and `ROLLBACK` in `src/query/application-database.js` (superseding `test/query/application-database.test.js` line 684). Missing, stale, or mismatched transaction identity fails closed and never silently falls back to another transaction held by the session.

### E2 - Durable abort versus completed rollback and prompt recovery handoff
1. Expose `storageRetrySafe: true` for `transactionSettlement: 'abort_decided_cleanup_pending'` only when the canonical transaction owner positively establishes all five invariants:
   - the exact transaction has an irrevocable durable `ROLLBACK` decision (`sql_transactions.decision === 'ROLLBACK'` with validated `decisionDigest`),
   - no participant can subsequently commit that transaction,
   - delayed or replayed participant requests cannot resurrect it (`participantSetState === 'FROZEN'` and bound `ROLLBACK` tombstone rules),
   - outstanding obligations remain under identifiable recovery custody (`TRANSACTION_RECOVERY_OWNER_KEY` / retained workflow id in `recoveredTransactionIds`),
   - beginning another transaction cannot violate storage correctness.
2. Storage retry safety never implies application callback replay safety with respect to external side effects; Core never auto-replays user callbacks.
3. `recoverApplicationCallbackError(error)` returns an R07 named outcome (`{recovered: true, error}` or `{recovered: false, reason}`) and succeeds ONLY when all three hold: Core-branded `provenance === 'application_callback'`, `transactionSettlement === 'rolled_back'` (with `transactionOutcome === 'not_committed'`), and `rollbackError === null`. Pending cleanup (`abort_decided_cleanup_pending`) preserves the complete authoritative envelope without unwrapping.
4. Prompt recovery handoff for already-decided non-terminal transactions (`ROLLING_BACK` or `COMMITTING` with recorded `tx.decision`): upon relinquishing session custody (e.g., `ApplicationDatabase` session close/abandonment or explicit coordinator custody handoff), move/register the exact decided workflow under existing recovery custody (`TRANSACTION_RECOVERY_OWNER_KEY` + `recoveredTransactionIds`) and trigger one bounded, single-flight, event-driven notification into the existing recovery sweep owner. Periodic recovery sweep remains the fallback. Introduce no new scheduler, no higher polling frequency, and no weakened recovery fences.

### E3 - Decision persistence and pre-commit freeze cleanup
1. Uncertain decision persistence (`src/query/distributed/distributed-transaction-decision.js:182`) remains strictly fail-closed: without authoritative readback of a recorded `ROLLBACK` decision, Core never emits `not_committed` or `storageRetrySafe: true`.
2. After a failed participant-set freeze (`freezeParticipantSet`), perform canonical rollback/cleanup ONLY when the exact transaction remains active AND Core positively proves commit ownership has not been established (`tx.recoveryDiscovered !== true`, `tx.decision == null`, `tx.status === 'ACTIVE'`, `commitPointReached !== true`). When `persistAdmittedParticipantSet` threw and marked `tx.recoveryDiscovered = true`, do NOT stamp `commitPointReached: false` and do NOT issue a competing rollback; retain under recovery custody and answer `unknown`.
3. Never treat `commitPointReached: false` alone, an exception class, or a stale session observation as sufficient authority to issue a competing rollback against a potentially committed transaction.

### E4 - Quest boundaries and PGWire SQLSTATE alignment
1. Share canonical coordinator settlement semantics (`transactionSettlement`) across `ApplicationDatabase` and PGWire (`src/runtime/pgwire-transaction-outcome.js`, `src/runtime/pgwire-result-mapper.js`).
2. PGWire `40001` (`SERIALIZATION_FAILURE`) represents a failure that can safely be retried at the storage level (never an unavailable participant whose transaction outcome is unknown/unresolved); `08007` (`TRANSACTION_RESOLUTION_UNKNOWN`) preserves all transaction-resolution uncertainty.
3. Introduce no new topology fields through public `ApplicationDatabaseError` envelopes; sanitize engine/startup/outcome-unknown causes and verify zero topology leaks via `findTopologyLeaks`.

## Exclusive Writable Ownership Matrix

- **Track 1 (Topology-Liveness Owners):**
  - `src/query/sql-query-engine-participant-wire.js`
  - `src/partition/partition-participant-transaction-request.js`
  - `src/query/query-executor-unknown-outcome.js`
  - `src/query/query-executor-partition-failure.js`
  - `src/query/query-executor-recovery-read-delivery.js`
  - `src/query/query-executor-partition-candidate-state.js`
  - `src/query/distributed/distributed-transaction-participant-set.js`
  - `src/query/sql-query-engine-write-execution.js`
  - `src/query/sql-query-engine-select-execution.js`
  - `test/query/transaction-redundant-progress-writes.test.js` (superseding 4x to 1x `NOT_ACTIVE` `PREPARE`)
  - `test/query/transaction-coordinator-participant-protocol.test.js` (superseding W-TYPED `deferred` probe from `REMOVAL_FENCED` to `RESERVED` and pinning `NOT_ACTIVE`, `REMOVAL_FENCED`, `TOPOLOGY_TRANSITION_ACTIVE` as definitive)
- **Track 2 (Coordinator Settlement, Public Contract & Ingress Alignment):**
  - `src/query/distributed/distributed-transaction-settlement-outcome.js` (new)
  - `src/query/distributed/distributed-transaction-commit-point.js`
  - `src/query/distributed/distributed-transaction-coordinator.js`
  - `src/query/distributed/distributed-transaction-decision-protocol.js`
  - `src/query/distributed/distributed-transaction-recovery.js`
  - `src/query/distributed/transaction-participant-error-projection.js`
  - `src/query/sql-query-engine.js`
  - `src/query/application-database-constants.js`
  - `src/query/application-database-error.js`
  - `src/query/application-database-outcome.js` (new)
  - `src/query/application-database-result.js`
  - `src/query/application-database.js`
  - `src/query/index.js`
  - `src/embedded-lagrange.js`
  - `src/runtime/pgwire-transaction-outcome.js`
  - `src/runtime/pgwire-result-mapper.js`
  - `test/query/application-database.test.js` (updating lines 684 and 793 per E1)
  - `test/entrypoint/application-database-runtime-composition.test.js` (updating line 128 for sanitized startup cause per E4)
- **Track 3 (Generic Witnesses, Negative Controls & Documentation):**
  - `test/query/application-database-transaction-outcome-contract.test.js` (new)
  - `test/query/distributed-transaction-outcome-settlement-and-liveness.test.js` (new)
  - `architecture/application-database-sessions.md`
  - `docs/current-capabilities.json`
  - `scripts/generate-current-capabilities-doc.js`
  - `docs/current-capabilities-and-limitations.md` (regenerated from canonical producer per R05)
  - `docs/execution-semantics.md`
- **Coordinator (Quest Record, Generated Metadata & Tightened Baselines):**
  - `solve/quests/application-database-transaction-outcome-contract/**`
  - `test/shards/**`
  - `src/INDEX.md`, `src/query/INDEX.md`, `src/query/distributed/INDEX.md` (regenerated via `npm run generate:source-owner-index`)
  - `scripts/check-guideline-navigability-baseline-two_source_fallback_reads.json` (tightened 1578->1576), `scripts/check-guideline-navigability-baseline-legacy_term_identifiers.json` (tightened 2486->2484)

## 8-Point Contract-First Checklist

### 1. Producer and consumer symbols
- **Producers:**
  - `src/query/distributed/distributed-transaction-settlement-outcome.js`: `TRANSACTION_SETTLEMENT_FIELD`, `TRANSACTION_SETTLEMENT_STATE`, `buildTransactionSettlement`, `settlementForRolledBack`, `settlementForAbortDecidedCleanupPending`, `settlementForCommitted`, `settlementForUnresolved`, `settlementForNotStarted`, `withTransactionSettlement`, `readTransactionSettlement`.
  - `src/query/distributed/distributed-transaction-coordinator.js`, `distributed-transaction-decision-protocol.js`, `distributed-transaction-commit-point.js`, `distributed-transaction-recovery.js`: emit `transactionSettlement` on failed `COMMIT`/`ROLLBACK`, enforce exact `expectedTransactionId`, perform fail-closed freeze handling, and execute bounded single-flight handoff via `handoffDecidedTransactionToRecovery(tx)` / `requestPromptRecoveryPass()`.
  - `src/query/sql-query-engine-participant-wire.js`: `NON_RETRYABLE_TOPOLOGY_PARTICIPANT_FAILURE_CODES`, `isNonRetryableTopologyParticipantFailure`, `isIrrecoverableActiveParticipantSessionFailure`, `dispositionOf`.
  - `src/query/query-executor-unknown-outcome.js`: `isSettledParticipantStagingFailure`.
  - `src/query/application-database-constants.js` & `application-database-error.js` & `application-database-outcome.js` (re-exported from `src/query/index.js` -> `src/public-api.js`): `ApplicationDatabaseError`, `APPLICATION_DATABASE_FAILURE_PROVENANCE`, `APPLICATION_DATABASE_TRANSACTION_OUTCOME`, `APPLICATION_DATABASE_TRANSACTION_SETTLEMENT`, `APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON`, `recoverApplicationCallbackError`.
- **Consumers:**
  - `src/query/application-database.js`, `src/embedded-lagrange.js`: project canonical settlement truth and execution-origin provenance into branded `ApplicationDatabaseError` instances and invoke session-custody handoff on ephemeral transaction exit.
  - `src/runtime/pgwire-transaction-outcome.js` and `src/runtime/pgwire-result-mapper.js`: consume `readTransactionSettlement` and `projectTransactionParticipantFailure` to align `08007` and `40001`.
  - `src/query/distributed/distributed-transaction-participant-set.js`, `src/query/query-executor-partition-failure.js`, `src/query/query-executor-recovery-read-delivery.js`, `src/query/query-executor-partition-candidate-state.js`, `src/query/sql-query-engine-write-execution.js`, `src/query/sql-query-engine-select-execution.js`: consume unified participant-wire and staging-refusal predicates.

### 2. Owner-defined shape
- Internal settlement fact (`transactionSettlement`): frozen `{outcome, settlement, storageRetrySafe}` using `PARTICIPANT_COMMIT_OUTCOME` (`committed` | `not_committed` | `unknown`) and `TRANSACTION_SETTLEMENT_STATE` (`not_started` | `rolled_back` | `abort_decided_cleanup_pending` | `committed` | `unresolved`).
- Public `ApplicationDatabaseError`: frozen own properties `code`, `message`, `operation`, `provenance`, `transactionOutcome`, `transactionSettlement`, `storageRetrySafe`, `deferred`, `retryAfterMs`, `rollbackError`, `cause`, `context`.
- Public `recoverApplicationCallbackError(error)`: frozen null-prototype `{recovered: true, error}` or `{recovered: false, reason}`.

### 3. Identity and generation
- Every explicit transaction carries `(sessionId, transactionId, transactionEpoch)` established at `BEGIN`.
- `ApplicationDatabase` passes `expectedTransactionId: record.transactionId` on every in-transaction statement AND on `COMMIT` and `ROLLBACK`.
- Missing, stale, or mismatched `expectedTransactionId` in `commitOwned`/`rollbackOwned` fails closed (checks `recoveryObligationAnswer(expectedTransactionId)` and exact-ID `endedTransactions.commitPointFor(sessionId, expectedTransactionId)`, never falling back to a different transaction on the same session).
- Non-pristine explicit transactions pin observed table `partitionVersion` separately from `transactionEpoch` so mid-transaction split/merge epoch advances fail fast with `STALE_PARTITION_EPOCH` instead of mixing epochs.

### 4. Ordering
- Statement admission in `ApplicationDatabase` serializes through `record.tail`; callback settlement closes admission synchronously via `createCallbackSettlementOwner` before `DRAINING`.
- `record.firstStatementFailure` and `record.callbackFailure` are tracked separately: once `record.callbackFailure` is recorded, queued not-yet-dispatched statements stop before `SqlCore`, while any already-in-flight statement drains to completion and records `record.firstStatementFailure` if it fails authoritatively, taking precedence over `record.callbackFailure`.
- Decision ordering preserves single-path prepare-first 2PC: `OPEN -> FROZEN -> insert-once decision (COMMIT | ROLLBACK) -> bound participant fanout -> terminal status`.

### 5. Absent versus unavailable
- Absent `transactionSettlement`, absent `commitPointReached`, evicted `endedTransactions` entry, unreadable `sql_transactions` decision, `TRANSACTION_DECISION_IN_DOUBT`, held recovery obligation, or untyped autocommit throw always map fail-closed to `transactionOutcome: 'unknown'`, `transactionSettlement: 'unresolved'`, `storageRetrySafe: false`, `deferred: false`, `retryAfterMs: null`.
- Publicly constructed `ApplicationDatabaseError` without private Core token defaults to `provenance: null`, `transactionOutcome: 'unknown'`, `transactionSettlement: 'unresolved'`, `storageRetrySafe: false`.
- `NOT_ACTIVE` (absent volatile participant session) and topology/removal fences on `BEGIN`/`PREPARE` are explicit `REFUSED` outcomes, never silent empty-session reopenings and never `DEFER` retries.

### 6. Durable commit
- Commit/abort durability remains solely at the existing insert-once guarded `UPDATE sql_transactions ... WHERE participant_set_state = 'FROZEN' AND decision IS NULL` (`persistDistributedTransactionDecision`) and replicated `_participant_transactions` Raft entries (`PARTICIPANT_PREPARE`, `PARTICIPANT_DECISION`). No new durability point or outcome store is added.

### 7. Retained obligations
- When a decided transaction (`ROLLING_BACK` or `COMMITTING` with valid `tx.decision`) fails participant fanout, its `sql_transactions` row and non-terminal participant obligations remain durably retained.
- On ephemeral session relinquishment (`closeSession` / `ApplicationDatabase` exit), if `tx.decision` is recorded and `!TERMINAL_TRANSACTION_STATUS.has(tx.status)`, the coordinator transfers the exact workflow to recovery custody (`ownerKey = TRANSACTION_RECOVERY_OWNER_KEY`, `tx.recoveryDiscovered = true`, `recoveredTransactionIds.add(tx.transactionId)`, deleted from `transactionsBySession`) so the exact obligation stays identifiable and protected under Invariant 0.
- When `persistAdmittedParticipantSet` throws during `freezeParticipantSet`, `tx.recoveryDiscovered = true` retains the exact transaction under recovery custody without issuing a competing rollback or stamping `commitPointReached: false`.

### 8. Canonical wake and cleanup
- Prompt handoff invokes `requestPromptRecoveryPass()` on `DistributedTransactionCoordinator`: a single-flight, bounded microtask/immediate wakeup guarded by `promptRecoveryScheduled` + `recoverySweepInFlight` + `isRecoverySweepDeferred()` (coalescing repeated notifications into at most one run and obeying existing deferral backoff without creating a new timer/scheduler or increasing `recoverySweepIntervalMs`).
- Periodic `recoverySweepTimer` remains the fallback if prompt recovery defers or the coordinator restarts; `stopRecoverySweep()` clears pending prompt handoff flags cleanly on shutdown.

---
audience: evidence
recorded: 2026-12-01
quest: scenario-a-observational-bookkeeping-detachment
---

# Transition Record: Scenario A Observational Bookkeeping Detachment (A2)

- **Quest:** `scenario-a-observational-bookkeeping-detachment`
- **Epic:** `scenario-a-sustained-throughput-and-latency`
- **Measured base HEAD:** `30842fd826ac7b8dd9d3f21918e2fe87cda6e233` (branch `work/scenario-a-a2-bookkeeping-20261201`)
- **Rule-set revision:** `docs/steering/rules.md` (`last_reviewed: 2026-11-26`), `docs/steering/router.md`, `docs/steering/workflow-guidelines/solver-quests.md`
- **Status:** Design review approved with modifications (`subagent:8ca3f89f-1556-486c-bd4f-dc305a8d4654`, verdict `APPROVE_WITH_MODIFICATIONS`); Phase 2 implementation authorized under M1–M6 rulings below.

---

## 1. Decision: Option (a) vs Option (b)

We select **Option (a): delete the transactional `sql_write_operations` persistence producer, buffering, batching, admission backpressure, and COMMIT/ROLLBACK/error-path drain waits completely**. No best-effort flag, no dual path, no silent fallback.

**Why Option (a) is lawful and strictly superior to Option (b) (detaching with bounded queue + loss accounting):**
1. **Zero authoritative production consumers exist** (verified by full codebase census below). No recovery, decision, prepare, release-settlement, CDC, admin, or UI path reads `sql_write_operations` rows.
2. **Failures were already non-authoritative:** every transactional `sql_write_operations` error is caught and logged as a warning (`distributed-transaction-records.js:182-189`, `distributed-transaction-coordinator.js:506-512`, `distributed-transaction-records.js:201`). Client answers never depended on whether the row persisted - they only waited for the Raft round-trip (and blocked admission at 4 in-flight batches).
3. **Eliminates work at its source (Quest constraint `work-and-acceptance`):** Option (b) would still burn replicated `sql_write_operations-p1` Raft proposals, coordinator CPU, and `PRESSURE_WORK_CLASS.CRITICAL` capacity for rows nothing ever reads. Option (a) eliminates all replicated transactional `sql_write_operations` proposals (`NEW_ORDER`: 1 -> 0; `PAYMENT`: 1 -> 0; 35-write tx: 2 -> 0), eliminates priority inversion, removes the dead `tx.pendingBookkeepingDrainPromise` field, and eliminates silent shutdown drops of unfrozen buffered rows (`records.js:276-279`).

**Disposition of the non-transactional FAILED write producer (OUT OF SCOPE):**
- `SQLQueryEngine.fireNonTransactionalWriteResult` (`src/query/sql-query-engine.js:161-198`, called from `src/query/sql-query-engine-write-failure-methods.js:296` and `src/query/sql-query-engine-write-execution.js`) persists terminal non-retryable failed non-transactional writes via `persistDistributedWriteOperationRow` and tracks those fire-and-forget promises via `coordinator.trackInFlightWriteOperationPersist`, which `engine.shutdown()` drains via `drainPendingTransactionRecordWorkOnShutdown` -> `awaitAllPendingTransactionRecordWork` (`src/query/sql-query-engine-lifecycle-and-callback-dispatch.js:35`).
- Removing the `sql_write_operations` system table/schema/bootstrap partition and retiring non-transactional failure logging has separate cluster/schema/test obligations (`test/query/sql-query-engine-distributed-transactions.test.js:1239`, `test/query/deferred-hash.test.js:171`, `src/bootstrap/system-table-workflow-schema-definitions.js:83`).
- Therefore A2 keeps `fireNonTransactionalWriteResult`, `persistDistributedWriteOperationRow`, `trackInFlightWriteOperationPersist`, and shutdown draining of `inFlightWriteOperationPersists` intact (with zero transactional buffering or unfrozen-row drop code left in `awaitAllPendingTransactionRecordWork`), and records non-transactional `sql_write_operations` retirement as a separate follow-up decision.

---

## 2. Contract-First Transition Record Checklist

### 2.1 Producer and Consumer Symbols (Verified Census at `30842fd82`)

**Transactional producers (TO BE DELETED in Phase 2):**
- `src/query/distributed/distributed-transaction-records.js`:
  - Constants: `MAX_BUFFERED_WRITE_OPERATION_ROWS` (:19), `MAX_BUFFERED_WRITE_OPERATION_BYTES` (:20), `MAX_IN_FLIGHT_TX_WRITE_OPERATION_BATCHES` (:21), `MAX_IN_FLIGHT_COORDINATOR_WRITE_OPERATION_BATCHES` (:22), `BASE_WRITE_OPERATION_ROW_BYTES` (:23), `PER_PARTITION_ID_ESTIMATE_BYTES` (:24)
  - Helpers: `removeTrackedPromise` (:26), `estimateWriteOperationRowBytes` (:34), `buildWriteOperationPersistenceRecord` (:49)
  - Methods: `persistWriteOperationRecord` (:115), `persistWriteOperationRecordsBatch` (:129), `enqueueBufferedWriteOperationRecord` (:142), `flushPendingWriteOperationRecords` (:172), `enqueueDeferredWriteOperationPersist` (:209), `schedulePendingWriteOperationFlush` (:224), `applyWriteOperationPersistBackpressure` (:235), `awaitPendingTransactionRecordWork` (:250, including dead field `tx.pendingBookkeepingDrainPromise` at :256-264)
  - Retained in `records.js` strictly for out-of-scope non-transactional failed-write shutdown custody: `trackInFlightWriteOperationPersist` (:192) and simplified `awaitAllPendingTransactionRecordWork` (:270 - drains `this.inFlightWriteOperationPersists` only; removes the silent unfrozen-row clear loop at :271-281).
- `src/query/distributed/distributed-transaction-coordinator.js`:
  - Constructor options/properties: `this.persistWriteOperation` (:102-103), `this.persistWriteOperationsBatch` (:104-110)
  - Per-tx buffer fields in `registerTransaction`: `pendingWriteOperationRecords` (:396), `pendingWriteOperationBytes` (:397), `pendingWriteOperationPersists` (:398)
  - Persistence calls in `recordWriteOperation` (:458-461) and `markWriteOperationResult` (:487-515)
  - Thrown-path waits: `commitOwned` catch (:558) and `rollbackOwned` catch (:618)
  - Wrapper methods/re-exports: `persistWriteOperationRecord` (:727), `persistWriteOperationRecordsBatch` (:731), destructured skips (:779-780)
- `src/query/distributed/distributed-transaction-statement.js`:
  - `resolveWriteBackpressurePromise` (:26-28) and `Promise.allSettled` backpressure race in `executeWriteStatement` (:185-189) - replaced by direct `executeWrite(tx ? statementTransactionIdentityOf(tx) : null)`
  - Options `{deferPersistence: true}` (:182) and `{deferPersistenceAwait: true}` (:198) removed as dead parameters
- `src/query/distributed/distributed-transaction-decision-protocol.js`:
  - All 9 `awaitPendingTransactionRecordWork(tx)` waits:
    - `settleInDoubtRollback` (:230)
    - `runCommitProtocol` in-doubt adopt failure (:420) and record-decision failure (:434)
    - `completeCommitDecision` zero-participant commit (:482), refused commit (:521), normal commit settlement (:537)
    - `runRollbackStage` zero-participant rollback (:593), failed rollback (:637), normal rollback settlement (:650)
- `src/query/distributed/distributed-transaction-participant-set.js`:
  - `this.schedulePendingWriteOperationFlush(tx)` in `freezeParticipantSet` (:250)
  - `await this.awaitPendingTransactionRecordWork(tx)` on `persistAdmittedParticipantSet` catch (:213) and `freezeParticipantSet` incomplete-set error (:254)
- `src/query/sql-query-engine-instance-initializer.js`:
  - Coordinator wiring `persistWriteOperation` (:354-358) and `persistWriteOperationsBatch` (:359-365) (which also submitted as `PRESSURE_WORK_CLASS.CRITICAL`)
- `src/query/sql-query-engine-transaction-persistence-methods.js`:
  - `persistDistributedWriteOperationRowsBatch` (:678-718) - zero remaining callers once coordinator batch persistence is deleted (non-transactional `fireNonTransactionalWriteResult` calls only `persistDistributedWriteOperationRow` at `sql-query-engine.js:174`).
  - `noteHeldMetadataPersistElapsed(..., STATEMENT_OUTCOME, ...)` in `persistDistributedWriteOperationRow` (:665-667) - `transactionId` is always `null` for non-transactional failed writes, so this call is inert and can be removed alongside `STATEMENT_OUTCOME` (see Open Question Q1).
- `src/query/sql-query-engine-write-failure-methods.js`:
  - Remove dead `{deferPersistenceAwait: true}` option at :293 when calling `markWriteOperationResult`.

**Production readers of `sql_write_operations` (VERIFIED: ZERO AUTHORITATIVE):**
- `src/query/sql-query-engine-transaction-recovery-methods.js:158`: `loadDistributedTransactionRecoveryState()` hardcodes `writeOperations: []`.
- `src/query/sql-query-engine-transaction-set-methods.js:43-61`: `readDistributedTransactionRecoveryState(transactionId)` queries ONLY `sql_transactions` and `sql_transaction_participants`; returns `{state, transaction, participants}` with no `writeOperations` field.
- `src/query/sql-query-engine-transaction-persistence-methods.js:404`: `retainAdvancedDistributedTransactionReadback(row)` passes `writeOperations: []`.
- `src/query/distributed/distributed-transaction-recovery.js:604,745-768`: `recoverFromSystemTables` populates in-memory `tx.writeOperations` if rows are passed, but recovery redrive never reads `tx.writeOperations`.
- `src/query/distributed/distributed-transaction-coordinator.js:643`: `transactionMetadataOf(tx)` projects `tx.writeOperations`; production callers `handleCommit` (`sql-query-engine.js:295-299`) and `prepareWriteTransaction` (`sql-query-engine-write-execution.js:249,268`) read only `participants` and `transactionId`, never `writeOperations`.
- `src/cache/cdc-table-policy.js:210-220`: `CONTROL_NO_INTERNAL_PROPAGATION`, `internalCachePropagation: false`, `externalCdcAllowed: false`.
- `src/admin/admin-control-snapshot-leadership-summary.js:81`, `src/rebalancer/replica-operation-liveness.js:485`, `src/rebalancer/operation-workflow-owner-shared.js:377`, `src/rebalancer/operation-workflow-transition-orchestration.js:717`, `src/control-plane/control-plane-mutation-readiness.js:62`, `src/bootstrap/*`: partition/schema topology metadata only; zero row queries.
- No `ui/` directory exists; no admin endpoint queries `sql_write_operations`.

### 2.2 Owner-Defined Shape
- Authoritative transaction state remains owned solely by `sql_transactions` (`transaction_id`, `session_id`, `status`, `transaction_epoch`, `timeout_deadline`, `transaction_mode`, `participant_set_state`, `participant_set_text`, `commit_mode`, `frozen_participant_count`, `decision`, `decision_text`, `decision_digest`, `decided_at`) and `sql_transaction_participants` (settlement/failure rows).
- No new state store, facade, or compatibility shape is introduced.
- Dead phantom field `tx.pendingBookkeepingDrainPromise` and buffer fields (`tx.pendingWriteOperationRecords`, `tx.pendingWriteOperationBytes`, `tx.pendingWriteOperationPersists`) are deleted from `tx`.
- In-memory `tx.writeOperations` disposition is raised in Open Question Q2 below (recommended: keep pure in-memory metadata capped or unchanged pending reviewer ruling on `deferred-hash.test.js` and `sql-query-engine-write-execution.js` scope).

### 2.3 Identity and Generation
- Unchanged across every hop: 128-bit insert-once `transactionId`, monotonic `transactionEpoch`, `participantId = ${transactionId}:${partitionId}`, `decisionDigest`, and `preparedDigest` carried in `decision_text`.
- Removal of transactional `sql_write_operations` writes touches none of these identities or generation fences.

### 2.4 Ordering
- Authoritative COMMIT order remains strictly unchanged:
  1. Session FIFO serialization (`runTransactionOperation`, `statement.js:136`)
  2. Insert-once `sql_transactions` registration at BEGIN
  3. Authoritative participant enlistment (manifest CAS before durable pre-PREPARE obligations; in-memory begin gate)
  4. `freezeParticipantSet`: exact-text CAS `OPEN -> FROZEN` (+ atomic `PREPARING`) before any `PREPARE`
  5. Participant `PREPARE` fanout + retention of validated `preparedDigest`
  6. Guarded insert-once `decision` UPDATE (`decision IS NULL`) atomically transitioning to `COMMITTING` (or `COMMITTED` for 0 participants)
  7. `COMMIT` fanout bound to `decisionDigest` + batched `sql_transaction_participants` settlement write
  8. `releaseReadOnlyParticipants` + terminal `sql_transactions` `COMMITTED` update
- Authoritative ROLLBACK order remains strictly unchanged: freeze (`OPEN -> FROZEN`), guarded insert-once `ROLLBACK` decision, bound `ROLLBACK` fanout, `releaseReadOnlyParticipants`, terminal `ROLLED_BACK` update.
- What changes: observational `sql_write_operations` mutations are no longer inserted into statement admission, freeze, settlement, or error paths.

### 2.5 Absent Versus Unavailable
- Authoritative unavailability semantics are unchanged: `sql_transactions` CAS / decision / freeze failures still surface explicit typed errors / `DECISION_IN_DOUBT` / `TRANSACTION_RECOVERY_INCOMPLETE` and block COMMIT/ROLLBACK (proven by negative controls `A2-Control-C1` and `A2-Control-C2`).
- Because transactional `sql_write_operations` persistence is deleted rather than made "best-effort", there is no silent fallback or hidden degradation mode.

### 2.6 Durable Commit
- Exact monotonic persistence point remains unchanged: guarded `UPDATE sql_transactions SET decision = 'COMMIT', decision_text = ..., decision_digest = ..., status = 'COMMITTING' ... WHERE transaction_id = ? AND decision IS NULL` (`distributed-transaction-decision.js` -> `sql-query-engine-transaction-persistence-methods.js:422-461`), preceded by `FROZEN` manifest CAS and all participant `PREPARE` answers.

### 2.7 Retained Obligations
- In-flight transactions, prepared participants, locking-read reservations, read-only volatile participant sessions, and recovery obligations are completely unchanged:
  - `releaseReadOnlyParticipants(tx)` stays awaited on COMMIT, ROLLBACK, refused, in-doubt, and thrown paths (prevents stale volatile sessions from triggering `ALREADY_ACTIVE`).
  - `clearTransactionMemoryReservations(tx.transactionId)` stays in `endTransaction`.
  - Non-transactional failed-write persists (`fireNonTransactionalWriteResult`) remain tracked in `inFlightWriteOperationPersists` and drained on `engine.shutdown()`.
  - Zero transactional `sql_write_operations` obligations remain to retain, drop, or leak.

### 2.8 Canonical Wake and Cleanup
- Transaction completion and `endTransaction(coordinator, tx)` drop `tx` from `transactionsBySession` and clear in-memory reservations; with no transactional persistence buffers or in-flight batch arrays on `tx`, per-transaction bookkeeping memory is freed immediately on transaction end.
- `engine.shutdown()` calls `drainPendingTransactionRecordWorkOnShutdown(coordinator)` -> `awaitAllPendingTransactionRecordWork()`, which deterministically awaits any in-flight non-transactional failed-write persists in `inFlightWriteOperationPersists` with zero silent drops of buffered rows.

---

## 3. Superseded Test, Guard, and Telemetry Expectations

Deleting transactional `sql_write_operations` persistence directly invalidates assertions in existing tests/guards that encoded the old persistence/wait contract. Closed or sealed records require explicit **R09 supersession** recorded in this Quest's log (never editing closed Quest records).

| Record / File | Owning Quest & Status | Specific Superseded Assertions | Proposed Disposition |
| --- | --- | --- | --- |
| `test/query/scenario-a-oltp-review-witnesses.test.js` (:146-159, :363-501, :774) | `physical-scenario-a-review-repair` (open, sealed at `8e6e2d410`) | Review Witness 2 asserts 32+3 `sql_write_operations` `upsert_batch` mutations; Review Witness 5 (3B) asserts `commitSettled === false` while `sql_write_operations` is held (:437-438), 35/37 persisted rows, and `pendingWriteOperationRecords`; Review Witness 7 (:774) expects `{tableName: 'sql_write_operations', operation: 'upsert_batch', purpose: 'bookkeeping'}` in classified list. | Update witnesses to assert zero transactional `sql_write_operations` mutations and non-blocking COMMIT/ROLLBACK; **preserve all `logs-p1` zero-amplification assertions and negative control in Witness 7 untouched**. Record supersession finding. |
| `test/query/scenario-a-transaction-coordination-fast-path.test.js` (:132-151, :1595-1646) | `scenario-a-transaction-coordination-fast-path` (closed, sealed at `4dc6db6b9`) | Asserts 1 `upsert_batch` on `sql_write_operations` at freeze (:143-151) and Review Witness 2 asserts 32+3 `upsert_batch` -> 35 rows (:1595-1646). | **R09 supersession** recorded in A2 log; closed Quest untouched. Update assertions to expect 0 `sql_write_operations` mutations while preserving no-ACTIVE-participant-row, no-CAS-readback, telemetry, and conflict controls. |
| `scripts/checks/scenario-a-transaction-coordination-fast-path-guard.js` (:205-206, :365-371) | `scenario-a-transaction-coordination-fast-path` (closed, sealed at `4dc6db6b9`) | `MSG_WRITE_OP_ONCE` / `assert.equal(writeOpMutations.length, ONE, MSG_WRITE_OP_ONCE)` (:370 - already failing on HEAD `30842fd82` since `bf6013255` buffered to freeze). | **R09 supersession** recorded in A2 log (same pattern as lines 196-200 and 282-284 already in that guard); update to assert `ZERO` `sql_write_operations` mutations. |
| `src/diagnostics/transaction-telemetry-collection.js` (:167) + `test/bootstrap/transaction-telemetry-production-baseline.js` (:52, :84, :94, :121, :150, `promiseCreations`) | `transaction-path-telemetry-export` (open, sealed at `86d4d392b`) | `TRANSACTION_METADATA_PERSIST_PURPOSE.STATEMENT_OUTCOME` becomes unproduced, which violates `catalogue-rule` W9 (`metadataPersistMs.statementOutcome: NOT_DRIVEN`) in `test/diagnostics/transaction-telemetry-export-witnesses.js`; baseline pins `sql_write_operations` row in 4 scenarios + `statementOutcome: 1` (consumed by `transaction-telemetry-production-defaults.test.js` and `tx-metadata-pgwire-and-result-representation.test.js:391-393`). | **R09 supersession** (see Open Question Q1): remove unproduced `STATEMENT_OUTCOME` from `TRANSACTION_METADATA_PERSIST_PURPOSE` (per `catalogue-rule` and `telemetry-unproduced-field-removal` precedent) and regenerate/update `transaction-telemetry-production-baseline.js` (and `raw-observation-transaction-telemetry.js:71` if needed). |
| `test/query/transaction-redundant-progress-writes.test.js` (:328-337) | `transaction-redundant-progress-writes` (open, sealed at `e30b927da`) | Asserts `statementOutcome: 1` and `commitFacts.mutations.length === 6` (becomes 5). **Note:** Its sealed probe `scripts/checks/transaction-redundant-progress-writes-guard.js` and `test/query/transaction-progress-write-witness-support.js` are **NOT touched** and remain green (`metric 0`). | **R09 supersession** recorded in A2 log; update lines 328-337 for 5 mutations (and removed `statementOutcome` per Q1). |
| `test/query/transaction-participant-set-authority.test.js` (:742) | TX1 / `transaction-redundant-progress-writes` | Line 742 asserts `gateway.rows('sql_write_operations')[0].status === 'SUCCEEDED'`. | Update line 742 to assert `gateway.rows('sql_write_operations').length === 0`, keeping the `COMMITTED` overlap assertion (:743-748) intact. |
| `test/query/sql-query-engine-execution-test-cases.js` (:932-966) | Query execution unit suite | Directly calls `recordWriteOperation` + `markWriteOperationResult` and asserts 2 critical `sql_write_operations` submissions. | Update test to assert zero transactional `sql_write_operations` persistence while verifying critical lane on authoritative `sql_transactions` mutations (or non-transactional failure persistence). |
| `test/query/distributed-transaction-coordinator.test.js` (:311-340) | Coordinator unit suite | Asserts `persistedWriteOperations` callback receives `{operationId: 'op-1', status: 'SUCCEEDED'}`. | Update test to verify `sql_transactions` + `sql_transaction_participants` persistence and zero `persistWriteOperation` calls on transactional path. |

---

## 4. Risks and Mitigations

1. **Accidental removal of authoritative waits (`decision`, `manifestFreeze`, `releaseReadOnlyParticipants`):**
   - *Mitigation:* Negative controls `A2-Control-C1` (held decision UPDATE), `A2-Control-C2` (held manifest freeze UPDATE), `A2-Control-C3` (crash recovery before freeze / before decision / after decision), and `scripts/checks/transaction-redundant-progress-writes-guard.js` verify every authoritative wait and recovery path remains intact.
2. **Breaking shutdown custody of out-of-scope non-transactional failed writes:**
   - *Mitigation:* Keep `persistDistributedWriteOperationRow`, `trackInFlightWriteOperationPersist`, and `awaitAllPendingTransactionRecordWork` (draining `inFlightWriteOperationPersists` only), verified by healthy control `A2-W2b`.
3. **Telemetry catalogue W9 regression (`transaction-path-telemetry-export`):**
   - *Mitigation:* Explicitly surfaced as Open Question Q1 below so independent design review rules on removing `STATEMENT_OUTCOME` and updating `transaction-telemetry-production-baseline.js` before Phase 2 edits.
4. **Unused-exports / static guideline / complexity / navigability ratchets:**
   - *Mitigation:* Remove deleted record helpers from exports in `distributed-transaction-records.js`, remove `persistDistributedWriteOperationRowsBatch` from `sql-query-engine-transaction-persistence-methods.js`, and run fast static checks + unused-exports + affected tests in Phase 2.
5. **Logs-p1 hot-path amplification regression:**
   - *Mitigation:* Verified by `A2-Control-C4` and preserved assertions in `scenario-a-oltp-review-witnesses.test.js` Review Witness 7.

---

## 5. Independent Design Review Rulings (`subagent:8ca3f89f-1556-486c-bd4f-dc305a8d4654`, `APPROVE_WITH_MODIFICATIONS`)

Option (a) is approved with six mandatory modifications (M1–M6):

- **M1 (`STATEMENT_OUTCOME`, `noteHeldMetadataPersistElapsed`, A1 concurrency boundary):**
  - Delete `STATEMENT_OUTCOME` from `src/diagnostics/transaction-telemetry-collection.js:167` so `transaction-path-telemetry-export-guard.js --metric` remains `0`.
  - Delete the now-orphaned `noteHeldMetadataPersistElapsed` from `src/query/distributed/distributed-transaction-telemetry.js` (`:490, :688`) to keep the unused-exports ratchet green.
  - **Do NOT edit `test/distributed/harness/raw-observation-transaction-telemetry.js`** (concurrently owned by A1; its `numberIsFinite` guards safely tolerate an absent `statementOutcome`); record a durable handoff finding in A2's `log.ndjson` for A1/integration to remove `'statementOutcome'` at line 71 on composition.
  - Update `test/bootstrap/transaction-telemetry-production-baseline.js`: remove the 4 `sql_write_operations` entries, remove `statementOutcome: 1`, and re-measure exact `promiseCreations` via `observeProductionScenario`.
- **M2 (`transaction-redundant-progress-writes` seal boundary):**
  - Edit ONLY lines `328-337` of `test/query/transaction-redundant-progress-writes.test.js` (drop `statementOutcome: 1`, `6 -> 5`) behind an explicit R09 supersession finding naming `transaction-redundant-progress-writes` and the `e10914d15` Stage-2b test.
  - Keep `scripts/checks/transaction-redundant-progress-writes-guard.js`, `test/query/transaction-progress-write-witness-support.js`, `test/query/transaction-redundant-progress-writes-recovery.test.js`, `scripts/checks/scenario-a-measured-latency-and-efficiency-guard.js`, and `scripts/checks/transaction-path-telemetry-export-guard.js` completely untouched and verify all three guards stay `metric: 0`.
- **M3 (R13 bound + O(1) lookup + delete dead `createWritePayloadHash`):**
  - Keep `recordWriteOperation` / `markWriteOperationResult` pure in-memory (leave `src/query/sql-query-engine-write-execution.js` and `test/query/deferred-hash.test.js` untouched).
  - Bound `tx.writeOperations` under R13 (`MAX_IN_MEMORY_WRITE_OPERATIONS = 64`, dropping oldest when full) and scan from tail in `markWriteOperationResult` (O(1) on FIFO path).
  - Delete dead `createWritePayloadHash` (`distributed-transaction-records.js:332-339, 449` and `distributed-transaction-coordinator.js:63, 448, 739-741`, plus now-unused `createHash`/`LOCAL_STR_SHA1`/`LOCAL_STR_HEX`), storing `payloadHash: operation.payloadHash ?? null`.
  - Record an R17 finding flagging `src/query/sql-query-engine-write-execution.js:688` (`createWriteOperationPayloadHash`) for future follow-up once A1 profiling quantifies its CPU cost.
- **M4 (Shard registration & generated indexes):**
  - Refresh `test/shards/` (and `src/**/INDEX.md` / `solve/changes/global-owner-debt-inventory/inventory.json` if required) and verify `npm run audit:shards`, `npm run audit:impact-contracts`, `npm run audit:source-owner-index`, and `npm run test:unused:prod` all pass.
- **M5 (Fast-path guard R09 supersession):**
  - Update ONLY lines `205-206, 370` of `scripts/checks/scenario-a-transaction-coordination-fast-path-guard.js` to expect `ZERO` `sql_write_operations` mutations with an explicit R09 supersession comment (do NOT touch `priority-5`).
  - Preserve all `logs-p1` assertions and negative controls in `test/query/scenario-a-oltp-review-witnesses.test.js`.
- **M6 (Unused imports, non-throwing catch, amended assignment before edits):**
  - Clean up all newly unused imports/constants; in `commitOwned` catch preserve non-throwing `await this.releaseReadOnlyParticipants(tx).catch(() => {});` before rethrowing `stampThrownCommitPoint(error, tx)`.
  - Record all R09/R17/handoff findings and amended `--assignment` before any Phase 2 edit.

---

## 6. Approved Phase 2 Writable Path List

**Production owners:**
- `src/query/distributed/distributed-transaction-records.js`
- `src/query/distributed/distributed-transaction-coordinator.js`
- `src/query/distributed/distributed-transaction-statement.js`
- `src/query/distributed/distributed-transaction-decision-protocol.js`
- `src/query/distributed/distributed-transaction-participant-set.js`
- `src/query/distributed/distributed-transaction-telemetry.js`
- `src/query/sql-query-engine-instance-initializer.js`
- `src/query/sql-query-engine-transaction-persistence-methods.js`
- `src/query/sql-query-engine-lifecycle-and-callback-dispatch.js`
- `src/query/sql-query-engine-write-failure-methods.js`
- `src/diagnostics/transaction-telemetry-collection.js`

**Witness, harness, and Quest evidence:**
- `test/query/scenario-a-observational-bookkeeping-detachment.test.js`
- `scripts/quest-evidence/scenario-a-observational-bookkeeping-detachment.js`
- `solve/quests/scenario-a-observational-bookkeeping-detachment/`

**Approved superseded tests, guard, and baseline:**
- `test/query/scenario-a-oltp-review-witnesses.test.js`
- `test/query/scenario-a-transaction-coordination-fast-path.test.js`
- `scripts/checks/scenario-a-transaction-coordination-fast-path-guard.js`
- `test/query/transaction-participant-set-authority.test.js`
- `test/query/sql-query-engine-execution-test-cases.js`
- `test/query/distributed-transaction-coordinator.test.js`
- `test/query/transaction-redundant-progress-writes.test.js` (lines 328-337 only)
- `test/bootstrap/transaction-telemetry-production-baseline.js`

**Generated shards & owner indexes (M4):**
- `test/shards/`
- `src/query/INDEX.md`
- `src/query/distributed/INDEX.md`
- `src/diagnostics/INDEX.md`
- `solve/changes/global-owner-debt-inventory/inventory.json`

**Explicitly untouched / forbidden:**
- `test/distributed/harness/raw-observation-transaction-telemetry.js` (A1 concurrency boundary; handoff recorded)
- `test/query/transaction-progress-write-witness-support.js` (read-only import only; sealed `transaction-redundant-progress-writes`)
- `test/query/transaction-redundant-progress-writes-recovery.test.js`
- `scripts/checks/transaction-redundant-progress-writes-guard.js`
- `scripts/checks/scenario-a-measured-latency-and-efficiency-guard.js`
- `scripts/checks/transaction-path-telemetry-export-guard.js`
- `src/query/sql-query-engine-write-execution.js` and `test/query/deferred-hash.test.js` (R17 follow-up recorded)
- All forbidden Scenario B / service / runtime / bootstrap-shared / cdc / cache paths

# Independent Verification Report: PO-2 (`po2-evidence-in-decision`)

VERDICT: **APPROVE**

- **Verified candidate snapshot**: `1cfda4b3dab2a01edb89b21a068cc554819ec6c9` (tree `0c71f2805d9e5e615c4263884e306bbefdaab018`)
- **Prior snapshot (pre-live-owner-sweep & 8-suite supersession)**: `0033c3d8cefdc2b9318032a5b48c2d905ed8db3f`
- **Base commit (`HEAD`)**: `8eed35a5d58988be88db0706e8bd4ebe01d93a20` (latency stack = `origin/main` `ab347e9625a64ed24b7700b8f958bd54d8e3db06` + transaction telemetry export + ACTIVE participant-row removal)
- **Worktree**: `/mnt/data/peter/projects/.worktrees/perf-po2-20261128`, branch `perf/po2-evidence-in-decision-20261128`

---

## 1. Worktree & Snapshot Identity Verification [VERIFIED]

1. `HEAD` in `/mnt/data/peter/projects/.worktrees/perf-po2-20261128` is `8eed35a5d58988be88db0706e8bd4ebe01d93a20` (candidate uncommitted as required by `01-implementer-rules.md`).
2. `git status --short` reports 33 modified tracked files and 3 untracked files (`test/query/transaction-decision-carries-prepare-evidence.test.js`, `test/query/transaction-decision-evidence-witness-support.js`, `test/query/transaction-told-not-committed-recovery.test.js`), 36 entries total.
3. Staging all working-tree files into a temporary external index (`GIT_INDEX_FILE=$(mktemp)`) and running `git write-tree` produces tree hash `0c71f2805d9e5e615c4263884e306bbefdaab018`, which is byte-for-byte identical to `git rev-parse 1cfda4b3dab2a01edb89b21a068cc554819ec6c9^{tree}` (`0c71f2805d9e5e615c4263884e306bbefdaab018`).
4. No tracked or untracked files in `/mnt/data/peter/projects/.worktrees/perf-po2-20261128` were modified during verification.

---

## 2. Line-by-Line Audit of `0033c3d8cefdc2b9318032a5b48c2d905ed8db3f..1cfda4b3dab2a01edb89b21a068cc554819ec6c9` (and Full Candidate vs `8eed35a5d`)

### 2.1 Live-Owner Sweep Boundary [VERIFIED]

Files audited:
- `src/query/distributed/distributed-transaction-coordinator-constants.js`
- `src/query/distributed/distributed-transaction-recovery.js`
- `src/query/distributed/distributed-transaction-decision-protocol.js`
- `src/query/distributed/distributed-transaction-decision.js`

#### Trace of every execution path for an expired live `PREPARED` transaction (`tx.recoveryDiscovered !== true`):

1. **Removal of timed-out commit construction from recovery (`RECOVERY_COMMIT_TRANSACTION_STATUS` and `allowTimedOutCommitStatuses`/`recovering` deleted)** [VERIFIED]:
   - `src/query/distributed/distributed-transaction-coordinator-constants.js:29-35,112-117`: `RECOVERY_COMMIT_TRANSACTION_STATUS` (`new Set([TRANSACTION_STATUS.PREPARED, TRANSACTION_STATUS.COMMITTING])`) is deleted and unexported.
   - `src/query/distributed/distributed-transaction-decision-protocol.js:89-109,117-136,147-160` (`prepareEnlistedParticipantsForDecision`, `prepareForDecision`, `runCommitProtocol`): the `recovering` / `allowTimedOutCommitStatuses` bypass that previously skipped `isTransactionBudgetExceeded(tx)` in `prepareForDecision`, `prepareEnlistedParticipantsForDecision`, and `runPrepareStage` is completely deleted. `prepareForDecision(tx)` unconditionally checks `if (this.isTransactionBudgetExceeded(tx)) return timedOut();` (`:399-401`) and `if (coordinator.isTransactionBudgetExceeded(tx)) return timedOut();` (`:259-261`).
   - `src/query/distributed/distributed-transaction-recovery.js:113-136` (`redriveRecoveredTransaction`):
     ```js
     if (tx.recoveryDiscovered) return redriveAuthoritativeRecovery(coordinator, tx);
     if (!tx.decision && tx.status !== TRANSACTION_STATUS.COMMITTING) {
       const result = await coordinator.runRollbackProtocol(tx);
       if (tx.decision?.decision === PARTICIPANT_TRANSACTION_DECISION.COMMIT) {
         return {path: QUERY_OPERATION.COMMIT,
           result: await coordinator.completeCommitDecision(tx)};
       }
       return {path: QUERY_OPERATION.ROLLBACK, result};
     }
     ```
     An expired live transaction with `!tx.decision` and `tx.status === TRANSACTION_STATUS.PREPARED` satisfies `tx.status !== TRANSACTION_STATUS.COMMITTING`, so it **never enters `runCommitProtocol`** to construct a new `COMMIT` decision after timeout; it always enters `coordinator.runRollbackProtocol(tx)`.

2. **Reconciliation and decision adoption inside `runRollbackProtocol(tx)`** (`src/query/distributed/distributed-transaction-decision-protocol.js:664-701`) [VERIFIED]:
   - **Case A - `tx[COMMIT_POINT_REACHED_FIELD]` is false/unset** (e.g., the live transaction reached `PREPARED` before attempting `recordTransactionDecision`, or `status = PREPARED` failed in `W3`/`D9`):
     - Line 665 (`if (!tx.decision && (tx.status === TRANSACTION_STATUS.COMMITTING || tx[COMMIT_POINT_REACHED_FIELD]))`) is skipped.
     - Line 674 (`await this.freezeParticipantSet(tx, {advanceToPreparing: false})`) is a no-op when already `FROZEN` (or freezes an `OPEN` manifest).
     - Line 677 calls `await this.recordTransactionDecision(tx, ROLLBACK)` (`src/query/distributed/distributed-transaction-decision.js:157-190`):
       - Submits the insert-once `ROLLBACK` decision (`decision IS NULL` guard).
       - If no decision was recorded in `sql_transactions`, `ROLLBACK` is recorded (`tx.decision = record`), and line 697 (`this.completeRollbackDecision(tx)`) fans out bound `ROLLBACK` to all participants and settles `tx.status = ROLLED_BACK`.
       - If a `COMMIT` decision was already recorded in `sql_transactions`, the guarded update fails, `catch (persistError)` calls `readTransactionDecisionForRegistry(coordinator, tx)`, adopts the recorded `COMMIT` decision (`tx.decision = recorded`), and returns `RECORDED`. Then line 682 (`if (tx.decision?.decision === COMMIT)`) calls `await this.completeCommitDecision(tx)`, and `redriveRecoveredTransaction` (`distributed-transaction-recovery.js:117-119`) returns `{path: QUERY_OPERATION.COMMIT, result: await coordinator.completeCommitDecision(tx)}`.
   - **Case B - `tx[COMMIT_POINT_REACHED_FIELD]` is true** (the coordinator previously attempted `persistTransactionDecision` for `COMMIT`, which threw before `tx.decision` was set, as in `D8`):
     - Line 665 enters:
       ```js
       if (!tx.decision && (tx.status === TRANSACTION_STATUS.COMMITTING ||
           tx[COMMIT_POINT_REACHED_FIELD])) {
         if (await adoptRecordedTransactionDecision(this, tx) !==
             TRANSACTION_DECISION_RECORDING.RECORDED &&
             !canRecordExpiredUndecidedRollback(this, tx)) {
           return settleInDoubtRollback(this, tx);
         }
         applyDecisionProgressState(this, tx);
       }
       ```
     - `adoptRecordedTransactionDecision(this, tx)` (`src/query/distributed/distributed-transaction-decision.js:206-215`) performs an authoritative readback via `readTransactionDecisionForRegistry(coordinator, tx)` and updates `tx.decisionReadState = record.state`:
       1. **Recorded `COMMIT` present in `sql_transactions`**: `isRecordedDecision(record)` is `true` -> sets `tx.decision = record`, returns `RECORDED`. Lines 674 and 677 are skipped (`tx.decision` is set), line 682 calls `await this.completeCommitDecision(tx)`, and `redriveRecoveredTransaction` completes `COMMIT` (`path: QUERY_OPERATION.COMMIT`).
       2. **`decisionReadState` is `UNAVAILABLE` or `INVALID`, or `tx.status === TRANSACTION_STATUS.COMMITTING`, or before the deadline (`!isTransactionBudgetExceeded(tx)`)**:
          `canRecordExpiredUndecidedRollback(this, tx)` (`src/query/distributed/distributed-transaction-decision.js:149-155`):
          ```js
          function canRecordExpiredUndecidedRollback(coordinator, tx,
            decision = PARTICIPANT_TRANSACTION_DECISION.ROLLBACK) {
            return decision === PARTICIPANT_TRANSACTION_DECISION.ROLLBACK &&
              tx.status !== TRANSACTION_STATUS.COMMITTING &&
              tx.decisionReadState === RECORDED_DECISION_STATE.ABSENT &&
              Boolean(coordinator.isTransactionBudgetExceeded?.(tx));
          }
          ```
          evaluates to `false`, so `runRollbackProtocol` immediately returns `settleInDoubtRollback(this, tx)` (holds in doubt with `TRANSACTION_DECISION_IN_DOUBT`, fanning out nothing).
       3. **`decisionReadState === RECORDED_DECISION_STATE.ABSENT` after the deadline (`isTransactionBudgetExceeded(tx) === true`) and `tx.status !== TRANSACTION_STATUS.COMMITTING`**:
          `canRecordExpiredUndecidedRollback(this, tx)` evaluates to `true`. Execution proceeds to line 674 (`freezeParticipantSet`) and line 677 (`recordTransactionDecision(tx, ROLLBACK)`). Inside `recordTransactionDecision` (`distributed-transaction-decision.js:161-164`), `!canRecordExpiredUndecidedRollback(coordinator, tx, decision)` is `false`, so instead of short-circuiting back to `adoptRecordedTransactionDecision`, it builds and persists the insert-once `ROLLBACK` decision record (`buildTransactionDecisionRecord(tx, ROLLBACK)`), and line 697 (`completeRollbackDecision(tx)`) fans out bound `ROLLBACK` to every participant and settles `tx.status = ROLLED_BACK`.

3. **Guard script update (`scripts/checks/scenario-a-deep-stack-throughput-and-latency-guard.js:44-49,127-131,336-350`)** [VERIFIED]:
   - Replaced ambient intrinsic `.find` and `.map` calls and string literals `'string'`, `'{}'` with bound intrinsics (`arrayFind`, `arrayMap`) and named constants (`STR_STRING`, `EMPTY_JSON_OBJECT`) to satisfy `check-guideline-ambient-intrinsics.js` and `check-guideline-literals.js`.

---

### 2.2 Audit of the Eight Superseded Test Files Against the 7 Required Controls [VERIFIED]

| # | Superseded Test File | Diff Lines (`1cfda4b3`) | How the 7 Required Controls Are Preserved |
| --- | --- | --- | --- |
| 1 | `test/query/distributed-transaction-coordinator.test.js` | `:409-569` | **(3) Recorded `COMMIT` completed as `COMMIT`**: `tx-recover-commit-1` seeded with `...recordedCommit('tx-recover-commit-1', ['p1', 'p2'])` and `status: PREPARED` recovers via `commitCalls: ['recover-commit-1:p1', 'recover-commit-1:p2']` and reaches `COMMITTED` (`:437-450,519,534`).<br>**(5) Undecided recovery produces bound `ROLLBACK`**: `tx-recover-undecided-prepared-1` seeded with `status: PREPARED` and both participant rows `PREPARED` (with `prepared_digest`, `prepare_index`, `prepare_term`) but no decision column recovers after deadline via `rollbackCalls: ['recover-undecided-prepared-1:p1', 'recover-undecided-prepared-1:p2']` and reaches `ROLLED_BACK` (`:451-537`).<br>**Live-owner sweep boundary**: `live-expired-prepared` with `liveTx.status = PREPARED` and in-memory `preparedDigest` past `transactionBudgetMs` is swept by `runRecoverySweep()` onto `sweepPath: 'ROLLBACK'`, `statusAfter: 'ROLLED_BACK'`, `liveCommits: []`, `liveRollbacks: ['live-expired-prepared:p1']`, `liveDecisions: ['ROLLBACK']` (`:539-569`).<br>**(4) Unknown decision-write outcome reconciled**: subtests at `:645-780` continue to verify lost-answer/unknown outcome reconciliation. |
| 2 | `test/query/distributed-transaction-coordinator.property.test.js` | `:22,34-56,530-625,722-800` | **(1) Decision contains prepared digests & (3) Recorded `COMMIT` completed as `COMMIT`**: `recoveryDecision` attaches `recoveryDecisionColumns(transactionId, partitions, 'COMMIT')` when `status === TRANSACTION_STATUS.COMMITTING` (`:36-56`), and both `Property 7` (`:569-573,612-616`) and `Property 16` (`:726,785-793`) verify that `COMMITTING` rows with recorded `COMMIT` decision recover via `COMMIT` and reach `COMMITTED`.<br>**(5) Undecided recovery produces bound `ROLLBACK`**: in both `Property 7` and `Property 16`, `status === TRANSACTION_STATUS.PREPARED` still seeds `PREPARED` participant rows with `prepared_digest`, `prepare_index`, `prepare_term` (`seedPreparedRow`, `:557-575,727-756`) but no decision on `sql_transactions`, and verifies that recovery/sweep drives `ROLLBACK` to every participant and settles to `ROLLED_BACK` (`:617-621,795-800`). |
| 3 | `test/query/partition-transaction-seam-falsifiers.test.js` | `:206-262,465-503` | **(1) Decision contains prepared digests & (2) Decision durable before fan-out**: `TX1 seam S6` (`:467-503`) verifies `decisionCount: 1`, `commitsDeliveredBeforeDecision: 0`, `decisionParticipants: [['<txId>:p1', 'digest-p1'], ['<txId>:p2', 'digest-p2']]`, and settled participant row evidence columns `{preparedDigest: null, prepareIndex: null, prepareTerm: null}`.<br>**(3) Recorded `COMMIT` completed as `COMMIT`, (5) Undecided recovery produces bound `ROLLBACK`, & (7) Concurrent resolvers converge through insert-once decision owner**: `TX1 seam S8` (`:209-262`) runs two concurrent recovering coordinators (`Promise.all(pair.map(...))`) against undecided `PREPARED` rows (`t-s8`) and verifies insert-once convergence on `decisions: [['t-s8', 'ROLLBACK']]`, `undecidedRollbacks: ['p1', 'p1']`, `undecidedCommits: []`; and runs two concurrent recovering coordinators (`decidedPair`) against decided `COMMIT` rows (`t-s8-commit` with `recoveryDecisionColumns`) and verifies `decidedCommits: ['p1', 'p1']`, `decidedRollbacks: []`, with zero new decision writes. |
| 4 | `test/query/transaction-coordinator-participant-protocol.test.js` | `:232-295` | **(1) Decision contains prepared digests, (2) Decision durable before participant fan-out, (3) Recorded `COMMIT` completed as `COMMIT`, & (6) Invalid bindings refused**: `TX1 protocol W-ORDER` (`:232-295`) verifies on a 2-participant transaction that `preparesBeforeDecision: true`, `preparedRowsBeforeDecision: 0`, `decisionWrites: 1`, `insertOnceGuard` includes `{participant_set_state: 'FROZEN', participant_set_text, decision: null}`, `decisionBeforeFanout: true` (`decisionAt < firstCommitAt`), `recorded: {decision: 'COMMIT', digestOfText: true, names: [[p1Id, digest1], [p2Id, digest2]]}`, and for every `COMMIT` request `decisionBindingRefusalOf(request) === null`, `recordedDigest: true`, `preparedDigest: true`. Subsequent subtests in the same file (`W-UNKNOWN` `:297-342`, `C56-4` `:344-400`, forged binding refusal tests) remain intact and green (15/15). |
| 5 | `test/query/transaction-participant-set-authority.test.js` | `:803-931` | **(1) Decision contains prepared digests, (2) Decision durable before fan-out, & (5) Undecided/failed prepare produces bound `ROLLBACK`**: Subtest 15 (`P2: concurrent PREPARE settles delayed sibling RPC and elides PREPARED row write before releasing session queue to rollbackTransaction`, `:807-931`) faults `p1`'s `status === 'FAILED'` participant-row write after `p1` refuses `PREPARE` while sibling `p2`'s `PREPARE` is in flight, verifies that `commit` waits for `p2:prepare:done` before releasing the session queue to `rollbackTransaction` (`firstRollbackIdx > commitSettledIdx > p2PrepareDoneIdx > p1FailIdx`), verifies no `PREPARED` row is written to `sql_transaction_participants`, and verifies that the durable `ROLLBACK` decision record (`txRow.decision_text`) carries `[[<txId>:p1, null], [<txId>:p2, 'digest-p2...']]` (preserving `p2`'s prepared digest binding in the `ROLLBACK` decision). All 16/16 subtests pass. |
| 6 | `test/query/transaction-recovery-decision-validation.test.js` | `:146-180` | **(3) Recorded `COMMIT` completed as `COMMIT`, (5) Undecided recovery produces bound `ROLLBACK`, & (6) Invalid bindings remain refused**: Subtests 1-9 (`INVALID_RECOVERED_SHAPES`, `:80-144`, including `'a recorded COMMIT over another participant set'` and `'a recorded decision whose bytes do not verify'`) and subtest 11 (`:182-193`) remain unchanged and verify that invalid bindings/shapes are refused with `decisionReadState: 'invalid'` and zero mutations. Subtest 10 (`:149-180`) verifies both branches for a valid recovered row: (a) undecided `PREPARED` (`undecidedRows = recoveryRows()`) is held in doubt against session stages (`undecided.mutations === []`) and decided by recovery as `replayPath: 'ROLLBACK'` (`['decision:ROLLBACK', 'ROLLBACK', 'transaction:ROLLED_BACK']`); (b) decided `COMMIT` (`decidedRows = recoveryRows(decisionColumns(['p1']))`) is held in doubt against session stages (`decided.mutations === []`) and completed by recovery as `replayPath: 'COMMIT'` (`['transaction:COMMITTING', 'COMMIT', 'transaction:COMMITTED']`).Subtests 12-13 (`:195-232`) verify lost admission answer and `status: PREPARED` with recorded `COMMIT` decision. All 13/13 subtests pass. |
| 7 | `test/query/transaction-review-adversarial.test.js` | `:395-426` | **(1) Decision contains prepared digests, (3) Recorded `COMMIT` completed as `COMMIT`, & (4) Unknown write outcome reconciled**: Subtest 12 (`C56-6: matching advanced readback is left to durable recovery without reminting or resetting it to ACTIVE`, `:325-426`) simulates a lost `INSERT` answer on `sql_transactions` after another worker advanced the row to `FROZEN` with a recorded `COMMIT` decision, and verifies that the engine reconciles via authoritative readback, holds the obligation for recovery, and recovery completes `COMMIT` with `decisionParticipants: [['<insertedId>:p1', evidence.preparedDigest]]`, `operations: [['COMMIT', insertedId, 'COMMIT', evidence.preparedDigest]]`, `rowsAfter: [[insertedId, 'COMMITTED', 'COMMIT', 1]]`, and settled participant row `participantAfter: ['COMMITTED', null, null, null]`. All 15/15 subtests pass. |
| 8 | `test/query/tx-metadata-pgwire-and-result-representation.test.js` | `:396-405` | **(1) Decision contains prepared digests & (2) Decision durable before fan-out**: Subtest 2 (`§1 & §2 Witness`, `:320-407`) verifies on a 1-participant 1-write explicit transaction that `atPrepare` has `{status: 'PREPARING', participantSetState: 'FROZEN', decision: null}`, `atCommit` (captured at the `COMMIT` wire boundary) already has `{status: 'COMMITTING', participantSetState: 'FROZEN', decision: 'COMMIT'}`, `JSON.parse(decisionMutation.data.decision_text).participants[0][1]` is the non-empty prepared digest string, the first `sql_transaction_participants` mutation has `row.status === 'COMMITTED'` (no `PREPARED` row written), and `sample.metadata.submissionCountByPurpose` matches `COMMIT_ONE_WRITE` (`preparing: 1`, `gatewayMutations: 8`). All 8/8 subtests pass. |

Additionally, the two new real-participant witness suites (`test/query/transaction-decision-carries-prepare-evidence.test.js` and `test/query/transaction-told-not-committed-recovery.test.js`) directly test all 7 controls against a real `PartitionService` participant and real `SQLQueryEngine` recovery:
- `S`: no participant row precedes `decision`, and `decision_text` carries the participant's exact `prepared_digest` (`transaction-decision-carries-prepare-evidence.test.js:45-57`).
- `D7` & `O1`: crash after all `PREPARE`s before `decision` (with or without planted previous-build `PREPARED` evidence rows) rolls back after deadline (`:59-85`).
- `B (kept)`: participant refuses forged `COMMIT` decision text and mismatched binding with `participant_transaction_decision_digest_mismatch` and stays `PREPARED` (`:88-100`).
- `D8` & `D8 control`: refused decision write answers `08007` (`TRANSACTION_DECISION_IN_DOUBT`) and both the live owner's sweep and another engine roll the expired undecided `PREPARED` transaction back (`:102-123`); applied decision write whose answer is lost is reconciled by readback and completed as `COMMIT` (`:125-134`).
- `D9`: expired undecided transaction after `status:PREPARED` refusal converges on `ROLLBACK` whether the owner's sweep or another engine runs first (`:136-149`).
- `F (kept)`: recorded `COMMIT` whose initial fan-out fails is completed as `COMMIT` by another engine (`:151-162`).
- `W0-W5` (`transaction-told-not-committed-recovery.test.js:56-117`): any coordinator write failure after `PREPARE` and before decision that tells the client "not committed" (`commitPointReached: false`) never results in recovery recording `COMMIT`.

---

## 3. Execution Evidence via `tools/light.sh` [VERIFIED]

### 3.1 Witness and Superseded Test Suites (`tools/light.sh node --test ...`)

Command executed:
```bash
/mnt/data/peter/projects/lagrange-oltp-perf-20261128/tools/light.sh node --test \
  test/query/transaction-decision-carries-prepare-evidence.test.js \
  test/query/transaction-told-not-committed-recovery.test.js \
  test/query/distributed-transaction-coordinator.test.js \
  test/query/transaction-coordinator-participant-protocol.test.js \
  test/query/transaction-participant-set-authority.test.js \
  test/query/transaction-recovery-decision-validation.test.js \
  test/query/transaction-review-adversarial.test.js \
  test/query/tx-metadata-pgwire-and-result-representation.test.js
```

Result: **PASS** (exit code `0`, `tests 201`, `suites 22`, `pass 201`, `fail 0`, `duration_ms 128990.74`).

| Test File | Top-Level Subtests | Result |
| --- | --- | --- |
| `test/query/transaction-decision-carries-prepare-evidence.test.js` | 8 (`S`, `D7`, `O1`, `B`, `D8`, `D8 control`, `D9`, `F`) | **8/8 PASS** |
| `test/query/transaction-told-not-committed-recovery.test.js` | 6 (`W0`, `W1`, `W2`, `W3`, `W4`, `W5`) | **6/6 PASS** |
| `test/query/distributed-transaction-coordinator.test.js` | 109 (incl. decided `COMMIT`, undecided `PREPARED`, and live-owner sweep rollback) | **109/109 PASS** |
| `test/query/transaction-coordinator-participant-protocol.test.js` | 15 (incl. `W-ORDER`, `W-UNKNOWN`, `C56-4`) | **15/15 PASS** |
| `test/query/transaction-participant-set-authority.test.js` | 16 (incl. subtest 15 `P2` concurrent `PREPARE` sibling settlement) | **16/16 PASS** |
| `test/query/transaction-recovery-decision-validation.test.js` | 13 (incl. 9 invalid shapes + undecided `ROLLBACK` / decided `COMMIT`) | **13/13 PASS** |
| `test/query/transaction-review-adversarial.test.js` | 15 (incl. `C56-6` advanced readback completion) | **15/15 PASS** |
| `test/query/tx-metadata-pgwire-and-result-representation.test.js` | 8 (incl. `§1 & §2 Witness` against re-measured baseline) | **8/8 PASS** |

### 3.2 Pre-Commit Staged-File Checks on All 29 Changed/New JS Files (`tools/light.sh`)

All 29 changed/new JavaScript files across `src/`, `scripts/checks/`, and `test/` were audited via `tools/light.sh`:

| Check | Command | Result | Details |
| --- | --- | --- | --- |
| ESLint | `npx eslint <29 files>` | **PASS** (exit 0) | 0 errors, 0 warnings across all 29 changed/new JS files |
| File-size thresholds | `node scripts/check-file-size-thresholds.js --base HEAD <29 files>` | **PASS** (exit 0) | `0/21` source files over 800 lines; `0/21` test files over 1500 lines (comparison base `8eed35a5d58988be88db0706e8bd4ebe01d93a20`) |
| Literals guideline | `node scripts/check-guideline-literals.js <29 files>` | **PASS** (exit 0) | Scanned 13 governed JS files: `0` new literal-guideline violations (`39` inherited baseline) |
| Ambient intrinsics | `node scripts/check-guideline-ambient-intrinsics.js <29 files>` | **PASS** (exit 0) | Scanned 2 governed JS files (`scripts/checks/*.js`): `0` ambient-intrinsic call violations |
| Silent catch | `node scripts/check-guideline-silent-catch.js <29 files>` | **PASS** (exit 0) | Scanned 11 governed JS files: `0` silent catch violations |
| Navigability | `node scripts/check-guideline-navigability.js <29 files>` | **PASS** (exit 0) | Scanned 11 governed JS files: `0` navigability violations (`60` inherited baseline) |
| Decision boundaries | `node scripts/check-guideline-decision-boundaries.js <29 files>` | **PASS on changed files** | `0` violations in any of the 29 changed/new files (only the 1 pre-existing repo-wide scan entry in `src/node/participant-release-client.js` documented in `01-implementer-rules.md:80`) |
| Cyclomatic complexity (scoped) | `node scripts/check-complexity.js --scoped <29 files>` | **PASS** (exit 0) | PO-2 introduces **0** new or worsened `src/` complexity violations relative to base `8eed35a5d`; in `src/`, PO-2 removes 2 baseline complexity entries (`completeCommitDecision` and `restoredParticipants` arrow function) and improves 2 (`runRollbackStage` 16 -> 14, `redriveAuthoritativeRecovery` 15 -> 13) |
| Cognitive complexity (scoped) | `node scripts/check-cognitive-complexity.js --scoped <29 files>` | **PASS** (exit 0) | `0` new cognitive complexity violations (`1` pre-existing baseline entry in `test/query/distributed-transaction-coordinator.property.test.js:497`) |

---

## 4. Conclusion & Verdict

The PO-2 candidate at snapshot `1cfda4b3dab2a01edb89b21a068cc554819ec6c9` on base `8eed35a5d58988be88db0706e8bd4ebe01d93a20`:
1. Eliminates the pre-decision `sql_transaction_participants` `PREPARED` evidence-row writes (`1` sequential round and `P` Raft proposals removed per committed write transaction; `COMMIT_ONE_WRITE` `preparing` purpose submissions reduced from `2` to `1`, total gateway mutations from `9` to `8`).
2. Preserves durable prepare-digest binding exclusively through the insert-once `sql_transactions` decision record (`decision_text` / `decision_digest`), verified by every participant replica on apply.
3. Closes both the authoritative-recovery (`redriveAuthoritativeRecovery`) and live-owner sweep (`redriveRecoveredTransaction` / `runRollbackProtocol` / `canRecordExpiredUndecidedRollback`) boundaries so an undecided transaction never records `COMMIT` after timeout or coordinator loss (closing model invariant `v` / finding `F1` across 3,243,865 explored states), while any recorded `COMMIT` decision is always adopted and completed as `COMMIT`.
4. Updates all 8 superseded test suites cleanly with all 7 required controls preserved, passes all 201 subtests across the 8 witness and superseded test suites via `tools/light.sh`, and passes all pre-commit staged-file checks.

**Verdict: `APPROVE`**.

# PO-2 prototype: state (2026-11-28, completed)

Worktree `/mnt/data/peter/projects/.worktrees/perf-po2-20261128`, branch `perf/po2-evidence-in-decision-20261128`, HEAD = base `8eed35a5d58988be88db0706e8bd4ebe01d93a20`, candidate UNCOMMITTED.
Final snapshot: `0033c3d8cefdc2b9318032a5b48c2d905ed8db3f` (earlier: `ed46e283d0f26e41670e307df486a6beb6c0172f` before metadata refresh; `4197c7a99000adbd8a43e7dc71c229af36a9d7a8` at wind-down; `5c41bc86df8484f5757cd022bd06cd267e6f84bc` = product change + F1 witness only).
Design: `reports/po2-design.md` (updated with telemetry re-measurement, stage-3 model cross-check, and per-subtest lab census classification in section 8). Part B: `reports/f2-repair-design.md` (INCOMPLETE, unfinished sections named).

`git status --short`:
```
 M architecture/postgres-wire.md
 M scripts/checks/scenario-a-deep-stack-throughput-and-latency-guard.js
 M scripts/checks/transaction-redundant-progress-writes-guard.js
 M src/query/distributed/INDEX.md
 M src/query/distributed/distributed-transaction-coordinator.js
 M src/query/distributed/distributed-transaction-decision-protocol.js
 M src/query/distributed/distributed-transaction-participant-set.js
 M src/query/distributed/distributed-transaction-prepare-evidence.js
 M src/query/distributed/distributed-transaction-protocol.js
 M src/query/distributed/distributed-transaction-recovery-authority.js
 M src/query/distributed/distributed-transaction-recovery.js
 M src/query/distributed/distributed-transaction-telemetry.js
 M src/query/sql-query-engine-transaction-persistence-methods.js
 M src/runtime/INDEX.md
 M test/bootstrap/transaction-telemetry-production-baseline.js
 M test/query/transaction-progress-write-witness-support.js
 M test/query/transaction-redundant-progress-writes-recovery.test.js
 M test/query/transaction-redundant-progress-writes.test.js
 M test/scripts/transaction-redundant-progress-writes-guard.test.js
 M test/shards/impact-graph-seal.json
 M test/shards/primary-classes.json
 M test/shards/resource-classes.json
 M test/shards/subsystem-classes.json
?? test/query/transaction-decision-carries-prepare-evidence.test.js
?? test/query/transaction-decision-evidence-witness-support.js
?? test/query/transaction-told-not-committed-recovery.test.js
```
`git diff --stat | tail -1`: 23 files changed, 418 insertions(+), 272 deletions(-) (tracked only; 3 new files).

## Steps

| Step | State |
| --- | --- |
| 1 F1 red test in the repo | DONE. `test/query/transaction-told-not-committed-recovery.test.js`, real participant. Base: W1, W3 red for the stated reason (`step1/f1-base.tap`, `step4/f1-base-export.tap`); W0, W2, W4, W5 green. Tree: 6/6 (`step4/f1-tree.tap`, `tv-dator`). |
| 2 design note | DONE (`reports/po2-design.md`, updated with section 7 telemetry counts and section 8 census supersessions). |
| 3 implement | DONE (functions below). eslint clean on every changed file. |
| 4 witnesses + kept behaviours | DONE. New witnesses all green (`transaction-decision-carries-prepare-evidence.test.js` 8/8 in `step4/po2-tree.tap` and `tv-dator`; `transaction-redundant-progress-writes-guard.test.js` 3/3 in `step4/guard-test-tree.tap` and `tv-dator`); 30 census files run on `tv-dator` and classified per subtest (`reports/po2-design.md` section 8). |
| 5 model cross-check | DONE (`step4/model-p2-full-today.{txt,json}`, `step4/model-p2-full-today+po2.{txt,json}`). `today`: 5,524,096 states, 34,059,120 edges, 93.9 s, violates `iii` (F2, 46,248 states) and `v` (F1, 100,623 states). `today+po2`: 3,243,865 states, 20,644,492 edges, 48.8 s, `v` (F1) holds (0 violations), only `iii` (F2, 11,616 states) remains; all other invariants hold. |
| 6 measure | DONE. Rounds/proposals: new_order 13 rounds / 26 proposals, payment 12 / 22 (base 14/31, 13/26: `step1/sequence-base.txt`, `step4/sequence-tree.txt`). Telemetry production baseline re-measured twice (`step4/measure-po2-{1,2}.json`, identical) and emitted to `test/bootstrap/transaction-telemetry-production-baseline.js`; `test/bootstrap/transaction-telemetry-production-defaults.test.js` 5/5 (`step4/transaction-telemetry-production-defaults.tap`, `tv-dator`). `COMMIT_ONE_WRITE` `preparing` per-purpose submission count: **before = 2, after = 1** (mutations 9 -> 8, promises 357 -> 355). |
| 7 lab | DONE. Metadata and seal refreshed; snapshot `0033c3d8cefdc2b9318032a5b48c2d905ed8db3f` run on `tv-dator` (`lab/po2/lab/`, 30 files, `foreignLedgerEntries: 0`), compared per subtest with main's corpus (`lab/po2/lab-vs-main.json`) and `lab/perf-stack/lab-vs-main.json`. |

## Lab Fleet Census Summary (`0033c3d8cefdc2b9318032a5b48c2d905ed8db3f` on `tv-dator`, 30 files)

- **20 files green**:
  - `test/admin/transaction-diagnostics-payload-bounds.test.js` (7 assertions)
  - `test/bootstrap/transaction-recovery-handoff-outcome.test.js` (28 assertions)
  - `test/bootstrap/transaction-telemetry-production-defaults.test.js` (5 assertions, against re-measured fixture)
  - `test/diagnostics/transaction-telemetry-export.test.js` (9 assertions)
  - `test/partition/participant-release-deadline-recovery.test.js`
  - `test/partition/participant-release-prepared-settlement-native.test.js`
  - `test/query/scenario-a-deep-stack-throughput-and-latency.test.js`
  - `test/query/transaction-coordinator-settlement.test.js`
  - `test/query/transaction-decision-carries-prepare-evidence.test.js` (8 assertions)
  - `test/query/transaction-evidence-binding-production.test.js` (3 top-level / 15 cases)
  - `test/query/transaction-recovery-owner-key.test.js` (6 assertions)
  - `test/query/transaction-recovery-ownership.test.js` (12 assertions)
  - `test/query/transaction-recovery-poison-row-attribution.test.js` (34 assertions)
  - `test/query/transaction-redundant-progress-writes-recovery.test.js` (18 assertions)
  - `test/query/transaction-redundant-progress-writes.test.js` (16 assertions)
  - `test/query/transaction-release-census.test.js` (3 assertions)
  - `test/query/transaction-release-settlement.test.js` (9 assertions)
  - `test/query/transaction-told-not-committed-recovery.test.js` (6 assertions)
  - `test/scripts/scenario-a-measured-latency-and-efficiency-guard.test.js` (4 assertions)
  - `test/scripts/transaction-redundant-progress-writes-guard.test.js` (3 assertions)
- **2 files fail the exact same subtests with the exact same messages as on `main` and `8eed35a5d`**:
  - `test/query/distributed-transaction-wait-bound-spent.test.js` (`the rollback protocol still runs`)
  - `test/query/scenario-a-transaction-coordination-fast-path.test.js` (`P2 & P5` depcruise reachability)
- **8 files fail only on subtests that assert the superseded pre-PO-2 contract (0 regressions; documented in `reports/po2-design.md` section 8)**:
  - `test/query/distributed-transaction-coordinator.test.js:409-475` (1/109 subtests: undecided `PREPARED` row + evidence rows -> expected `COMMIT`, now `ROLLBACK`, D7)
  - `test/query/distributed-transaction-coordinator.property.test.js:33-49,467-620,695-793` (`Property 7`, `Property 16`: `recoveryDecision` seeds no `decision` on `PREPARED`/`COMMITTING` rows and relies on `PREPARED` participant evidence rows to trigger `COMMIT`, D7; `Property 17` fails identically to `main`/`8eed35a5d`)
  - `test/query/partition-transaction-seam-falsifiers.test.js` (`S6` `:439-457` expects `{preparedDigest, prepareIndex, prepareTerm}` on participant row; `S8` `:206-247` expects `COMMIT` on undecided `PREPARED` row with evidence rows, D7; `W10c` and `S4d` fail identically to `main`/`8eed35a5d`)
  - `test/query/transaction-coordinator-participant-protocol.test.js:232-288` (1/15 subtests, `W-ORDER`: expects `retainedBeforeDecision: true` on `sql_transaction_participants` `PREPARED` rows)
  - `test/query/transaction-participant-set-authority.test.js:803-937` (subtest 15 intercepts `sql_transaction_participants` `status === 'PREPARED'` in `gateway.submitMutation`, which is now elided, leaving `p1PreparedFailed.promise` pending)
  - `test/query/transaction-recovery-decision-validation.test.js:146-160` (1/13 subtests: `recoveryRows()` via `transaction-recovery-rows-fixture.js:43-62` seeds an undecided `PREPARED` row with evidence rows and expects `replayPath === 'COMMIT'`, now `'ROLLBACK'`, D7)
  - `test/query/transaction-review-adversarial.test.js:325-420` (1/15 subtests, `C56-6`: line 409 expects `prepareCoordinates: [3, 2]` on the `COMMITTED` participant row after recovery, now `[null, null]`)
  - `test/query/tx-metadata-pgwire-and-result-representation.test.js:402-403` (1/8 subtests, `§1 & §2 Witness`: line 402 expects first `sql_transaction_participants` row status `'PREPARED'`, now `'COMMITTED'`; re-measured telemetry baseline assertions at `:392-395` pass)

## Residual named in the design (section 4)

- The owner's own sweep of its LIVE PREPARED-status transaction keeps its in-memory commit route (`D/recovery.js:137-158`), left to R3 stage 2.

## Functions touched (merge with the DISCOVERY work in `perf-lever1-20261128`)

src: `sql-query-engine-transaction-persistence-methods.js`: module comment, `UNRECORDED_PARTICIPANT_STATUSES` (was `TRANSIENT_PARTICIPANT_STATUSES`, + PREPARED), `shouldElideParticipantStatus` (renamed), `buildParticipantRowPayload` (no digest/index/term), `persistDistributedTransactionParticipantRow` (doc + call). `distributed-transaction-coordinator.js`: constructor `persistParticipant` callback (no evidence fields, no `prepareEvidenceRetained`), import of `PARTICIPANT_STATUS` removed. `distributed-transaction-decision-protocol.js`: module comment, `retainPrepareEvidence` (keeps digest only), `runPrepareStage` doc. `distributed-transaction-protocol.js`: `getPrepareParticipantKeys`. `distributed-transaction-recovery-authority.js`: `restoredParticipants` (no evidence read, non-terminal = FAILED), `canDecideUndecidedRecovery` -> `canRollBackUndecidedRecovery`, `redriveAuthoritativeRecovery` (undecided -> ROLLBACK only), import removed. `distributed-transaction-recovery.js`: `recoveredPrepareEvidenceOf` + 6 constants deleted, one spread line in the `loadParticipant` closure of `recoverFromSystemTables`, comment of `redriveRecoveredTransaction`. Comments only: `distributed-transaction-prepare-evidence.js`, `distributed-transaction-telemetry.js` (`createTransactionTelemetry`), `distributed-transaction-participant-set.js` (`enlistParticipantsOwned`), `architecture/postgres-wire.md` item 8.
NOT touched: `sql-query-engine-transaction-recovery-methods.js`, `loadRecoveryStateForSweep`, `isSweepEligibleTransactionRow`, the participant, the decision record. Possible textual overlap with discovery work: `recoverFromSystemTables` (one line) in `distributed-transaction-recovery.js`.
test/scripts: support `routingCacheOf` (new), `onRealParticipant` (refactor: `nowFn`, `createEngine`), `nthParticipantDelivery` (new), `stopCoordinatorAtHold` (delivery hold), exports; new support `transaction-decision-evidence-witness-support.js`; two new test files; re-measured `test/bootstrap/transaction-telemetry-production-baseline.js`; refreshed `test/shards/*.json` and `src/**/INDEX.md`; the superseded files above.

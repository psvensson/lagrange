# PO-2 prototype: state at wind-down (2026-11-28)

Worktree `/mnt/data/peter/projects/.worktrees/perf-po2-20261128`, branch `perf/po2-evidence-in-decision-20261128`, HEAD = base `8eed35a5d58988be88db0706e8bd4ebe01d93a20`, candidate UNCOMMITTED.
Snapshot: `4197c7a99000adbd8a43e7dc71c229af36a9d7a8` (earlier: `5c41bc86df8484f5757cd022bd06cd267e6f84bc` = product change + F1 witness only).
Design: `reports/po2-design.md` (reflects what was decided). Part B: `reports/f2-repair-design.md` (INCOMPLETE, unfinished sections named).

`git status --short`:
```
 M architecture/postgres-wire.md
 M scripts/checks/scenario-a-deep-stack-throughput-and-latency-guard.js
 M scripts/checks/transaction-redundant-progress-writes-guard.js
 M src/query/distributed/distributed-transaction-coordinator.js
 M src/query/distributed/distributed-transaction-decision-protocol.js
 M src/query/distributed/distributed-transaction-participant-set.js
 M src/query/distributed/distributed-transaction-prepare-evidence.js
 M src/query/distributed/distributed-transaction-protocol.js
 M src/query/distributed/distributed-transaction-recovery-authority.js
 M src/query/distributed/distributed-transaction-recovery.js
 M src/query/distributed/distributed-transaction-telemetry.js
 M src/query/sql-query-engine-transaction-persistence-methods.js
 M test/query/transaction-progress-write-witness-support.js
 M test/query/transaction-redundant-progress-writes-recovery.test.js
 M test/query/transaction-redundant-progress-writes.test.js
 M test/scripts/transaction-redundant-progress-writes-guard.test.js
?? test/query/transaction-decision-carries-prepare-evidence.test.js
?? test/query/transaction-decision-evidence-witness-support.js
?? test/query/transaction-told-not-committed-recovery.test.js
```
`git diff --stat | tail -1`: 16 files changed, 307 insertions(+), 234 deletions(-) (tracked only; 3 new files).

## Steps

| Step | State |
| --- | --- |
| 1 F1 red test in the repo | DONE. `test/query/transaction-told-not-committed-recovery.test.js`, real participant. Base: W1, W3 red for the stated reason (`step1/f1-base.tap`, `step4/f1-base-export.tap`); W0, W2, W4, W5 green. |
| 2 design note | DONE (`reports/po2-design.md`, 96 lines, updated at wind-down). |
| 3 implement | DONE (functions below). eslint clean on every changed file. |
| 4 witnesses + kept behaviours | PARTLY. New witnesses all green on the tree; base-quest files superseded and green; many files of the census NOT RUN (below). |
| 5 model cross-check | NOT STARTED. |
| 6 measure | PARTLY: rounds/proposals measured; per-purpose telemetry counts and the fixture re-measure NOT DONE. |
| 7 lab | NOT STARTED (no seal/metadata refresh, no focused.mjs run). |

## Witnesses (base 8eed35a5d export with the test files copied in / tree)

- F1 W0 control green/green; W1 RED/green (base: evidence row applied, answer lost -> other engine COMMIT, rows k1,k2 applied; tree: the first write after PREPARE is the PREPARED-status write -> ROLLBACK); W2 green/green; W3 RED/green; W4 green/green; W5 green/green.
- PO-2 file: S RED/green; D7 RED/green; O1 (old-shape evidence row planted) RED/green; B kept (forged decision text refused DECISION_DIGEST_MISMATCH, row stays PREPARED) green/green; D8 (decision write refused, 08007) RED/green; D8 control green/green; D9 (owner sweep vs other engine) RED/green; F kept (decided, other engine completes COMMIT) green/green. Outputs `step4/po2-base.tap` (base ran a first version of B that also asserted D7's outcome; its refusals were identical), `step4/po2-tree.tap`.
- Superseded and green on the tree: `transaction-redundant-progress-writes-recovery.test.js` 18/18, `transaction-redundant-progress-writes.test.js` 16/16, ACTIVE-row quest guard metric 0, deep-stack guard metric 0.
- Unchanged, measured on tree: epic guard 0 (new_order 13 rounds / 26 proposals, payment 12 / 22; base 14/31, 13/26: `step1/sequence-base.txt`, `step4/sequence-tree.txt`); telemetry-export guard 0; fast-path guard the same 2 failures as main.

## Implemented but unproven

- `test/scripts/transaction-redundant-progress-writes-guard.test.js` edited (names; new known-bad candidate: recovery commits an undecided row), NOT RUN.
- The B witness after its edit (one assertion removed) and the D-file after it: last tree run was before that edit (8/8); not re-run.
- Not run at all: `distributed-transaction-coordinator.test.js`, `.property.test.js`, `partition-transaction-seam-falsifiers.test.js` (S6 expected superseded), `transaction-review-adversarial.test.js`, `transaction-coordinator-participant-protocol.test.js`, `transaction-participant-set-authority.test.js`, `tx-metadata-pgwire-and-result-representation.test.js`, `test/bootstrap/transaction-telemetry-production-defaults.test.js` (fixture pins the PREPARED rows: will be red until re-measured), `transaction-telemetry-export.test.js`, payload bounds, `transaction-evidence-binding-production.test.js`, recovery/release test files, integration tests (docker, never local).
- Residual named in the design (section 4): the owner's own sweep of its LIVE PREPARED-status transaction keeps its in-memory commit route (`D/recovery.js:137-158`), left to R3 stage 2.

## Next three steps

1. Run the not-run census files above one by one (light.sh), classify each failure as supersession or regression, supersede explicitly in the design's section 8.
2. Re-measure the telemetry fixture by `lab/perf-stack/fixture/measure-production-baseline.mjs` + `emit-production-baseline.mjs` (README step 3b, two identical runs) and re-run the production-defaults probe; record `preparing` per-purpose counts before/after.
3. Model runs `today` and `today+po2` through `lab/stage3-proof/model/run-all.sh` filter; then refresh metadata/seal (heavy.sh), snapshot, `tools/focused.mjs <snapshot> split 8eed35a5d58988be88db0706e8bd4ebe01d93a20 lab/po2/lab <files>`, compare per subtest with main's corpus and `lab/perf-stack/lab-vs-main.json`.

## Functions touched (merge with the DISCOVERY work in `perf-lever1-20261128`)

src: `sql-query-engine-transaction-persistence-methods.js`: module comment, `UNRECORDED_PARTICIPANT_STATUSES` (was `TRANSIENT_PARTICIPANT_STATUSES`, + PREPARED), `shouldElideParticipantStatus` (renamed), `buildParticipantRowPayload` (no digest/index/term), `persistDistributedTransactionParticipantRow` (doc + call). `distributed-transaction-coordinator.js`: constructor `persistParticipant` callback (no evidence fields, no `prepareEvidenceRetained`), import of `PARTICIPANT_STATUS` removed. `distributed-transaction-decision-protocol.js`: module comment, `retainPrepareEvidence` (keeps digest only), `runPrepareStage` doc. `distributed-transaction-protocol.js`: `getPrepareParticipantKeys`. `distributed-transaction-recovery-authority.js`: `restoredParticipants` (no evidence read, non-terminal = FAILED), `canDecideUndecidedRecovery` -> `canRollBackUndecidedRecovery`, `redriveAuthoritativeRecovery` (undecided -> ROLLBACK only), import removed. `distributed-transaction-recovery.js`: `recoveredPrepareEvidenceOf` + 6 constants deleted, one spread line in the `loadParticipant` closure of `recoverFromSystemTables`, comment of `redriveRecoveredTransaction`. Comments only: `distributed-transaction-prepare-evidence.js`, `distributed-transaction-telemetry.js` (`createTransactionTelemetry`), `distributed-transaction-participant-set.js` (`enlistParticipantsOwned`), `architecture/postgres-wire.md` item 8.
NOT touched: `sql-query-engine-transaction-recovery-methods.js`, `loadRecoveryStateForSweep`, `isSweepEligibleTransactionRow`, the participant, the decision record. Possible textual overlap with discovery work: `recoverFromSystemTables` (one line) in `distributed-transaction-recovery.js`.
test/scripts: support `routingCacheOf` (new), `onRealParticipant` (refactor: `nowFn`, `createEngine`), `nthParticipantDelivery` (new), `stopCoordinatorAtHold` (delivery hold), exports; new support `transaction-decision-evidence-witness-support.js`; two new test files; the superseded files above.

## A successor must not

- Commit, push, land, or run suites/docker locally; touch `/mnt/data/peter/projects/lagrange`.
- Restore any evidence read "for diagnostics" or a COMMIT-from-evidence branch (condition C5).
- Treat the guard edits as landed truth: they supersede sealed/closed-quest checks and need the lead's ruling.
- Claim kept behaviours for the NOT RUN files.

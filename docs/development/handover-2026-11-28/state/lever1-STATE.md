# Lever 1 (coordinator-row propagation stop): state after acceptance completion, 2026-11-28

Worktree `/mnt/data/peter/projects/.worktrees/perf-lever1-20261128`, branch `perf/lever1-coordinator-row-propagation-20261128`,
HEAD `fab0dce8ab93aa94a8743d3d96840c2f13532d89` (main `ab347e962` + telemetry export). Candidate UNCOMMITTED.
**Latest Acceptance-Complete Snapshot**: `c9963a986f9ce00c0cef928358ddddda34cbab54` (sealed `quest.json` at `fab0dce8ab93aa94a8743d3d96840c2f13532d89`,
`log.ndjson` with seal + package assignment + owner-approved R09 supersessions decision + attempt + content-bound verification `candidateDigest: 35ffdf95683bcee253ae243618eb2b8313c024c25e5652a22c56d6294cd9c1f4`,
generated `solve/quests/coordinator-row-propagation-stop/evidence/receipt.json` with 14/14 passing receipts, TX1 restart milestone resolved, and refreshed `test/shards/impact-graph-seal.json`;
prior verified snapshot: `1c8d83e6da74f084efb5722353ada4224d06f0e6`; initial snapshot: `d9123a81ea793f0935e1f3ef078f61ac4fe15d97`;
witness-only red baseline: `3048b990972692ea07fb7c6bb1e711b07a40e634`).
Design: `reports/lever1-coordinator-row-propagation-design.md` (6.2a addendum with rulings).
Independent Verification Report: `reports/lever1-verification.md` (**VERDICT: approve**).
Outputs: `lab/lever1/{base,candidate,focused}/`, scripts `lab/lever1/scripts/`. Base runs used a `git archive fab0dce8a`
copy at scratchpad `base-tree/` with the new test files copied in.

`git status --short`: M `src/cache/cdc-table-policy.js`, `src/partition/partition-cdc-delivery.js`, `src/partition/partition-cdc-obligation-constants.js`,
`src/partition/partition-cdc-obligation-delivery.js`, `src/query/distributed/distributed-transaction-recovery.js`, `src/query/sql-query-engine-instance-initializer.js`,
`src/query/sql-query-engine-lifecycle-and-callback-dispatch.js`, `src/query/sql-query-engine-statement-execution.js`,
`src/query/sql-query-engine-transaction-recovery-methods.js`, `src/raft/replica-leadership-state.js`, `src/rebalancer/replica-placement-owner-tenure.js`,
`test/bootstrap/node-joining-service-message-group-activation.test.js`, `test/cache/default-cache-sync-table-selection.test.js`,
`test/integration/transaction-coordinator-restart.integration.test.js`, `test/query/transaction-participant-set-authority.test.js`,
`test/shards/impact-graph-seal.json`, `test/test-helpers/transaction-coordinator-group-fixture.js`, `test/transaction/transaction-support.test.js`;
?? `solve/quests/coordinator-row-propagation-stop/` (`quest.json` sealed, `log.ndjson`, `evidence/receipt.json`),
`src/query/distributed/distributed-transaction-recovery-discovery.js`, `src/query/sql-query-engine-local-replicas.js`,
`test/integration/transaction-recovery-local-replica-discovery.integration.test.js`, `test/partition/coordinator-row-cdc-policy.test.js`,
`test/query/transaction-recovery-local-replica-discovery.test.js`, `test/test-helpers/coordinator-table-replica-fixture.js`.

## Implemented and proven (base -> candidate, local in-process runs + lab `tools/focused.mjs` on `tv-dator`)
- W1 no obligation / no cache row per coordinator write: RED (owed 40 per 20 tx, 20 cached rows, each table) -> green.
- W2 policy lists (hydration, propagation subscriber, recording rule): RED -> green.
- W3 discovery pass examines O(open) rows: RED (60,005 rows examined at 10k past tx) -> green (<=5).
- W4 no replica -> no discovery, no owner read: RED (1 discovered, 3 reads, 5 participant calls) -> green.
- G3 failing row reported per pass, others still driven: RED -> green. G3 activation with failing row still starts sweep: RED (sync throw, no sweep) -> green.
- Q2 owed rows on coordinator partitions not driven (`drive.state === DRIVE.NOT_RECORDED`), 4096 owed never refuse a write, reported as `undrivenOwedObligations`: RED (refused, retry armed, no report) -> green.
- Leader term-start barrier, replica readiness (`isShutdown`, `initialized`, `db.open`) and 256-row page cursor progression + wrap-around over 260 expired undecided rows: RED on base -> green.
- G1 (integration, real 3-replica participant group): follower holders discover with no cache row, leader holder's engine dormant: RED -> green.
- Kept, green on both: lagging follower (no write, no participant request), readiness (no replica -> replay {0,0}), Q1 (failed participant-row write leaves status non-terminal),
  RW4 owner unavailable -> held, RW5 own in-flight tx not restored, RW1/RF two engines re-drive, one apply per replica, RW3 held discoverer writes nothing,
  RW2 OPEN expired -> ROLLED_BACK (integration rows seed the cache too, the base's input).
- TX1 restart milestone (`test/integration/transaction-coordinator-restart.integration.test.js`):
  - Root cause of pre-existing red on `fab0dce8a`: commit `8897efeca` (2026-11-24) combined the insert-once decision write and `status: 'COMMITTING'` into one atomic `UPDATE` (`persistDistributedTransactionDecision`), so `createPersistenceHold(statusWriteOf(TRANSACTION_STATUS.COMMITTING))` fired in `beforeMutation` before the decision was written to SQLite.
  - Resolution: in `test/test-helpers/transaction-coordinator-group-fixture.js`, `createPersistenceHold` holds in `afterMutation` (via `createCoordinatorGateway`) when a status predicate (`predicate !== isDecisionWrite`) matches an atomic decision write (`isDecisionWrite(mutation)`), suspending the coordinator after the durable decision + `COMMITTING` row is written to SQLite and before `submitMutation` returns to start participant fan-out. In `test/integration/transaction-coordinator-restart.integration.test.js`, `atInterruption.row` is `{status: 'COMMITTING', decision: 'COMMIT'}` and `secondRecovery.resumed` is `0` (status-only discovery skips already-settled `COMMITTED` rows). Passes 1/1 (`lab/lever1/candidate/existing/test_integration_transaction-coordinator-restart.integration.test.js.tap`).
- Lab focused run (`lab/lever1/focused/`, snapshot `1c8d83e6da74f084efb5722353ada4224d06f0e6` on `tv-dator`, `exit.json` `status: 0, foreignLedgerEntries: 0`):
  14/14 files pass, 652 assertions, 0 failures; compared per subtest against base `fab0dce8a` and `lab/main-corpus-ab347e962/lab-test-all.log`:
  - `coordinator-row-cdc-policy.test.js` (4 assertions)
  - `transaction-recovery-local-replica-discovery.test.js` (10 assertions)
  - `transaction-recovery-local-replica-discovery.integration.test.js` (4 assertions)
  - `node-joining-service-message-group-activation.test.js` (54 assertions, matches main 54)
  - `default-cache-sync-table-selection.test.js` (259 assertions vs main 257: +2 from moving both tables to non-propagated list)
  - `transaction-participant-set-authority.test.js` (16 assertions, matches main 16)
  - `transaction-support.test.js` (66 assertions vs main 63: +3 assertions checking status-only discovery skips terminal rows)
  - `distributed-transaction-coordinator.test.js` (131 assertions, matches main 131)
  - `transaction-recovery-decision-validation.test.js` (13 assertions, matches main 13)
  - `transaction-recovery-owner-key.test.js` (6 assertions, matches main 6)
  - `transaction-recovery-ownership.test.js` (14 assertions, matches main 14)
  - `transaction-recovery-poison-row-attribution.test.js` (34 assertions, matches main 34)
  - `transaction-review-adversarial.test.js` (15 assertions, matches main 15)
  - `partition-cdc-obligation.test.js` (26 assertions, matches main 26)
- Quest seal & receipt probe (`node scripts/solve.js probe --id coordinator-row-propagation-stop`):
  - `solve/quests/coordinator-row-propagation-stop/quest.json`: sealed at `fab0dce8ab93aa94a8743d3d96840c2f13532d89`.
  - `solve/quests/coordinator-row-propagation-stop/evidence/receipt.json`: generated via `lab/lever1/scripts/generate-receipt.mjs` (`status: "pass"`, 14/14 receipts passing: all 13 `requiredReceipts` plus `tx1-restart-milestone-local-replica-discovery`).
  - `solve/quests/coordinator-row-propagation-stop/log.ndjson`: seal (`metric=7 target=0`), package assignment (`24` changed paths + generated outputs), owner-approved R09 supersessions decision finding, attempt entry, and content-bound approving verification (`verifier: "subagent:5cc8c189-865e-4bb2-809a-12f95431cff4"`, `candidateDigest: "35ffdf95683bcee253ae243618eb2b8313c024c25e5652a22c56d6294cd9c1f4"`).
  - Probe result: `metric 0 target 0 done=true measuring=true (measured); seal-time metric 7; delta -7; attempts 1`.
  - Solver landing guard checks (`questProblems`, `packageScopeProblems`, `coupledPairProblems`, `proofInputProblems`, `verificationProblems`, `canonicalImportGraphProblem`): all `[]` / `null`.
- Static & unused-export checks (`lab/lever1/candidate/hook-checks.txt`):
  - `eslint`, `check-guideline-literals.js`, `check-guideline-navigability.js`, `check-guideline-silent-catch.js`, `check-guideline-ambient-intrinsics.js`,
    `check-complexity.js --scoped`, `check-cognitive-complexity.js --scoped`, `check-file-size-thresholds.js --base HEAD <changed files>`,
    `check-solve-binary-guard.js`, `check-quest-log-append-only.js`: all **PASS** (0 new violations).
  - `check-guideline-decision-boundaries.js`: 0 violations in changed files (only pre-existing `src/node/participant-release-client.js`).
  - `check-unused-exports.js` (via `heavy.sh`): after de-exporting `groupParticipantRowsByTransactionId` and `COORDINATOR_PARTITION_ID`, reports 23 pre-existing main unused exports and **0 new unused exports from Lever 1** (plus 1 removed: `isKnownSystemTable`).
  - Full-tree navigability/literals baseline check: `check-guideline-literals-baseline.json` has 0 stale entries for removed functions; `check-guideline-navigability-baseline-owner_port_feature_detection.json` holds 3 stale entries (`recoverDistributedTransactionStateFromCache` x1, `loadSystemTableRows` x2) and `check-guideline-navigability-baseline-typeof_dual_paths.json` holds 2 stale entries (`loadSystemTableRows` x2); `check-guideline-decision-boundaries-baseline.json` holds 1 stale entry (`recoverDistributedTransactionStateFromCache`). Left untouched (outside quest pathscope) and documented for the baseline owner.
- Mutant survival (`lab/lever1/scripts/run-mutants.mjs`, results in `lab/lever1/candidate/mutants.json`):
  **14/14 mutants KILLED (0 SURVIVED)** across `isDiscoverableReplica` (M1-M4), `readOpenTransactionPage` (M5-M7), `drivePrecondition` for `DRIVE.NOT_RECORDED` (M8-M9), `isSweepEligibleTransactionRow` (M10-M12), and `restoreDiscoveredRows` (M13-M14).
- Measured: discovery pass p50 base 0.05 / 13.5 / 60.8 ms at 0 / 1,000 / 10,000 past tx (P=5) -> candidate 0.21 / 0.17 / 0.15 ms.
  Per one-row tx (replayed onto real partition replicas): proposals sql_transactions 6, participants 3, write ops 1 on both; CDC obligations 6 + 3 -> 0.

## Superseded records and tests (owner-approved 2026-11-28: "Recovery discovers candidate IDs from the node's own `sql_transactions` replicas, including followers. Every recovery effect continues through the existing authoritative reread and decision owner. The restart fixture is updated to exercise that discovery source.")
- TX1 design sentence (`solve/quests/replicated-transaction-decision-and-apply/design-query-recovery-set-2026-10-11.md:74`): `"Cache rows discover exact IDs only."` -> `"The node's own sql_transactions replicas (including followers) discover candidate IDs only."`
- TX1 restart fixture & witness (`test/test-helpers/transaction-coordinator-group-fixture.js`, `test/integration/transaction-coordinator-restart.integration.test.js`): `recoverRows` hosts the leading local coordinator-table replica with zero cached coordinator rows; `createPersistenceHold` holds in `afterMutation` when a status predicate matches an atomic decision write (`statusWriteOf(COMMITTING)`), leaving `atInterruption.row.status === 'COMMITTING'` and `decision === 'COMMIT'`; post-settlement `secondRecovery.resumed === 0` because status-only discovery skips terminal `COMMITTED` rows.
- `participant-set-authority` #9: sweep discovery via a cache double (`engine.systemCache.getAll`) -> the same rows via a local leader replica of the store.
- `participant-set-authority` #10: `recoverDistributedTransactionStateFromCache` + `transactionStateRecovered` -> activation replay `totalRecovered 0` from the replica.
- `transaction-support` #12: settlement predicate through cache discovery -> predicate through `isSweepEligibleTransactionRow` + `recoverFromSystemTables`; status-only discovery never reads the terminal row.
- `default-cache-sync`: 23 -> 21 recording tables; non-propagated list adds both tables (more asserts).
- `node-joining` activation #10: sample propagated table `sql_transactions` -> `latency_groups` (incidental sample).

## Functions touched (merge map; perf-po2-20261128 changes recovery DECISIONS)
- `distributed-transaction-recovery.js`: `runRecoverySweep` (discovery block -> `await this.discoverRecoveryObligations()`), new `discoverRecoveryObligations`,
  `startRecoverySweep` (returns its first pass); `recoverFromSystemTables` unchanged; constant `LOCAL_STR_FUNCTION` and export `groupParticipantRowsByTransactionId` removed.
- `distributed-transaction-recovery-discovery.js` (new): `reportRecoveryDiscoveryRefusal`, `restoreDiscoveredRows` (one row per restore call).
- `sql-query-engine-transaction-recovery-methods.js`: removed `recoverDistributedTransactionStateFromCache`, `loadSystemTableRows`, `filterEligibleRecoveryRows`;
  rewrote `loadDistributedTransactionRecoveryState`; `waitForDistributedTransactionRecoveryReplay` awaits the activation replay; new `isDiscoverableReplica`, `readOpenTransactionPage`.
- `sql-query-engine-lifecycle-and-callback-dispatch.js`: `activateDistributedTransactionRecovery` (no options), `setSystemCache` (no recovery reset).
- `sql-query-engine-statement-execution.js` `executeQuery` (cache hook removed); `sql-query-engine-instance-initializer.js` (helper import, `schemaRecoveryLeaders`,
  `transactionRecoveryActivationReplay` init, `transactionStateRecovered` removed); `sql-query-engine-local-replicas.js` (new, moved `resolveEngineLocalPartitionReplicas` + `resolveEngineLocalSystemTableReplicas`).
- `raft/replica-leadership-state.js` `isTenureTermStartApplied` (new); `rebalancer/replica-placement-owner-tenure.js` `isTermStartApplied` delegates.
- `cdc-table-policy.js` (two entries); `partition-cdc-obligation-delivery.js` `drivePrecondition` (`NOT_RECORDED`); `-constants.js` `DRIVE.NOT_RECORDED`;
  `partition-cdc-delivery.js` `getCDCSubscriptionDiagnostics` (`undrivenOwedObligations`).

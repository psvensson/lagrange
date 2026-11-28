# Lever 1 (coordinator-row propagation stop): state after verification, 2026-11-28

Worktree `/mnt/data/peter/projects/.worktrees/perf-lever1-20261128`, branch `perf/lever1-coordinator-row-propagation-20261128`,
HEAD fab0dce8a (main ab347e962 + telemetry export). Candidate UNCOMMITTED.
**Latest Verified Snapshots**: `1c8d83e6da74f084efb5722353ada4224d06f0e6` / `cba3ee01c5da11a8c389d52e4b9bddf18926b324` (identical tree;
refreshed `test/shards/impact-graph-seal.json`, de-exported two unused exports, and added mutant-killing assertions; earlier pre-refresh
snapshot: `d9123a81ea793f0935e1f3ef078f61ac4fe15d97`; witness-only red baseline: `3048b990972692ea07fb7c6bb1e711b07a40e634`).
Design: `reports/lever1-coordinator-row-propagation-design.md` (6.2a addendum with rulings).
Independent Verification Report: `reports/lever1-verification.md` (**VERDICT: approve**).
Outputs: `lab/lever1/{base,candidate,focused}/`, scripts `lab/lever1/scripts/`. Base runs used a `git archive fab0dce8a`
copy at scratchpad `base-tree/` with the new test files copied in.

`git status --short`: M src/cache/cdc-table-policy.js, src/partition/partition-cdc-delivery.js, src/partition/partition-cdc-obligation-constants.js,
src/partition/partition-cdc-obligation-delivery.js, src/query/distributed/distributed-transaction-recovery.js, src/query/sql-query-engine-instance-initializer.js,
src/query/sql-query-engine-lifecycle-and-callback-dispatch.js, src/query/sql-query-engine-statement-execution.js,
src/query/sql-query-engine-transaction-recovery-methods.js, src/raft/replica-leadership-state.js, src/rebalancer/replica-placement-owner-tenure.js,
test/bootstrap/node-joining-service-message-group-activation.test.js, test/cache/default-cache-sync-table-selection.test.js,
test/query/transaction-participant-set-authority.test.js, test/shards/impact-graph-seal.json, test/test-helpers/transaction-coordinator-group-fixture.js,
test/transaction/transaction-support.test.js;
?? solve/quests/coordinator-row-propagation-stop/ (draft quest.json, unsealed), src/query/distributed/distributed-transaction-recovery-discovery.js,
src/query/sql-query-engine-local-replicas.js, test/integration/transaction-recovery-local-replica-discovery.integration.test.js,
test/partition/coordinator-row-cdc-policy.test.js, test/query/transaction-recovery-local-replica-discovery.test.js,
test/test-helpers/coordinator-table-replica-fixture.js.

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
- Static & unused-export checks:
  - `eslint`, `check-guideline-literals.js`, `check-guideline-navigability.js`, `check-guideline-silent-catch.js`, `check-guideline-ambient-intrinsics.js`,
    `check-complexity.js --scoped`, `check-cognitive-complexity.js --scoped`, `check-file-size-thresholds.js --base HEAD <changed files>`: all **PASS** (0 new violations).
  - `check-guideline-decision-boundaries.js`: 0 violations in changed files (only pre-existing `src/node/participant-release-client.js`).
  - `check-unused-exports.js` (via `heavy.sh`): after de-exporting `groupParticipantRowsByTransactionId` and `COORDINATOR_PARTITION_ID`, reports 23 pre-existing main unused exports and **0 new unused exports from Lever 1** (plus 1 removed: `isKnownSystemTable`).
  - Full-tree navigability/literals baseline check: `check-guideline-literals-baseline.json` has 0 stale entries for removed functions; `check-guideline-navigability-baseline-owner_port_feature_detection.json` holds 3 stale entries (`recoverDistributedTransactionStateFromCache` x1, `loadSystemTableRows` x2) and `check-guideline-navigability-baseline-typeof_dual_paths.json` holds 2 stale entries (`loadSystemTableRows` x2); `check-guideline-decision-boundaries-baseline.json` holds 1 stale entry (`recoverDistributedTransactionStateFromCache`). Left untouched (outside quest pathscope) and documented for the baseline owner.
- Mutant survival (`lab/lever1/scripts/run-mutants.mjs`, results in `lab/lever1/candidate/mutants.json`):
  **14/14 mutants KILLED (0 SURVIVED)** across `isDiscoverableReplica` (M1-M4), `readOpenTransactionPage` (M5-M7), `drivePrecondition` for `DRIVE.NOT_RECORDED` (M8-M9), `isSweepEligibleTransactionRow` (M10-M12), and `restoreDiscoveredRows` (M13-M14).
- Measured: discovery pass p50 base 0.05 / 13.5 / 60.8 ms at 0 / 1,000 / 10,000 past tx (P=5) -> candidate 0.21 / 0.17 / 0.15 ms.
  Per one-row tx (replayed onto real partition replicas): proposals sql_transactions 6, participants 3, write ops 1 on both; CDC obligations 6 + 3 -> 0.

## Superseded tests (each: what it asserted -> what it asserts now)
- participant-set-authority #9: sweep discovery via a cache double (`engine.systemCache.getAll`) -> the same rows via a local leader replica of the store.
- participant-set-authority #10: `recoverDistributedTransactionStateFromCache` + `transactionStateRecovered` -> activation replay `totalRecovered 0` from the replica.
- transaction-support #12: settlement predicate through cache discovery -> predicate through `isSweepEligibleTransactionRow` + `recoverFromSystemTables`; status-only discovery never reads the terminal row.
- default-cache-sync: 23 -> 21 recording tables; non-propagated list adds both tables (more asserts).
- node-joining activation #10: sample propagated table sql_transactions -> latency_groups (incidental sample).
- TX1 restart fixture `recoverRows`: cache seeded with coordinator rows -> engine hosts the leading coordinator-table replica (supersession #2 in quest.json).

## Next steps (for Lead / Owner)
1. Show the two recorded R09 supersessions in `quest.json` to the owner for ruling.
2. Seal `solve/quests/coordinator-row-propagation-stop/quest.json`, generate `evidence/receipt.json`, record the independent verification (`reports/lever1-verification.md`), and land.
3. Run a real-cluster `round-probe indexes` A/B measurement.

## Functions touched (merge map; perf-po2-20261128 changes recovery DECISIONS)
- distributed-transaction-recovery.js: `runRecoverySweep` (discovery block -> `await this.discoverRecoveryObligations()`), new `discoverRecoveryObligations`,
  `startRecoverySweep` (returns its first pass); `recoverFromSystemTables` unchanged; constant LOCAL_STR_FUNCTION and export `groupParticipantRowsByTransactionId` removed.
- distributed-transaction-recovery-discovery.js (new): `reportRecoveryDiscoveryRefusal`, `restoreDiscoveredRows` (one row per restore call).
- sql-query-engine-transaction-recovery-methods.js: removed `recoverDistributedTransactionStateFromCache`, `loadSystemTableRows`, `filterEligibleRecoveryRows`;
  rewrote `loadDistributedTransactionRecoveryState`; `waitForDistributedTransactionRecoveryReplay` awaits the activation replay; new `isDiscoverableReplica`, `readOpenTransactionPage`.
- sql-query-engine-lifecycle-and-callback-dispatch.js: `activateDistributedTransactionRecovery` (no options), `setSystemCache` (no recovery reset).
- sql-query-engine-statement-execution.js `executeQuery` (cache hook removed); sql-query-engine-instance-initializer.js (helper import, `schemaRecoveryLeaders`,
  `transactionRecoveryActivationReplay` init, `transactionStateRecovered` removed); sql-query-engine-local-replicas.js (new, moved `resolveEngineLocalPartitionReplicas` + `resolveEngineLocalSystemTableReplicas`).
- raft/replica-leadership-state.js `isTenureTermStartApplied` (new); rebalancer/replica-placement-owner-tenure.js `isTermStartApplied` delegates.
- cdc-table-policy.js (two entries); partition-cdc-obligation-delivery.js `drivePrecondition` (NOT_RECORDED); -constants.js DRIVE.NOT_RECORDED;
  partition-cdc-delivery.js `getCDCSubscriptionDiagnostics` (`undrivenOwedObligations`).

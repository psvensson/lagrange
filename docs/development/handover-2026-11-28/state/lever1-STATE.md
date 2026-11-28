# Lever 1 (coordinator-row propagation stop): state at wind-down, 2026-11-28

Worktree `/mnt/data/peter/projects/.worktrees/perf-lever1-20261128`, branch `perf/lever1-coordinator-row-propagation-20261128`,
HEAD fab0dce8a (main ab347e962 + telemetry export). Candidate UNCOMMITTED. **Snapshot d9123a81ea793f0935e1f3ef078f61ac4fe15d97**
(witness-only red baseline: 3048b990972692ea07fb7c6bb1e711b07a40e634). Design: `reports/lever1-coordinator-row-propagation-design.md`
(6.2a addendum with rulings). Outputs: `lab/lever1/{base,candidate}/`, scripts `lab/lever1/scripts/`. Base runs used a `git archive fab0dce8a`
copy at scratchpad `base-tree/` with the new test files copied in.

`git status --short`: M src/cache/cdc-table-policy.js, src/partition/partition-cdc-delivery.js, src/partition/partition-cdc-obligation-constants.js,
src/partition/partition-cdc-obligation-delivery.js, src/query/distributed/distributed-transaction-recovery.js, src/query/sql-query-engine-instance-initializer.js,
src/query/sql-query-engine-lifecycle-and-callback-dispatch.js, src/query/sql-query-engine-statement-execution.js,
src/query/sql-query-engine-transaction-recovery-methods.js, src/raft/replica-leadership-state.js, src/rebalancer/replica-placement-owner-tenure.js,
test/bootstrap/node-joining-service-message-group-activation.test.js, test/cache/default-cache-sync-table-selection.test.js,
test/query/transaction-participant-set-authority.test.js, test/test-helpers/transaction-coordinator-group-fixture.js, test/transaction/transaction-support.test.js;
?? solve/quests/coordinator-row-propagation-stop/ (draft quest.json, unsealed), src/query/distributed/distributed-transaction-recovery-discovery.js,
src/query/sql-query-engine-local-replicas.js, test/integration/transaction-recovery-local-replica-discovery.integration.test.js,
test/partition/coordinator-row-cdc-policy.test.js, test/query/transaction-recovery-local-replica-discovery.test.js,
test/test-helpers/coordinator-table-replica-fixture.js. `git diff --stat`: 16 files changed, 224 insertions(+), 243 deletions(-) (tracked only).

## Implemented and proven (base -> candidate, local in-process runs)
- W1 no obligation / no cache row per coordinator write: RED (owed 40 per 20 tx, 20 cached rows, each table) -> green.
- W2 policy lists (hydration, propagation subscriber, recording rule): RED -> green.
- W3 discovery pass examines O(open) rows: RED (60,005 rows examined at 10k past tx) -> green (<=5).
- W4 no replica -> no discovery, no owner read: RED (1 discovered, 3 reads, 5 participant calls) -> green.
- G3 failing row reported per pass, others still driven: RED -> green. G3 activation with failing row still starts sweep: RED (sync throw, no sweep) -> green.
- Q2 owed rows on coordinator partitions not driven, 4096 owed never refuse a write, reported as `undrivenOwedObligations`: RED (refused, retry armed, no report) -> green.
- G1 (integration, real 3-replica participant group): follower holders discover with no cache row, leader holder's engine dormant: RED -> green.
- Kept, green on both: lagging follower (no write, no participant request), readiness (no replica -> replay {0,0}), Q1 (failed participant-row write leaves status non-terminal),
  RW4 owner unavailable -> held, RW5 own in-flight tx not restored, RW1/RF two engines re-drive, one apply per replica, RW3 held discoverer writes nothing,
  RW2 OPEN expired -> ROLLED_BACK (integration rows seed the cache too, the base's input).
- Existing, green on candidate: distributed-transaction-coordinator (109), recovery-decision-validation (13), owner-key (6), ownership (14),
  poison-row-attribution (29), review-adversarial (15, R2-D/E), participant-set-authority (16), transaction-support (54), schema-provisioning-job-owner (481, unchanged),
  default-cache-sync-table-selection (246), node-joining message-group activation (42), partition-cdc-obligation (26, TX1 O1-O21), telemetry guard PASS / probe metric 0.
- Pre-existing reds, identical subtests on base fab0dce8a: partition-transaction-seam-falsifiers (2), coordinator.property "Property 17" (1),
  transaction-leg-a-three-replica (1), TX1 restart milestone (FINDING for the TX1 owner: its hold `statusWriteOf(COMMITTING)` now matches the
  decision write itself, so the decision is never recorded; red on fab0dce8a with the same diff; main ab347e962 not run).
- Hook checks on changed files: eslint, file-size, literals, ambient-intrinsics, silent-catch, navigability, complexity clean; decision-boundaries
  reports only the known pre-existing `participant-release-client.js`.
- Measured: discovery pass p50 base 0.05 / 13.5 / 60.8 ms at 0 / 1,000 / 10,000 past tx (P=5) -> candidate 0.21 / 0.17 / 0.15 ms.
  Per one-row tx (replayed onto real partition replicas): proposals sql_transactions 6, participants 3, write ops 1 on both; CDC obligations 6 + 3 -> 0.

## Superseded tests (each: what it asserted -> what it asserts now)
- participant-set-authority #9: sweep discovery via a cache double (`engine.systemCache.getAll`) -> the same rows via a local leader replica of the store.
- participant-set-authority #10: `recoverDistributedTransactionStateFromCache` + `transactionStateRecovered` -> activation replay `totalRecovered 0` from the replica.
- transaction-support #12: settlement predicate through cache discovery -> predicate through `isSweepEligibleTransactionRow` + `recoverFromSystemTables`; status-only discovery never reads the terminal row.
- default-cache-sync: 23 -> 21 recording tables; non-propagated list adds both tables (more asserts).
- node-joining activation #10: sample propagated table sql_transactions -> latency_groups (incidental sample).
- TX1 restart fixture `recoverRows`: cache seeded with coordinator rows -> engine hosts the leading coordinator-table replica (supersession #2 in quest.json).

## Implemented but unproven
- Lab run (`tools/focused.mjs`) NOT run; `node scripts/check-unused-exports.js` NOT run; full-tree navigability/literals baselines may now hold stale entries
  for the removed `recoverDistributedTransactionStateFromCache`/`loadSystemTableRows` (tighten if the checker prints the hint); real-cluster entries per tx not measured.

## Not started
Independent verification; quest receipt; architecture/overview.md recovery wording; the owner's ruling on the two supersessions.

## Next three steps
1. `node scripts/check-unused-exports.js` and the full guideline checks via heavy.sh; tighten baselines only if hinted.
2. Lab: refresh seal/metadata, then `tools/focused.mjs d9123a81ea79... split fab0dce8a <lab/lever1/focused> <changed + witness test files>`, compare per subtest with main's corpus.
3. Lead: show the two supersessions to the owner; then independent verification and a real-cluster `round-probe indexes` A/B.

## Functions touched (merge map; perf-po2-20261128 changes recovery DECISIONS)
- distributed-transaction-recovery.js: `runRecoverySweep` (discovery block -> `await this.discoverRecoveryObligations()`), new `discoverRecoveryObligations`,
  `startRecoverySweep` (returns its first pass); `recoverFromSystemTables` unchanged; constant LOCAL_STR_FUNCTION removed.
- distributed-transaction-recovery-discovery.js (new): `reportRecoveryDiscoveryRefusal`, `restoreDiscoveredRows` (one row per restore call).
- sql-query-engine-transaction-recovery-methods.js: removed `recoverDistributedTransactionStateFromCache`, `loadSystemTableRows`, `filterEligibleRecoveryRows`;
  rewrote `loadDistributedTransactionRecoveryState`; `waitForDistributedTransactionRecoveryReplay` awaits the activation replay; new `isDiscoverableReplica`, `readOpenTransactionPage`.
- sql-query-engine-lifecycle-and-callback-dispatch.js: `activateDistributedTransactionRecovery` (no options), `setSystemCache` (no recovery reset).
- sql-query-engine-statement-execution.js `executeQuery` (cache hook removed); sql-query-engine-instance-initializer.js (helper import, `schemaRecoveryLeaders`,
  `transactionRecoveryActivationReplay` init, `transactionStateRecovered` removed); sql-query-engine-local-replicas.js (new, moved `resolveEngineLocalPartitionReplicas` + `resolveEngineLocalSystemTableReplicas`).
- raft/replica-leadership-state.js `isTenureTermStartApplied` (new); rebalancer/replica-placement-owner-tenure.js `isTermStartApplied` delegates.
- cdc-table-policy.js (two entries); partition-cdc-obligation-delivery.js `drivePrecondition` (NOT_RECORDED); -constants.js DRIVE.NOT_RECORDED;
  partition-cdc-delivery.js `getCDCSubscriptionDiagnostics` (`undrivenOwedObligations`).

## A successor must not
Commit, push or land; edit the sealed TX1 design/receipt (supersessions go to the owner); re-add any cache read of these tables; build stage 2d's
`endedAwaitingCache` guard; "fix" the pre-existing reds listed above inside this lever; run more than one heavy job at a time.

# Independent Verification Report: Lever 1 (Coordinator-Row Propagation Stop)

VERDICT: **approve** (owner R09 supersessions approved and recorded, TX1 restart milestone resolved and green, quest sealed, `evidence/receipt.json` generated with 14/14 passing receipts, ready for landing)

## 1. Content Reviewed & Candidate Identity

- **Worktree**: `/mnt/data/peter/projects/.worktrees/perf-lever1-20261128`, branch `perf/lever1-coordinator-row-propagation-20261128`
- **Base HEAD**: `fab0dce8ab93aa94a8743d3d96840c2f13532d89` (`origin/main` `ab347e9625a64ed24b7700b8f958bd54d8e3db06` + transaction telemetry export)
- **Initial candidate snapshot**: `d9123a81ea793f0935e1f3ef078f61ac4fe15d97` (pre-seal-refresh; witness-only red baseline: `3048b990972692ea07fb7c6bb1e711b07a40e634`)
- **Final verified candidate snapshots**: `1c8d83e6da74f084efb5722353ada4224d06f0e6` (pre-seal code+witnesses) and **`c9963a986f9ce00c0cef928358ddddda34cbab54`** (acceptance-complete with TX1 restart-milestone resolution, sealed `quest.json`, `log.ndjson` with `candidateDigest: 35ffdf95683bcee253ae243618eb2b8313c024c25e5652a22c56d6294cd9c1f4`, generated `solve/quests/coordinator-row-propagation-stop/evidence/receipt.json` 14/14 pass, and refreshed `test/shards/impact-graph-seal.json`)
- **Contracts reviewed**:
  - `solve/quests/coordinator-row-propagation-stop/quest.json` (sealed at `fab0dce8ab93aa94a8743d3d96840c2f13532d89`)
  - `solve/quests/coordinator-row-propagation-stop/evidence/receipt.json` (`test-receipt/1`, 14/14 passing receipts covering all 13 `requiredReceipts` + `tx1-restart-milestone-local-replica-discovery`)
  - `reports/lever1-coordinator-row-propagation-design.md` (including section 6.2a addendum and section 9 rulings Q1-Q7)
  - Verification templates: `docs/development/verification-templates/recovery-replay.md`, `sweep-timer.md`, `owner-interaction.md`, `adversarial-js-intrinsics.md`

### Repairs Applied During Verification Before Final Lab & Mutant Proof

1. **Unused-export ratchet (`node scripts/check-unused-exports.js`)** [VERIFIED]:
   - Initial check on `d9123a81ea793f0935e1f3ef078f61ac4fe15d97` reported 25 new unused exports against main's baseline (23 pre-existing on `ab347e962` + 2 introduced by Lever 1):
     - `src/query/distributed/distributed-transaction-recovery.js::groupParticipantRowsByTransactionId` (previously consumed by the deleted `filterEligibleRecoveryRows` in `src/query/sql-query-engine-transaction-recovery-methods.js`)
     - `test/test-helpers/coordinator-table-replica-fixture.js::COORDINATOR_PARTITION_ID` (helper-internal constant)
   - Both symbols were de-exported. Re-running `node scripts/check-unused-exports.js` via `tools/heavy.sh` reported `1319/1297 unused export(s) (23 new, 1 removed)` - 0 new unused exports attributable to Lever 1 (`src/cache/cdc-table-policy.js::isKnownSystemTable` is 1 removed).
2. **Import-graph seal (`test/shards/impact-graph-seal.json`)** [VERIFIED]:
   - Refreshed via `node scripts/generate-global-owner-debt-inventory.js --refresh-import-graph-only` (`snapshotDigest: d4b5ef0c4f4ed848e75c084a2cca054c9f8f97c0288a4a8c38d25630edd4ad28`, `sealByteDigest: 517ea2930dae67a8e78b1a3aa8b7110611a934243606d5a4020ca94cea682295`).
3. **Mutant-survival hardening in witnesses** [VERIFIED]:
   - Initial 14-mutant pass on `161cfe0810f32a7bc0c3ad5b38cd24c27781834a` killed 9/14 mutants and exposed 5 surviving mutants (`M3`, `M4`, `M6`, `M9`, `M11`).
   - Added `driveState: drive.state` (`PARTITION_CDC_OBLIGATION_DRIVE_STATE.NOT_RECORDED`) to witness `Q2` in `test/partition/coordinator-row-cdc-policy.test.js:145-156`, and added subtest `leader term-start barrier, replica readiness and 256-row page cursor over expired undecided rows` to `test/query/transaction-recovery-local-replica-discovery.test.js:415-452`.
   - Re-running `lab/lever1/scripts/run-mutants.mjs` via `tools/heavy.sh` killed **14/14 mutants (0 survived)**.

---

## 2. Static & Guideline Checks (`tools/light.sh` and `tools/heavy.sh`)

All checks were executed on the 22 changed and new JS files (`13` source files, `9` test/fixture files):

| Check | Lane | Scope | Result |
| --- | --- | --- | --- |
| `npx eslint` | `light.sh` | 22 changed/new JS files | **PASS** (0 errors, 0 warnings) |
| `node scripts/check-guideline-literals.js` | `light.sh` | 22 changed/new JS files (13 governed `src/` files) | **PASS** (0 new violations, 12 inherited) |
| `node scripts/check-guideline-navigability.js` | `light.sh` | 22 changed/new JS files (13 governed `src/` files) | **PASS** (0 violations, 85 inherited) |
| `node scripts/check-guideline-decision-boundaries.js` | `light.sh` | 22 changed/new JS files (13 governed `src/` files) | **PASS on changed files** (0 in changed files; 1 pre-existing repo-wide scan entry in `src/node/participant-release-client.js`) |
| `node scripts/check-guideline-silent-catch.js` | `light.sh` | 22 changed/new JS files (13 governed `src/` files) | **PASS** (0 violations, 2 inherited) |
| `node scripts/check-guideline-ambient-intrinsics.js` | `light.sh` | 22 changed/new JS files | **PASS** (0 violations) |
| `node scripts/check-complexity.js --scoped` | `light.sh` | 22 changed/new JS files | **PASS** (0 new over threshold, 9 baseline) |
| `node scripts/check-cognitive-complexity.js --scoped` | `light.sh` | 22 changed/new JS files | **PASS** (0 new over threshold, 1 baseline) |
| `node scripts/check-file-size-thresholds.js --base HEAD <files>` | `light.sh` | 22 changed/new JS files vs `fab0dce8a` | **PASS** (`0/21` source over 800 lines, `0/21` test over 1500 lines; `distributed-transaction-recovery.js` is 787 lines) |
| `node scripts/check-unused-exports.js` | `heavy.sh` | Full repository | **PASS relative to base** (23 pre-existing on `ab347e962`, 0 new from Lever 1, 1 removed: `src/cache/cdc-table-policy.js::isKnownSystemTable`) |
| `node scripts/generate-global-owner-debt-inventory.js --refresh-import-graph-only` | `heavy.sh` | Full repository | **PASS** (`test/shards/impact-graph-seal.json` refreshed and verified) |

### Full-Tree Navigability & Literals Baseline Audit for Removed Symbols

- **`scripts/check-guideline-literals-baseline.json`** [VERIFIED]:
  - Holds **0 stale entries** for `recoverDistributedTransactionStateFromCache`, `loadSystemTableRows`, or `filterEligibleRecoveryRows`. Its only entry for `src/query/sql-query-engine-transaction-recovery-methods.js` is `'critical'` in `buildDistributedTransactionMutationOptions` (still present at line 208).
- **`scripts/check-guideline-navigability.js` (full-tree run via `heavy.sh`)** [VERIFIED]:
  - Prints two tightening hints across the repository:
    - `Baseline can be tightened from 1856 to 1849 in navigability owner_port_feature_detection: scripts/check-guideline-navigability-baseline-owner_port_feature_detection.json.`
    - `Baseline can be tightened from 923 to 916 in navigability typeof_dual_paths: scripts/check-guideline-navigability-baseline-typeof_dual_paths.json.`
  - In `src/query/sql-query-engine-transaction-recovery-methods.js`, the deleted methods account for:
    - **3 entries** in `scripts/check-guideline-navigability-baseline-owner_port_feature_detection.json`: `recoverDistributedTransactionStateFromCache` (line 11923) and `loadSystemTableRows` (lines 11941, 11950). (The other 4 of the 7 total reduction are pre-existing on `fab0dce8a`.)
    - **2 entries** in `scripts/check-guideline-navigability-baseline-typeof_dual_paths.json`: `loadSystemTableRows` (lines 5929, 5938). (The other 5 of the 7 total reduction are pre-existing on `fab0dce8a`.)
  - Additionally, `scripts/check-guideline-decision-boundaries-baseline.json` holds **1 entry** for deleted `recoverDistributedTransactionStateFromCache` (`mixed_cache_and_sql_decision`, line 4764).
  - Because `check-guideline-navigability.js` uses a count baseline over the full tree (which currently has 46 pre-existing unbaselined violations on `ab347e962`) and `scripts/check-guideline-*baseline*.json` are outside this quest's pathscope, those baseline files were not edited in this worktree and are recorded here for the guideline-baseline owner.

---

## 3. Focused Lab Run & Per-Subtest Comparison (`tools/focused.mjs`)

- **Command**:
  `node /mnt/data/peter/projects/lagrange-oltp-perf-20261128/tools/focused.mjs 1c8d83e6da74f084efb5722353ada4224d06f0e6 split fab0dce8ab93aa94a8743d3d96840c2f13532d89 /mnt/data/peter/projects/lagrange-oltp-perf-20261128/lab/lever1/focused <14 test files>`
- **Authoritative outputs**:
  - Placement log: `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/lab/lever1/focused/1c8d83e6da74-mx0mvh6m-255522-tv-dator.log` (`1c8d83e6da74-mx0mvh6m-255522-tv-dator.err` is 0 bytes)
  - Exit record: `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/lab/lever1/focused/exit.json` -> `{"status":0,"foreignLedgerEntries":0,"finishedAt":"2026-11-28T16:38:01.853Z"}`
- **Per-file and per-subtest comparison against base (`fab0dce8a`) and main corpus (`lab/main-corpus-ab347e962/lab-test-all.log`)** [VERIFIED]:

| Test File | Lane | Base (`fab0dce8a`) Subtests | Main Corpus (`ab347e962`) | Candidate Lab (`1c8d83e6da74`) | Subtest / Assertion Diff |
| --- | --- | --- | --- | --- | --- |
| `test/partition/coordinator-row-cdc-policy.test.js` | ordinary | 1 ok, 3 fail (`W2`, `W1`, `Q2` red) | n/a (new witness) | **4/4 ok** (4 assertions, 3605 ms) | Red witnesses `W1`, `W2`, `Q2` turn green; control stays green |
| `test/query/transaction-recovery-local-replica-discovery.test.js` | ordinary | 5 ok, 4 fail (`W3`, `W4`, `G3`x2 red; +1 new subtest red on base) | n/a (new witness) | **10/10 ok** (10 assertions, 2250 ms) | Red witnesses `W3`, `W4`, `G3` (isolation + activation), and leader term-start barrier / 256-row paging turn green; `lagging follower`, `readiness`, `Q1`, `RW4`, `RW5` green on both |
| `test/integration/transaction-recovery-local-replica-discovery.integration.test.js` | exclusive | 3 ok, 1 fail (`G1` red) | n/a (new witness) | **4/4 ok** (4 assertions, 3257 ms) | Red witness `G1` turns green; `RW1/RF`, `RW3`, `RW2` green on both |
| `test/bootstrap/node-joining-service-message-group-activation.test.js` | bootstrap | 12/12 subtests ok (54 assertions) | ok (54 assertions) | **12/12 subtests ok** (54 assertions, 1940 ms) | Identical subtests; subtest #10 uses `latency_groups` as sample propagated table instead of `sql_transactions` |
| `test/cache/default-cache-sync-table-selection.test.js` | ordinary | 13/13 subtests ok (257 assertions) | ok (257 assertions) | **13/13 subtests ok** (259 assertions, 422 ms) | +2 assertions: `sql_transactions` and `sql_transaction_participants` moved from 23->21 propagated tables to non-propagated list (2 assertions per non-propagated table vs 1 per propagated) |
| `test/query/transaction-participant-set-authority.test.js` | ordinary | 16/16 subtests ok (16 assertions) | ok (16 assertions) | **16/16 subtests ok** (16 assertions, 1487 ms) | Subtests #9 and #10 re-expressed over local leader replica of coordinator store instead of cache double |
| `test/transaction/transaction-support.test.js` | ordinary | 12/12 subtests ok (63 assertions) | ok (63 assertions) | **12/12 subtests ok** (66 assertions, 1692 ms) | +3 assertions in subtest #12: verifies `isSweepEligibleTransactionRow`, `recoverFromSystemTables`, plus `status-only discovery never reads the terminal row` across all 3 scenarios |
| `test/query/distributed-transaction-coordinator.test.js` | ordinary | 22/22 subtests ok (131 assertions) | ok (131 assertions) | **22/22 subtests ok** (131 assertions, 1063 ms) | Identical |
| `test/query/transaction-recovery-decision-validation.test.js` | ordinary | 13/13 subtests ok (13 assertions) | ok (13 assertions) | **13/13 subtests ok** (13 assertions, 515 ms) | Identical |
| `test/query/transaction-recovery-owner-key.test.js` | ordinary | 6/6 subtests ok (6 assertions) | ok (6 assertions) | **6/6 subtests ok** (6 assertions, 1728 ms) | Identical |
| `test/query/transaction-recovery-ownership.test.js` | ordinary | 14/14 subtests ok (14 assertions) | ok (14 assertions) | **14/14 subtests ok** (14 assertions, 490 ms) | Identical |
| `test/query/transaction-recovery-poison-row-attribution.test.js` | ordinary | 5/5 subtests ok (34 assertions) | ok (34 assertions) | **5/5 subtests ok** (34 assertions, 530 ms) | Identical |
| `test/query/transaction-review-adversarial.test.js` | ordinary | 15/15 subtests ok (15 assertions) | ok (15 assertions) | **15/15 subtests ok** (15 assertions, 1476 ms) | Identical (`R2-D`, `R2-E` preserved) |
| `test/partition/partition-cdc-obligation.test.js` | ordinary | 26/26 subtests ok (26 assertions) | ok (26 assertions) | **26/26 subtests ok** (26 assertions, 5109 ms) | Identical (`TX1 O1-O21` preserved) |

---

## 4. Mutant Survival Analysis

Executed via `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/lab/lever1/scripts/run-mutants.mjs` in `tools/heavy.sh` (results saved in `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/lab/lever1/candidate/mutants.json`). Every mutant was planted into the candidate source file, tested against the named witness file, and restored:

| ID | Target Predicate & File | Mutation | Witness File | Verdict |
| --- | --- | --- | --- | --- |
| `M1` | `isDiscoverableReplica` (`sql-query-engine-transaction-recovery-methods.js:49`) | Always return `false` | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M2` | `isDiscoverableReplica` (`sql-query-engine-transaction-recovery-methods.js:54`) | Require `replica.isLeader === true` (exclude follower replicas, reverting 6.2a G1 ruling) | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M3` | `isDiscoverableReplica` (`sql-query-engine-transaction-recovery-methods.js:54`) | Omit leader term-start barrier (`return true` after open check) | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M4` | `isDiscoverableReplica` (`sql-query-engine-transaction-recovery-methods.js:50`) | Omit `isShutdown` / `initialized` / `db.open` guard | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M5` | `readOpenTransactionPage` (`sql-query-engine-transaction-recovery-methods.js:64`) | Never wrap cursor to `DISCOVERY_CURSOR_START` after a partial page (`< 256` rows) | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M6` | `readOpenTransactionPage` (`sql-query-engine-transaction-recovery-methods.js:64`) | Never advance cursor to `rows[255].transaction_id` on a full 256-row page | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M7` | `readOpenTransactionPage` (`sql-query-engine-transaction-recovery-methods.js:38`) | Include terminal statuses (`COMMITTED`, `ROLLED_BACK`) in `OPEN_TRANSACTION_STATUSES` | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M8` | `drivePrecondition` (`partition-cdc-obligation-delivery.js:378`) | Omit `!isTableCdcObligationRecorded(owner.tableName) ? DRIVE.NOT_RECORDED` guard | `test/partition/coordinator-row-cdc-policy.test.js` | **KILLED** |
| `M9` | `drivePrecondition` (`partition-cdc-obligation-delivery.js:378`) | Return `DRIVE.NO_SUBSCRIBERS` instead of `DRIVE.NOT_RECORDED` | `test/partition/coordinator-row-cdc-policy.test.js` | **KILLED** |
| `M10` | `isSweepEligibleTransactionRow` (`distributed-transaction-recovery.js:99`) | Ignore `hasRecordedDecisionOrPostDecisionStatus(row)` | `test/query/transaction-participant-set-authority.test.js` | **KILLED** |
| `M11` | `isSweepEligibleTransactionRow` (`distributed-transaction-recovery.js:103`) | Ignore `deadline <= now` for undecided open rows | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M12` | `isSweepEligibleTransactionRow` (`distributed-transaction-recovery.js:95`) | Ignore `isFullyTerminalTransactionRow(row, participantRows)` | `test/query/transaction-participant-set-authority.test.js` | **KILLED** |
| `M13` | `restoreDiscoveredRows` (`distributed-transaction-recovery-discovery.js:46`) | Batch call `recoverFromSystemTables(payload)` without per-row `try/catch` isolation | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |
| `M14` | `restoreDiscoveredRows` (`distributed-transaction-recovery-discovery.js:55`) | Swallow discovery error without calling `reportRecoveryDiscoveryRefusal` | `test/query/transaction-recovery-local-replica-discovery.test.js` | **KILLED** |

---

## 5. Verification Templates Checklist

### 5.1 Template: `recovery-replay` (`docs/development/verification-templates/recovery-replay.md`)

1. **Never clobber live with stale** [VERIFIED]:
   - **Durable authority & discovery separation**: Discovery (`loadDistributedTransactionRecoveryState` in `src/query/sql-query-engine-transaction-recovery-methods.js:147-159`) is strictly a candidate-ID hint from local replicas (`leader` after `isTenureTermStartApplied` or `follower`). Every discovered row is restored via `restoreDiscoveredRows` -> `recoverFromSystemTables` (`src/query/distributed/distributed-transaction-recovery.js:608-781`) with `binding: RECOVERED_WORKFLOW_BINDING.WORKFLOW_ID_ONLY` and `ownerKey: TRANSACTION_RECOVERY_OWNER_KEY`, `recoveryDiscovered: true`.
   - **In-memory clobber guard**: `DurableWorkflowCoordinator.restoreRecoveredWorkflowRow` (`src/workflow/durable-workflow-coordinator.js:650-655`) checks `const existingWorkflow = this.getWorkflowById(String(workflowRecord.workflowId || '')); if (existingWorkflow) return null;`. Furthermore, `recoverFromSystemTables` (`src/query/distributed/distributed-transaction-recovery.js:618,655,744-756`) captures `knownIds = new Set(this.workflowCoordinator.workflowsById.keys())`, filters participant rows against `knownIds`, and only adds `restoredWorkflowIds` (newly inserted into `workflowsById`) to `this.recoveredTransactionIds`. Thus a live in-flight transaction on the coordinator engine is never enrolled in `recoveredTransactionIds`, never has its `participants` Map overwritten, and never has its session binding (`workflowsByOwnerKey`) disturbed.
   - **Authoritative re-read before any stage**: When `resumeRecoveredTransactions` or `runRecoverySweep` drives a `recoveryDiscovered: true` workflow, `redriveRecoveredTransaction` delegates to `redriveAuthoritativeRecovery` (`src/query/distributed/distributed-transaction-recovery-authority.js:207-235`), which calls `refreshRecoveryAuthority` (`:184-198`) to re-read `sql_transactions` and `sql_transaction_participants` from the authoritative partition owner via `readTransactionRecoveryState` before any freeze, decision, or participant RPC.
   - **Witnesses**: `RW5` (`test/query/transaction-recovery-local-replica-discovery.test.js:368-413`), `lagging follower` (`:209-240`), `TX1 Q4` (`test/query/transaction-recovery-ownership.test.js:124-156`).
2. **Restart vs live discrimination** [VERIFIED]:
   - Discriminator: `this.workflowCoordinator.workflowsById.has(transactionId)` (`knownIds` in `recoverFromSystemTables` + `restoreRecoveredWorkflowRow` line 655) combined with `RECOVERED_WORKFLOW_BINDING.WORKFLOW_ID_ONLY` and `TRANSACTION_RECOVERY_OWNER_KEY`.
   - On restart, `workflowsById` is empty, so all non-terminal eligible rows discovered from the local replica are restored under `TRANSACTION_RECOVERY_OWNER_KEY` (`recoveryDiscovered: true`). While live, any transaction currently in `workflowsById` on this coordinator is skipped by `restoreRecoveredWorkflowRow`; any unknown transaction ID discovered on the replica is enrolled by `workflowId` only (`WORKFLOW_ID_ONLY`), so it cannot collide with or hijack any live session's `sessionId` in `workflowsByOwnerKey`.
   - False-positive cost: A lagging follower replica may discover a transaction ID that another engine (or this engine, after removing a finished workflow) already settled at the owner. The cost is bounded to one local index row scan + one authoritative owner read (`refreshRecoveryAuthority`), which sees `terminalSettled.settled === true` and performs zero writes and zero participant RPCs (proven by `lagging follower` in `test/query/transaction-recovery-local-replica-discovery.test.js:209-240` and `RW3` in `test/integration/transaction-recovery-local-replica-discovery.integration.test.js:163-209`).
3. **Lost-enlistment refusal** [VERIFIED]:
   - `DurableWorkflowCoordinator.executeParticipantStage` (`src/workflow/durable-workflow-coordinator.js:367-377`) refuses with `WORKFLOW_ERROR_MSG.ENLISTED_PARTICIPANTS_MISSING` if `participantKeys.length === 0 && (workflow.enlistedParticipantCount || 0) > 0`.
   - For recovered transactions, `authorityCandidate` (`src/query/distributed/distributed-transaction-recovery-authority.js:127-169`) parses `participant_set_text` via `readParticipantSet`, verifies `frozen_participant_count === pairs.length`, validates `validateRecoveredTransactionDecision(candidate, row)`, and restores every participant in `pairs` into `candidate.participants` (`restoredParticipants`, `:90-122`). A missing participant row in `sql_transaction_participants` restores with status `FAILED` (`prepareEvidenceRetained: false`), never `COMMITTED` and never omitted from `candidate.participants`.
   - Witness: `test/query/transaction-recovery-poison-row-attribution.test.js:108-143`, `test/query/transaction-review-adversarial.test.js` (`R2-D`, `R2-E`).
4. **Replay idempotence** [VERIFIED]:
   - Up to `RF` engines hosting replicas of `sql_transactions` may discover and re-drive the same abandoned transaction concurrently.
   - Coordinator metadata CAS/insert-once: `freezeParticipantSet` uses compare-and-set on `participant_set_state`; `recordTransactionDecision` uses insert-once decision recording (`distributed-transaction-decision-protocol.js`).
   - Participant-side idempotence: each participant `PartitionService` records `_participant_transactions` and `_partition_statement_outcomes` (`txop:%`) inside the Raft application transaction and increments `_partition_write_generation` once per applied decision.
   - Witnesses: `RW1/RF` (`test/integration/transaction-recovery-local-replica-discovery.integration.test.js:108-132`: two replica-hosting engines both discover and re-drive; all 3 participant replicas apply the 2 rows once, `txopOutcomes: 2`, `generationStep: 1`) and `RW3` (`:163-209`: held discoverer released after completion writes 0 mutations).
5. **Absence-proves-nothing** [VERIFIED]:
   - When `readRecoveryAuthority` (`src/query/distributed/distributed-transaction-recovery-authority.js:171-198`) returns `UNAVAILABLE`, `MISSING`, `INVALID`, or `LEGACY`, `refreshRecoveryAuthority` sets `tx.decisionReadState = authority.state` and returns `false`. `redriveAuthoritativeRecovery` (`:208-209`) returns `held()` (`buildDecisionInDoubtResult(tx)`), retaining the obligation in `workflowsById` and `recoveredTransactionIds` for future sweeps without writing or sending participant requests.
   - Witness: `RW4` (`test/query/transaction-recovery-local-replica-discovery.test.js:345-366`).
6. **Recovery completes useful work** [VERIFIED]:
   - Tested across real 3-replica `rs-raft` participant groups in `test/integration/transaction-recovery-local-replica-discovery.integration.test.js`:
     - Abandoned after COMMIT decision (`RW1/RF`, `G1`, `RW3`) -> reaches `COMMITTED` across all 3 participant replicas.
     - Abandoned in `ACTIVE` (OPEN) past deadline (`RW2`, `:211-238`) -> freezes participant set, records `ROLLBACK` decision, rolls back participants, and transitions row to `ROLLED_BACK`.
   - Once `result.success === true`, `redriveAuthoritativeRecovery` (`:230-233`) sets `tx.recoveryDiscovered = false` and deletes `tx.transactionId` from `coordinator.recoveredTransactionIds`, bounding retained recovery obligations.

### 5.2 Template: `sweep-timer` (`docs/development/verification-templates/sweep-timer.md`)

1. **Clock and timer ownership** [VERIFIED]:
   - `DistributedTransactionCoordinator` owns `this.now` (injected clock seam `nowFn` from `SQLQueryEngine`) and `this.recoverySweepTimer` (`src/query/distributed/distributed-transaction-recovery.js:495-521`).
   - `startRecoverySweep()` arms `setInterval(..., this.recoverySweepIntervalMs)`, calls `.unref()` on the background interval timer, and immediately returns `this.discoverRecoveryObligations()` (the first pass promise).
   - `stopRecoverySweep()` calls `clearInterval(this.recoverySweepTimer)` and nulls the reference, invoked deterministically by `SQLQueryEngine.shutdown()` (`src/query/sql-query-engine-lifecycle-and-callback-dispatch.js:257`).
   - Tests drive `runRecoverySweep()` and `loadDistributedTransactionRecoveryState()` deterministically using fixed `nowFn: () => NOW` without sleeping on wall-clock timers.
2. **Role/authority gating** [VERIFIED]:
   - `isDiscoverableReplica(replica)` (`src/query/sql-query-engine-transaction-recovery-methods.js:49-56`) gates leader replicas on `replica.leadershipTenure !== null && isTenureTermStartApplied(replica.raft.readStatus(), replica.leadershipTenure)` (`status.currentTermApplied === true && status.term === tenure.term`, shared with `src/rebalancer/replica-placement-owner-tenure.js:59` via `src/raft/replica-leadership-state.js:62`).
   - Follower replicas are permitted to discover (`replica.isLeader !== true`) per the 6.2a ruling (closing gap G1 when the leader node's runtime engine is not yet active), because discovery is only a hint and every re-drive re-reads the authoritative partition owner through `readRecoveryAuthority` before executing any stage.
   - Any node hosting no replica of `sql_transactions` discovers nothing (`W4`).
3. **JS-memory crash-equivalence** [VERIFIED]:
   - Re-driving a discovered obligation on a peer engine or restarted engine runs `refreshRecoveryAuthority` (`distributed-transaction-recovery-authority.js:184-198`), which reconstructs `tx.participants` from durable `participant_set_text` and durable `sql_transaction_participants` rows (`restoredParticipants`, `:90-122`), setting non-settled participant statuses to `PREPARED` (only if complete prepare evidence is retained) or `FAILED` so decision fan-out is never suppressed by stale in-memory participant status.
4. **Detection windows** [VERIFIED]:
   - `isSweepEligibleTransactionRow(row, now)` (`src/query/distributed/distributed-transaction-recovery.js:92-104`) only selects a non-terminal row before `timeout_deadline` if `hasRecordedDecisionOrPostDecisionStatus(row)` is true (`COMMITTING`, `ROLLING_BACK`, `FAILED`, or decision column populated). An undecided `ACTIVE`/`PREPARING`/`PREPARED` row is eligible only when `deadline <= now` (or deadline non-finite / `<= 0`).
   - Even if a decided in-flight transaction on the coordinator is seen by its own node's sweep before completion, `knownIds` in `recoverFromSystemTables` prevents it from being restored as `recoveryDiscovered`, and `runRecoverySweep` (`:368-370`) only sweeps non-`recoveryDiscovered` workflows when `this.isTransactionBudgetExceeded(tx)` is true (`RW5`, `test/query/transaction-recovery-local-replica-discovery.test.js:368-413`).
5. **Sweep starvation & bounded scans** [VERIFIED]:
   - Previously, every engine scanned all historical rows of `sql_transactions` and `sql_transaction_participants` in `SystemTableCache` (`O(history)`, measured 60.8 ms per pass at 10,000 past transactions with `P=5`).
   - Now, `readOpenTransactionPage` (`src/query/sql-query-engine-transaction-recovery-methods.js:35-67`) queries `idx_sql_transactions_status` for the 6 non-terminal statuses with `AND transaction_id > ? ORDER BY transaction_id LIMIT 256`, advancing a per-replica cursor in `this.recoveryDiscoveryCursors` (`WeakMap`) when a full 256-row page is returned and wrapping to `''` when a page ends short.
   - Measured in `W3` and `lab/lever1/candidate/discovery-pass-cost-candidate.txt`: pass cost at 10,000 past transactions + 5 open rows is **0.15 ms p50** (examining `<= 5` rows) vs **60.79 ms p50** on base (examining `60,005` rows).
   - Poison-row isolation (`G3`, `restoreDiscoveredRows` in `src/query/distributed/distributed-transaction-recovery-discovery.js:44-58`): each row in the 256-row page is passed to `recoverFromSystemTables` inside its own `try / catch`; a malformed row logs `RECOVERY_SWEEP_LOG_MSG` with `transactionId`, `sessionId`, `errorCode`, and `decisionDimension` on every pass without blocking the remaining rows in the page or preventing `startRecoverySweep()` from arming the periodic timer during `activateDistributedTransactionRecovery()`.

### 5.3 Template: `owner-interaction` (`docs/development/verification-templates/owner-interaction.md`)

1. **Single semantic question owner** [VERIFIED]:
   - *Question 1*: Does a committed write to a system table owe a durable CDC obligation and internal cache propagation?
     - **Owner**: `src/cache/cdc-table-policy.js` (`SYSTEM_TABLE_CDC_POLICIES`, `isTableCdcObligationRecorded`, `isTableInternalCachePropagationEnabled`). Both `sql_transactions` and `sql_transaction_participants` now use `CDC_POLICY_CLASS.CONTROL_NO_INTERNAL_PROPAGATION` (`internalCachePropagation: false`, `readinessRelevant: false`, `bootstrapHydrationMode: NONE`, `externalCdcAllowed: false`), matching `sql_write_operations`.
   - *Question 2*: Should the partition CDC delivery lane drive owed rows present in `_cdc_obligations`?
     - **Owner**: `drivePrecondition` in `src/partition/partition-cdc-obligation-delivery.js:375-383`, which consults `isTableCdcObligationRecorded(owner.tableName)` and returns `DRIVE.NOT_RECORDED` (`'not_recorded'`) when false, while `getCDCSubscriptionDiagnostics()` in `src/partition/partition-cdc-delivery.js:626-627` reports `undrivenOwedObligations`.
   - *Question 3*: Which transactions are candidates for distributed transaction recovery on a node, and what is their authoritative state?
     - **Discovery owner**: `SQLQueryEngineTransactionRecoveryMethods.loadDistributedTransactionRecoveryState` (`src/query/sql-query-engine-transaction-recovery-methods.js:147-159`) reading local replicas resolved by `resolveEngineLocalSystemTableReplicas` (`src/query/sql-query-engine-local-replicas.js:51-56`).
     - **Authoritative decision owner**: `redriveAuthoritativeRecovery` (`src/query/distributed/distributed-transaction-recovery-authority.js:207-235`), which re-reads the partition owner via `ControlPlaneSystemTableGateway.readAuthoritativeRows` before any recovery stage.
2. **Interaction owner and typed boundary** [VERIFIED]:
   - Between `ReplicaPlacementOwnerTenure` (`src/rebalancer/replica-placement-owner-tenure.js:59`) and recovery discovery (`src/query/sql-query-engine-transaction-recovery-methods.js:55`): both consume the single canonical term-start barrier predicate `isTenureTermStartApplied(status, tenure)` exported by `src/raft/replica-leadership-state.js:62-64`.
   - Between `SQLQueryEngine` and `DistributedTransactionCoordinator`: `loadRecoveryStateForSweep` returns `{transactions, participants: [], writeOperations: []}`; `discoverRecoveryObligations` (`src/query/distributed/distributed-transaction-recovery.js:475-486`) passes the payload to `restoreDiscoveredRows` (`src/query/distributed/distributed-transaction-recovery-discovery.js:44-58`), which calls `recoverFromSystemTables` per row.
   - Between `SQLQueryEngine.activateDistributedTransactionRecovery()` and readiness probes (`waitForDistributedTransactionRecoveryReplay()`): `this.transactionRecoveryActivationReplay` holds the promise chaining `startRecoverySweep()`'s first discovery pass into `resumeRecoveredDistributedTransactions()` (`src/query/sql-query-engine-lifecycle-and-callback-dispatch.js:112-123`, `src/query/sql-query-engine-transaction-recovery-methods.js:130-136`).
3. **Paired-invariant / ping-pong attack** [VERIFIED]:
   - *Invariant A (Efficiency / No O(history) scan or cache broadcast)*: Coordinator writes produce 0 CDC obligations and 0 cache rows (`W1`, `W2`), discovery examines `O(open)` rows (`W3`), and nodes without a replica do 0 discovery reads (`W4`).
   - *Invariant B (Recovery liveness & safety under crash/leader-dormancy/stale-follower)*: When a coordinator crashes after decision or while open, or when the leader replica's node has not yet activated its runtime engine (`G1`), active engines on follower-replica hosts discover the row from their local replicas without cache rows and complete the transaction idempotently (`RW1/RF`, `G1`, `RW2`, `RW3`), while a lagging follower seeing an already-settled row performs 0 writes and 0 participant requests (`lagging follower`).
   - Both sides are proven green in the same deterministic witness suite (`test/query/transaction-recovery-local-replica-discovery.test.js` and `test/integration/transaction-recovery-local-replica-discovery.integration.test.js`).
4. **Stale-then-fresh transition through existing bindings** [VERIFIED]:
   - Exercised in:
     - `lagging follower` (`test/query/transaction-recovery-local-replica-discovery.test.js:209-240`): local follower replica holds stale `COMMITTING` row while owner has already transitioned to `COMMITTED`; discovery restores the candidate obligation, `redriveAuthoritativeRecovery` reads the fresh owner state, performs 0 writes/RPCs, and clears the obligation (`getRecoveryObligation(id) === null`).
     - `RW3` (`test/integration/transaction-recovery-local-replica-discovery.integration.test.js:163-209`): one discoverer is held at its first authoritative owner read while the second discoverer completes the transaction on the real 3-replica participant group; when released, the held discoverer reads the freshly settled owner state and writes 0 mutations.
     - `Q2` (`test/partition/coordinator-row-cdc-policy.test.js:127-157`): 4096 pre-existing owed obligations from the old policy remain in `_cdc_obligations` on a coordinator partition after policy transition; `driveCdcObligations('leader_elected')` transitions immediately to `DRIVE.NOT_RECORDED` (`delivered: 0`, `retryArmed: false`), `admitCdcOwedWork` admits new writes (`ADMITTED`), and `getCDCSubscriptionDiagnostics().undrivenOwedObligations` reports `4096`.
5. **Pressure and backoff attack** [VERIFIED]:
   - Under a CDC delivery backlog, coordinator writes previously hit the 4096 `OWED_MAX_EVENTS` bound in `admitCdcOwedWork` (`src/partition/partition-cdc-owed-admission.js:43,69-78`) and failed with retryable `WRITE_CDC_CAPACITY`. Because `requiredCdcSlots` checks `if (!isTableCdcObligationRecorded(service.tableName)) return 0;`, coordinator writes no longer consume CDC obligation capacity or suffer `WRITE_CDC_CAPACITY` refusals, even if 4096 legacy owed rows sit in `_cdc_obligations` (`Q2`).
   - Recovery sweep deferral (`shouldDeferRecoverySweepError`, `deferRecoverySweep`, `isRecoverySweepDeferred` in `src/query/distributed/distributed-transaction-recovery.js:350-360,392-434,528-560`) is preserved unchanged.
6. **Wake / release-path attack** [VERIFIED]:
   - At engine activation (`activateDistributedTransactionRecovery`), `startRecoverySweep()` runs the first discovery pass immediately and chains `resumeRecoveredDistributedTransactions()` into `this.transactionRecoveryActivationReplay`, which `waitForDistributedTransactionRecoveryReplay()` awaits (`src/query/sql-query-engine-transaction-recovery-methods.js:130-136`).
   - Subsequent passes run every `recoverySweepIntervalMs` (1000 ms). When a leader replica finishes applying its term-start entry (`currentTermApplied === true`), `isDiscoverableReplica` transitions from `false` to `true` on the next pass (`leader term-start barrier, replica readiness and 256-row page cursor over expired undecided rows`).
7. **Projection-authority attack** [VERIFIED]:
   - Removed the cache projection (`SystemTableCache`) from recovery discovery altogether; local replica SQLite rows are consumed only as a candidate-ID discovery hint, never as decision authority (`redriveAuthoritativeRecovery` re-reads the owner before any stage).
   - `getCDCSubscriptionDiagnostics().undrivenOwedObligations` is purely diagnostic and never gates write admission (`Q2`).
8. **Controlled-negative / treatment-fidelity attack** [VERIFIED]:
   - All red witnesses (`W1`, `W2`, `W3`, `W4`, `G1`, `G3`x2, `Q2`) were executed against the unchanged base tree (`fab0dce8a` in `lab/lever1/base/*.tap`) where they failed for the exact expected causes, and against the candidate (`lab/lever1/candidate/*.tap` and `lab/lever1/focused/`) where they passed.
   - All 14 planted source mutants in `lab/lever1/scripts/run-mutants.mjs` were killed (`14/14 KILLED`).
9. **No legacy, fallback, or local escape hatch** [VERIFIED]:
   - Grep across `src/` confirms `recoverDistributedTransactionStateFromCache`, `loadSystemTableRows`, `filterEligibleRecoveryRows`, and `transactionStateRecovered` are completely deleted.
   - `executeQuery` (`src/query/sql-query-engine-statement-execution.js:275-280`) and `setSystemCache` (`src/query/sql-query-engine-lifecycle-and-callback-dispatch.js:75-101`) contain no cache-recovery fallback or hook.
   - No flag, mode, dual-source read, or cache fallback exists on the discovery or CDC policy path.
10. **Contract + registry + proof stay aligned** [VERIFIED]:
    - `test/shards/impact-graph-seal.json` is refreshed and verified against the live import graph producer.
    - All touched `coupledPairs` owners in `test/shards/impact-contracts.json` (`src/partition/partition-cdc-delivery.js`, `src/partition/partition-cdc-obligation-delivery.js`, `src/raft/replica-leadership-state.js`) preserve their registered contracts (`test/partition/partition-cdc-obligation.test.js` 26/26 green).
11. **Declared runtime and composition surfaces** [VERIFIED]:
    - `src/query/sql-query-engine-local-replicas.js` centralizes `resolveEngineLocalPartitionReplicas` and `resolveEngineLocalSystemTableReplicas` for both `schemaRecoveryLeaders` (`src/query/sql-query-engine-instance-initializer.js:396-399`) and `loadDistributedTransactionRecoveryState` (`src/query/sql-query-engine-transaction-recovery-methods.js:151-152`).
    - `src/query/distributed/distributed-transaction-recovery-discovery.js` owns `reportRecoveryDiscoveryRefusal` and `restoreDiscoveredRows`.
12. **Actual producer meaning, consumer and binding conformance** [VERIFIED]:
    - `OPEN_TRANSACTION_STATUSES` (`src/query/sql-query-engine-transaction-recovery-methods.js:37-38`) is derived directly from `Object.values(TRANSACTION_STATUS).filter((status) => !TERMINAL_TRANSACTION_STATUS.has(status))` (`['ACTIVE', 'PREPARING', 'PREPARED', 'COMMITTING', 'ROLLING_BACK', 'FAILED']`).
    - Witness `Q1` (`test/query/transaction-recovery-local-replica-discovery.test.js:312-343`) drives the real coordinator `begin` -> `executeWriteStatement` -> `commit` with a refused `COMMITTED` participant-row persistence and proves the `sql_transactions` row remains non-terminal (`COMMITTING` with `decision: 'COMMIT'`), proving that status-only discovery (`WHERE status IN (...)`) never misses a transaction with unpersisted terminal participant rows.

### 5.4 Template: `adversarial-js-intrinsics` (`docs/development/verification-templates/adversarial-js-intrinsics.md`)

1. **Numeric edge lattice** [VERIFIED]:
   - `isSweepEligibleTransactionRow` (`src/query/distributed/distributed-transaction-recovery.js:102-103`): `const deadline = Number(row.timeout_deadline); return !Number.isFinite(deadline) || deadline <= 0 || deadline <= now;` - `NaN`, `±Infinity`, and `<= 0` are treated fail-safe as sweep-eligible (so a corrupt deadline cannot hide an abandoned row forever), while `authorityCandidate` (`src/query/distributed/distributed-transaction-recovery-authority.js:133`) and `isCanonicalTransactionEpoch` (`src/constants/transactions.js`) reject non-finite or negative `timeout_deadline` and non-canonical `transaction_epoch` (`!Number.isFinite(row.timeout_deadline) || row.timeout_deadline < 0`) as `TRANSACTION_AUTHORITY_STATE.INVALID` before any stage runs.
   - `validateRecoveredTransactionDecision` (`src/query/distributed/distributed-transaction-recovery-validation.js:145-146`) requires `Number.isInteger(tx.frozenParticipantCount) && tx.frozenParticipantCount >= 0`.
2. **Own-property discipline** [VERIFIED]:
   - `readTransactionDecisionField` (`src/query/distributed/distributed-transaction-recovery-validation.js:43-47`) uses `Object.prototype.hasOwnProperty.call(row, snakeKey)`.
   - SQLite rows returned by `replica.db.prepare(OPEN_TRANSACTION_ROWS_SQL).all(...)` in `readOpenTransactionPage` are fresh plain records created by `better-sqlite3` with every schema column of `sql_transactions` defined as an own data property.
3. **Accessor traps & TOCTOU** [VERIFIED]:
   - Discovery reads directly from the local replica's SQLite statement (`replica.db.prepare(OPEN_TRANSACTION_ROWS_SQL).all(...)`), producing fresh value records in a single synchronous turn (`loadDistributedTransactionRecoveryState` -> `restoreDiscoveredRows` -> `recoverFromSystemTables`).
   - Authoritative re-read (`refreshRecoveryAuthority`) constructs a fresh `candidate` record and validates it before `Object.assign(tx, authority.candidate)`.
4. **Prototype pollution** [VERIFIED]:
   - `recoveryDiscoveryCursors` is a `WeakMap` keyed by the replica object reference (`src/query/sql-query-engine-transaction-recovery-methods.js:149`), immune to `Object.prototype` key pollution.
   - `TERMINAL_TRANSACTION_STATUS` and `POST_DECISION_SWEEP_TRANSACTION_STATUS` are frozen `Set` instances (`Set.prototype.has`), not plain objects.
5. **Boxed and exotic primitives** [VERIFIED]:
   - `readRecoveredRowStatus` (`src/query/distributed/distributed-transaction-recovery-validation.js:99-108`), `isFullyTerminalTransactionRow` (`src/query/distributed/distributed-transaction-recovery-authority.js:83`), and `buildTransactionRecoveryIncompleteError` (`:85`) use strict `typeof value === 'string'` and `Number.isInteger(...)`, rejecting boxed `new String(...)` or `new Number(...)`.
   - Witness: `test/query/transaction-recovery-poison-row-attribution.test.js` (34 assertions).
6. **Mutable intrinsic methods** [VERIFIED]:
   - `node scripts/check-guideline-ambient-intrinsics.js` passed with 0 violations across all changed and new files.
7. **Digest/serialization coercion** [VERIFIED]:
   - `restoreDiscoveredRows` and `readOpenTransactionPage` perform no `String(x)` coercion on row objects; `reportRecoveryDiscoveryRefusal` reads typed properties (`error?.errorCode`, `error?.transactionId`, `error?.sessionId`, `error?.decisionDimension`).
8. **Array authenticity** [VERIFIED]:
   - `restoreDiscoveredRows` (`src/query/distributed/distributed-transaction-recovery-discovery.js:35,45`) and `recoverFromSystemTables` (`src/query/distributed/distributed-transaction-recovery.js:609-616`) guard every array input with `Array.isArray(...)`.

---

## 6. Acceptance Completion (Owner R09 Supersessions, TX1 Restart Milestone, Seal & Receipts)

1. **Owner ruling on the two recorded R09 supersessions** [APPROVED & RECORDED 2026-11-28]:
   - Owner ruling: *"Recovery discovers candidate IDs from the node's own `sql_transactions` replicas, including followers. Every recovery effect continues through the existing authoritative reread and decision owner. The restart fixture is updated to exercise that discovery source."*
   - **Supersession 1**: TX1 design sentence in `solve/quests/replicated-transaction-decision-and-apply/design-query-recovery-set-2026-10-11.md:74` (`"Cache rows discover exact IDs only."` -> `"The node's own sql_transactions replicas (including followers) discover candidate IDs only."`).
   - **Supersession 2 & TX1 restart-milestone resolution**: In `test/test-helpers/transaction-coordinator-group-fixture.js`, `recoverRows: true` hosts the leading local coordinator-table replica with zero cached coordinator rows, and `createPersistenceHold` holds in `afterMutation` (via `createCoordinatorGateway`) when a status predicate (`predicate !== isDecisionWrite`) matches an atomic decision write (`isDecisionWrite(mutation)`), so `statusWriteOf(TRANSACTION_STATUS.COMMITTING)` suspends the coordinator after the durable `COMMIT` decision + `COMMITTING` status is written to SQLite and before `submitMutation` returns to start participant fan-out. In `test/integration/transaction-coordinator-restart.integration.test.js`, `atInterruption.row` reflects `{status: 'COMMITTING', decision: 'COMMIT'}` and `secondRecovery.resumed` reflects `0` (as status-only discovery skips already-settled `COMMITTED` rows). Executed via `tools/light.sh`: **1/1 pass**.
2. **Quest seal, receipt generation, and landing guard verification** [VERIFIED]:
   - Sealed `solve/quests/coordinator-row-propagation-stop/quest.json` at `fab0dce8ab93aa94a8743d3d96840c2f13532d89`.
   - Generated `solve/quests/coordinator-row-propagation-stop/evidence/receipt.json` via `lab/lever1/scripts/generate-receipt.mjs` (`status: "pass"`, 14/14 receipts passing, covering all 13 `requiredReceipts` plus `tx1-restart-milestone-local-replica-discovery`).
   - Recorded seal (`metric=7 target=0`), package assignment (`24` changed paths + generated outputs), owner-approved R09 supersessions decision finding, attempt entry, and content-bound approving verification (`verifier: "subagent:5cc8c189-865e-4bb2-809a-12f95431cff4"`, `candidateDigest: "35ffdf95683bcee253ae243618eb2b8313c024c25e5652a22c56d6294cd9c1f4"`) in `solve/quests/coordinator-row-propagation-stop/log.ndjson`.
   - `node scripts/solve.js probe --id coordinator-row-propagation-stop` reports `metric 0 target 0 done=true measuring=true (measured); seal-time metric 7; delta -7; attempts 1`, and all Solver landing guards (`questProblems`, `packageScopeProblems`, `coupledPairProblems`, `proofInputProblems`, `verificationProblems`, `canonicalImportGraphProblem`) evaluate clean (`[]` / `null`).

---

## 7. Acceptance Delta Verification (`1c8d83e6da74..c9963a986f9c`)

- **Verifier**: `subagent:2ba4dbd1-9db5-49c5-b039-2203964a55f1`
- **Verdict**: **APPROVE**
- **Worktree**: `/mnt/data/peter/projects/.worktrees/perf-lever1-20261128` (verified read-only; no tracked or untracked files modified)
- **Delta audited**: `1c8d83e6da74f084efb5722353ada4224d06f0e6..c9963a986f9ce00c0cef928358ddddda34cbab54` (`6 files changed, 159 insertions(+), 12 deletions(-)`)
- **Candidate digest**: `35ffdf95683bcee253ae243618eb2b8313c024c25e5652a22c56d6294cd9c1f4` (`computeCandidateDigest` verified equal to latest verification entry in `log.ndjson`)

### 7.1 Snapshot & Worktree Equivalence Check [VERIFIED]

- `git -C /mnt/data/peter/projects/.worktrees/perf-lever1-20261128 --no-optional-locks diff c9963a986f9ce00c0cef928358ddddda34cbab54` shows zero differences across all 18 tracked modified files.
- Every one of the 9 untracked files (`solve/quests/coordinator-row-propagation-stop/{quest.json,log.ndjson,evidence/receipt.json}`, `src/query/distributed/distributed-transaction-recovery-discovery.js`, `src/query/sql-query-engine-local-replicas.js`, `test/integration/transaction-recovery-local-replica-discovery.integration.test.js`, `test/partition/coordinator-row-cdc-policy.test.js`, `test/query/transaction-recovery-local-replica-discovery.test.js`, `test/test-helpers/coordinator-table-replica-fixture.js`) matches `git rev-parse c9963a986f9ce00c0cef928358ddddda34cbab54:<path>` byte-for-byte via `git hash-object`.

### 7.2 Line-by-Line Audit of Acceptance Delta (`1c8d83e6da74..c9963a986f9c`) [VERIFIED]

1. **TX1 Restart-Milestone Repair (`test/test-helpers/transaction-coordinator-group-fixture.js`, `test/integration/transaction-coordinator-restart.integration.test.js`)** [VERIFIED]:
   - **Producer trace**: During `runCommitProtocol` (`src/query/distributed/distributed-transaction-decision-protocol.js:434-440`), after all participants prepare (`tx.status === 'PREPARED'`), `recordTransactionDecision` (`:279-294`, `src/query/distributed/distributed-transaction-decision.js:146-160`) calls `persistDistributedTransactionDecision` (`src/query/sql-query-engine-transaction-persistence-methods.js:419-458`). That method combines the insert-once decision fields (`decision`, `decision_text`, `decision_digest`) and `status: progressStatus` (`'COMMITTING'` for non-empty `COMMIT`, `'ROLLING_BACK'` for `ROLLBACK`) into one atomic `UPDATE sql_transactions ... WHERE ... AND decision IS NULL` submitted through `gateway.submitMutation`.
   - **Hold semantics**: In `test/test-helpers/transaction-coordinator-group-fixture.js:97-130,179-193`, `createPersistenceHold(predicate)` defines `shouldHoldAfterMutation = (mutation) => predicate !== isDecisionWrite && isDecisionWrite(mutation)`, and `createCoordinatorGateway` wraps `gateway.submitMutation` to invoke `await hold.afterMutation(mutation, mutationOptions)` when `result?.success === true`.
     - When `predicate` is `statusWriteOf(TRANSACTION_STATUS.COMMITTING)` (not `isDecisionWrite`) and the mutation is the atomic decision write (`isDecisionWrite(mutation) === true`), `beforeMutation` skips holding, allowing `executeMutation(db, mutation)` (`test/test-helpers/transaction-persistence-gateway.js:119`) to persist `{decision: 'COMMIT', decision_text, decision_digest, status: 'COMMITTING'}` into SQLite (`ctx.store`). Immediately after `executeMutation` succeeds and **before** `submitMutation` returns to `persistDistributedTransactionDecision` -> `recordTransactionDecision` -> `runCommitProtocol`, `afterMutation` sets `held = true`, resolves `hold.reached`, and awaits `released` (which never resolves for the interrupted first coordinator).
     - Consequently, the first coordinator is genuinely suspended **after** the atomic `COMMIT` decision + `COMMITTING` status is persisted to SQLite (`atInterruption.row` is `{status: 'COMMITTING', decision: 'COMMIT'}`), and **before** `runCommitProtocol` reaches `driveTransactionDecision` -> `completeCommitDecision` -> `commitParticipant` (verified by `atInterruption.replicas`: all 3 participant replicas hold `state: 'PREPARED'`, `decisionDigest: null`, `rows: []`, `txopOutcomes: 0`).
     - Conversely, when `predicate === isDecisionWrite` (e.g. `TX1 A1` in `test/raft/raft-rs-backend/transaction-leg-a-three-replica.test.js:151`), `shouldHoldAfterMutation` is `false`, so the hold still fires in `beforeMutation` prior to persisting the decision (`decisionRecorded: null`).
   - **Post-settlement idempotence assertion (`secondRecovery.resumed: 0`)**: In `test/integration/transaction-coordinator-restart.integration.test.js:201-203,277`, after the first recovered coordinator (`recoverRows: true`, hosting the local leading replica of `sql_transactions` with 0 cached coordinator rows) discovers the `COMMITTING` row and drives it to `COMMITTED` across all 3 participant replicas after leadership transfer, a second recovered coordinator runs `activateDistributedTransactionRecovery()`. Because status-only local-replica discovery (`OPEN_TRANSACTION_ROWS_SQL` in `src/query/sql-query-engine-transaction-recovery-methods.js:39-43`) queries only non-terminal statuses (`ACTIVE`, `PREPARING`, `PREPARED`, `COMMITTING`, `ROLLING_BACK`, `FAILED`), the settled `COMMITTED` row is skipped at discovery (`secondRecovery.resumed === 0`, `failed === 0`) and replica state is unchanged.
2. **Quest Record, Log, Receipt, and Import-Graph Seal (`solve/quests/coordinator-row-propagation-stop/*`, `test/shards/impact-graph-seal.json`)** [VERIFIED]:
   - `solve/quests/coordinator-row-propagation-stop/quest.json`: valid `solve-quest/2` record sealed at `fab0dce8ab93aa94a8743d3d96840c2f13532d89`, declaring `doneWhen.probe: "test-receipt"` with all 13 `requiredReceipts` and recording the 2026-11-28 owner-approved R09 supersessions in constraint `supersessions-recorded`.
   - `solve/quests/coordinator-row-propagation-stop/log.ndjson`: 6 valid append-only entries (seal decision with `metric: 7, target: 0`, untyped package assignment finding covering all 24 changed paths + generated outputs, owner-approved R09 supersessions decision finding, attempt entry at `fab0dce8ab93aa94a8743d3d96840c2f13532d89` with `pathCount: 24`, and content-bound approving verification with `candidateDigest: "35ffdf95683bcee253ae243618eb2b8313c024c25e5652a22c56d6294cd9c1f4"`).
   - `solve/quests/coordinator-row-propagation-stop/evidence/receipt.json`: valid `test-receipt/1` with `status: "pass"`, `testFileDigests` matching the live SHA-256 digests of all 4 witness files (`dbbe80c4...`, `9ea58946...`, `625fadea...`, `fd5301b9...`), and 14 passing receipts (`passed: true`) covering all 13 `requiredReceipts` plus `tx1-restart-milestone-local-replica-discovery`.
   - `test/shards/impact-graph-seal.json`: updated digests (`sourceDigest: cc494257...`, `producerInputDigest: 595402de...`, `snapshotDigest: d4fcd82b...`) reflecting the fixture and test edits.
   - Solver landing guard evaluation: `questProblems: []`, `packageScopeProblems: []`, `coupledPairProblems: []`, `proofInputProblems: []`, `verificationProblems: []`.

### 7.3 Independent Execution Evidence (`tools/light.sh`) [VERIFIED]

1. `tools/light.sh node --test test/integration/transaction-coordinator-restart.integration.test.js test/integration/transaction-recovery-local-replica-discovery.integration.test.js`:
   - **PASS** (`5/5` tests pass, `0` fail, `4561 ms`: `TX1 restart milestone`, `RW1/RF`, `G1`, `RW3`, `RW2`).
2. `tools/light.sh node scripts/solve.js probe --id coordinator-row-propagation-stop`:
   - **PASS** (`quest coordinator-row-propagation-stop: open | probe: metric 0 target 0 done=true measuring=true (measured) | seal-time metric 7; delta -7; attempts 1`).
3. `tools/light.sh npx eslint test/test-helpers/transaction-coordinator-group-fixture.js test/integration/transaction-coordinator-restart.integration.test.js`:
   - **PASS** (`0` errors, `0` warnings).


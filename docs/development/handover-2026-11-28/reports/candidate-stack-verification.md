# Independent Verification Report: Composed Benchmark Control & Candidate Stack (`2026-11-28`)

**VERDICT: APPROVE**

## 1. Branch & Worktree Identity

| Branch | Worktree | HEAD Commit | Parent Commit | Worktree Status |
| --- | --- | --- | --- | --- |
| `bench/control-20261128` | `/mnt/data/peter/projects/.worktrees/bench-control-20261128` | `53c81321910aa69230f4de377776673dc63dd8e1` | `c684622380553ba06f9bc2cc181bb45a141862bb` (`fixes/main-green-20261128`) | Clean (`git status --short` empty) |
| `bench/candidate-20261128` | `/mnt/data/peter/projects/.worktrees/bench-candidate-20261128` | `db97b959625df8b03a46db975556486a4a56f266` | `53c81321910aa69230f4de377776673dc63dd8e1` (`bench/control-20261128`) | Clean (`git status --short` empty) |

- `/mnt/data/peter/projects/lagrange` was not touched during verification.

---

## 2. Control Branch (`bench/control-20261128`, `53c81321910aa69230f4de377776673dc63dd8e1`) Audit

1. **Ancestry**: `53c81321910aa69230f4de377776673dc63dd8e1^` is `c684622380553ba06f9bc2cc181bb45a141862bb` (`fixes/main-green-20261128`).
2. **T-B Stage 4 composition (`24605ac5e9c8c3b684fafdc4f34723948bd98761`)**:
   - Comparing `ab347e9625a64ed24b7700b8f958bd54d8e3db06..24605ac5e9c8c3b684fafdc4f34723948bd98761` against `c684622380553ba06f9bc2cc181bb45a141862bb..53c81321910aa69230f4de377776673dc63dd8e1`: both touch the exact same 50 files.
   - All 44 product, test, documentation, and quest files are hunk-identical to `24605ac5e9c8c3b684fafdc4f34723948bd98761` (with `src/query/query-executor-partition-delivery.js` cleanly adapted to the 2-line complexity-ratchet helper extraction from `3d52269c8` in `fixes/main-green-20261128`, wrapping `return settle(returnReadAttemptsSpent())` and `return settle(buildFailureResult(error.message, error))`), and the 5 generated shard/debt files (`test/shards/*`, `solve/changes/global-owner-debt-inventory/inventory.json`) are refreshed for the `c68462238` base.
3. **Executed proof on `bench/control-20261128`**:
   - `node scripts/checks/transaction-path-telemetry-export-guard.js --metric` → `0`
   - `node --test test/diagnostics/transaction-telemetry-export.test.js test/bootstrap/transaction-telemetry-production-defaults.test.js` → `15/15 pass, 0 fail`

---

## 3. Integrated Candidate Branch (`bench/candidate-20261128`, `db97b959625df8b03a46db975556486a4a56f266`) Audit

1. **Ancestry**: `db97b959625df8b03a46db975556486a4a56f266^` is `53c81321910aa69230f4de377776673dc63dd8e1` (`bench/control-20261128`).
2. **Completeness of 3-change integration (`53c813219..db97b9596`, 79 files changed)**:
   - Every file changed by T-D (`8eed35a5d58988be88db0706e8bd4ebe01d93a20`), Lever 1 (`c9963a986f9ce00c0cef928358ddddda34cbab54`), and PO-2 (`1cfda4b3dab2a01edb89b21a068cc554819ec6c9`) relative to their pre-stack telemetry base (`fab0dce8ab93aa94a8743d3d96840c2f13532d89`) is present in `53c813219..db97b9596` (78 union files + regenerated `src/query/INDEX.md` = 79 files; 0 missing files).
   - **T-B Stage 4 preservation**: Zero files under `src/diagnostics/`, `src/admin/`, `src/bootstrap/`, `test/diagnostics/`, or `scripts/checks/transaction-path-telemetry-export-guard.js` were weakened or altered from `bench/control-20261128`. Verified intact:
     - `TRANSACTION_METADATA_PURPOSE_HANDOFF.NO_PURPOSE_HANDED` in `src/diagnostics/transaction-telemetry-collection.js:177` and `src/query/distributed/distributed-transaction-telemetry.js:65,143,158,399`, plus `noteTransactionRestored(tx)` at `src/query/distributed/distributed-transaction-telemetry.js:299-306` and `src/query/distributed/distributed-transaction-recovery.js:732`.
     - Whole-answer 8 MiB bound (`TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES = 8 * 1024 * 1024`) in `src/diagnostics/transaction-telemetry-collection.js:40` and `src/admin/admin-transaction-telemetry-answer.js`.
     - 256-byte UTF-8 identifier truncation (`TELEMETRY_IDENTIFIER_MAX_BYTES = 256`) in `src/diagnostics/telemetry-histogram.js:26` and `completedIdentityOf` in `src/query/distributed/distributed-transaction-telemetry.js:615-628`.
   - **Seam reconciliations across T-D + Lever 1 + PO-2 + T-B Stage 4**:
     - `src/query/distributed/distributed-transaction-recovery.js`: combines Lever 1's `discoverRecoveryObligations()` / `restoreDiscoveredRows()` local-replica discovery with PO-2's live-owner sweep rollback-only path (`if (!tx.decision && tx.status !== TRANSACTION_STATUS.COMMITTING)`) and T-B Stage 4's `noteTransactionRestored(tx)`.
     - `test/bootstrap/transaction-telemetry-production-baseline.js`: pinned to `baseCommit: '53c81321910aa69230f4de377776673dc63dd8e1'` with the integrated mutation sequences (no `ACTIVE` or `PREPARED` `sql_transaction_participants` rows) and `RECOVERED_COMMIT` scenario.
     - `test/integration/transaction-coordinator-restart.integration.test.js`: combines Lever 1's local-replica discovery with PO-2's `row: {status: 'COMMITTING', decision: 'COMMIT'}`, `retained: 0` (`noParticipantRowBeforeSettlement: true`), and `secondRecovery: {resumed: 0, failed: 0}`, with `solve/quests/coordinator-row-propagation-stop/evidence/receipt.json` digest updated to `e9198a15a6974e2eb7f377124a54776a12d1cd13ea1671077c65448d8f966780`.
     - `test/query/transaction-participant-set-authority.test.js`, `test/query/transaction-coordinator-participant-protocol.test.js`, `test/query/transaction-progress-write-witness-support.js`, and `test/query/transaction-redundant-progress-writes.test.js`: combine `hostedCoordinatorReplicasOf([coordinatorReplicaOf(..., {leads: true})])` from Lever 1 with T-D/PO-2's participant-row removal assertions.

---

## 4. Executed Verification Checks on `bench/candidate-20261128`

All commands were executed in `/mnt/data/peter/projects/.worktrees/bench-candidate-20261128` via `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/tools/light.sh`:

| Command | Output / Metric | Result |
| --- | --- | --- |
| `node scripts/checks/transaction-path-telemetry-export-guard.js --metric` | `0` | **PASS** |
| `node scripts/checks/transaction-redundant-progress-writes-guard.js --metric` | `0` | **PASS** |
| `node scripts/solve.js probe --id coordinator-row-propagation-stop` | `probe: metric 0 target 0 done=true measuring=true (measured)` | **PASS** |
| `node scripts/checks/scenario-a-measured-latency-and-efficiency-guard.js` | `met new-order-sequential-rounds 13 14`<br>`met payment-sequential-rounds 12 13`<br>`met proposals-per-transaction {"newOrder":26,"payment":22} {"newOrder":31,"payment":26}` | **PASS** |
| `node --test test/partition/coordinator-row-cdc-policy.test.js test/query/transaction-recovery-local-replica-discovery.test.js test/query/transaction-decision-carries-prepare-evidence.test.js test/query/transaction-told-not-committed-recovery.test.js test/diagnostics/transaction-telemetry-export.test.js test/bootstrap/transaction-telemetry-production-defaults.test.js` | `tests 43, pass 43, fail 0` (`10697.28 ms`) | **PASS** |

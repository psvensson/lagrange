# Lagrange Evidence Snapshot — 2026-12-09 (`506583a3d` & `91cb0dbf5`)

Preserved raw logs and execution receipts:

1. **Wired 3-Machine Physical Lab Gate (`506583a3db75b4379b34de12d4d6e553244a09cd`)**
   - Path: `lab/crossover-b0-044-506583a3d-wired/lagrange/summary.json`
   - Result: **PASS** (2/2 oracle-verified Scenario B trials, 48/48 committed, 0 unresolved, 0 ambiguous, 0 transport failures).
   - Cold formation: **157.2 s** (vs 167.7 s on `c8f690f24`).
   - Trial 1 (`w4@5x16`): **4.639/s**, p50 **330 ms**, p99 **550 ms** (vs 1,183 ms on `c8f690f24`, 2.15x lower).
   - Trial 2 (`w4@10x32`): **8.291/s**, p50 **376 ms**, p99 **719 ms** (vs 1,272 ms on `c8f690f24`, 1.77x lower).

2. **7-Node 1 GiB GCP Scenario B Campaign (`506583a3db75b4379b34de12d4d6e553244a09cd`, `VM_HOST_MODE=prepared`)**
   - Path: `gcp/crossover-7node-506583a3d-20261209/` (all 7 full untruncated node logs, ~99 MB, `vm-{1..7}-status.txt`, `client-vm8`, `spend/ledger.json`).
   - Status: Stopped on operator instruction during `r001` partition layout settling; 0 instances/disks/firewall rules remain (`cleanupVerified: true`).
   - Morning W1-W4 regressions: **0** (`0` `lifecycle_row_absent`, `0` `lifecycle_authority_unavailable`, `0` `evicted`, `0` `response_binding_mismatch`, `0` `Response queue exceeded`, `0` WASM traps).
   - Cold formation: **~316-322 s** (vs 385.5 s on `c8f690f24`); worst EL gap dropped from **122.3 s** -> **4.9 s**.
   - Root causes identified from these logs (Tracks S1-S4 in progress):
     - `13:36:09Z` `replica_operations-p1` 4 MiB response frame cliff (`~367-462` rows serialized to `4.22-5.14 MiB` due to `partition_transition_metadata` in `bootstrapTableMetadata` + per-step `compactEligibilitySnapshot` + zero pruning + unpaginated `SELECT *` + 9x retries on `ROUTER_HANDLER_FAILED`).
     - P0 cross-partition split workflow hijacking (`assertSplitTransitionAdmissionClear` / `resolvePersistedSplitPlan` / `resolveWorkflowId` missing `sourcePartitionId === partitionId`).
     - P0 `b1-primary-v3` dimension-table threshold calibration (`dbstat('main',1) = 708,608 B < 806,597 B` threshold for `targetPartitions = 2`).
     - P1 sealed Raft checkpoint disk leak on replica retirement, 256 MiB snapshot cadence / monotonic `raft-rs-wasm` `externalMb`, and `logs-p1` write starvation of `nodes-p1` leases.

3. **Full Home-Lab `check:release` Execution Report (`91cb0dbf5d0d269d65e0b0afbf801bb43fa870a3`, `T1+T2+T3+C1`)**
   - Path: `check-release-91cb0dbf5/execution-report.json`
   - Result: **3,026 / 3,027** test files passed on first attempt (0 retries/flakes). Sole failure (`test/control-plane/heartbeat-memory-trend.test.js` AST false-positive on `Set.prototype.delete(TABLES.NODES)` in `storage-capacity-sync-aggregate.js`) fixed in `9a272404f`.

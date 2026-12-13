---
id: scenario-a-sustained-throughput-and-latency
status: open
proof: certification
roadmapRow: null
doneWhen:
  probe: test-receipt
  args:
    file: solve/quests/scenario-a-composed-performance-qualification/evidence/receipt.json
    requiredReceipts:
      - exact-candidate-and-existing-gate-reconciliation
      - physical-three-host-semantic-and-formation-proof
      - paired-low-load-and-concurrency-measurements
      - sustained-capacity-slo-and-outcome-accounting
      - comparator-evidence-and-cost-closure
      - independent-admission-recomputation
quests:
  - scenario-a-transaction-cost-attribution
  - scenario-a-observational-bookkeeping-detachment
  - scenario-a-read-only-obligation-lifecycle
  - scenario-a-statement-rpc-and-locking-read-efficiency
  - scenario-a-coordinator-locality-and-metadata-load
  - scenario-a-conflict-footprint-and-retry-cost
  - scenario-a-incremental-staging-validation
  - scenario-a-raft-durability-and-scheduling-efficiency
  - scenario-a-composed-performance-qualification
authorizes:
  - architecture
  - src/query
  - src/index-management
  - src/partition
  - src/raft
  - src/workflow
  - src/control-plane
  - src/bootstrap
  - src/node
  - src/runtime
  - src/rebalancer
  - src/diagnostics
  - src/admin
  - src/cache
  - src/cdc
  - src/logging
  - test
  - docs/benchmarks
  - docs/development
  - data/tidb-comparison
  - scripts/checks
  - scripts/quest-evidence
  - solve/quests
  - solve/specs
  - solve/epics
  - solve/changes/global-owner-debt-inventory
  - solve/changes/priority-recovery-owner-inventory
  - package.json
---

# Scenario A — sustained throughput and transaction latency

## Decision and boundary

Improve conventional OLTP (`tidb-oltp-baseline`) on the existing three-node
RF=3 baseline by measuring and eliminating unnecessary work, then prove the
composed performance through the actual public path. Preserve correctness,
durability, recovery, bounded resource ownership and equivalent benchmark
semantics. No new Scenario B work, new transaction engine, alternative
authority or speculative large rewrite.

This is a **complementary successor research package** to
[scenario-a-measured-latency-and-efficiency](scenario-a-measured-latency-and-efficiency.md).
That open epic and its sealed `transaction-redundant-progress-writes` Quest
retain their original structural proof, acceptance and responsibility.
Do not reopen the completed fast-path/deep-stack epics or change the old guard
or thresholds to obtain a green state. The earlier guard prose and actual
target constants differ; reconcile at that owner, do not assume prose is
the current executable predicate. Consume the existing
[developer-journey-and-measured-comparisons](developer-journey-and-measured-comparisons.md)
comparison/admission owner and its RM-0.4-scenario-a-comparison obligations,
the active operation-integrity/formation owner and TX1 recovery owners.
This package makes no change to release/roadmap scope or official claims.

The sole detailed plan, evidence boundaries, owner crosswalk and local
startup instructions are in [requirements](../specs/scenario-a-sustained-throughput-and-latency/requirements.md).

## Current work

**Research continuation (12 December 2026; planning only):** Reuse the existing Raft durability and scheduling and transaction-cost/locality work for the [Multi-Raft economics](../specs/consensus-and-execution-economics/multi-raft-economics.md) and [key-addressed transaction custody](../specs/consensus-and-execution-economics/transaction-custody.md) studies. Separate latency, per-transaction work, throughput and quiet/active group costs. These proposals do not change existing Quest assignments or acceptance.

Integrated on branch `work/scenario-a-sustained-throughput-20261201` (base `origin/main` `8ff84869e` + planning `0e5acd94e` + checkpoint `20fed81c8`, merged at `518b5912c`; Programme A `72a6c52b7` already patch-equivalent in `main`). Owner-quest reconciliation (`transaction-path-telemetry-export`, `transaction-redundant-progress-writes`, `physical-scenario-a-review-repair`) and read-only causal investigations (A1–A6) recorded at `30842fd82`.

**Wave 1 + Wave 2 Publication Milestone (ready to publish to `main` from `03ebe3102` + reconciliation note; 6 Quests closed via canonical `solve.js land`, epic and unfinished Quests kept open for Wave 3):**
- **Closed via canonical `solve.js land` (6 Quests):**
  1. `transaction-path-telemetry-export` (`7ffe4a1be`, standing REJECT resolved with B1 dual witness + end-to-end recovery `withoutSample` witness, guard `unmet: 0`, `91/91` tests PASS)
  2. `transaction-redundant-progress-writes` (`e6787c54f`, sequenced strictly after telemetry-export; Gap A locking-read/GSI + Gap B real-participant PO-1 pre-freeze crash witnesses, prose reconciled while preserving strict `TARGET 7/7/16/14`, both guards `metric: 0`, `46/46` + TX1 L1 `6/6` PASS)
  3. **A2** `scenario-a-observational-bookkeeping-detachment` (`1bcc4277c`, `6/6` receipts PASS, `metric=0`)
  4. **A2R** `scenario-a-read-only-obligation-lifecycle` (`fb20e1b90`, `6/6` receipts PASS, `metric=0`)
  5. **A5S** `scenario-a-incremental-staging-validation` (`a607a4fcc`, `6/6` receipts PASS, `metric=0`)
  6. **A5C** `scenario-a-conflict-footprint-and-retry-cost` (`03ebe3102`, `6/6` receipts PASS, `metric=0`)
- **Inherited checkpoint `20fed81c8` remediated (`79a783453`, merged `d29e360e9`, verified `dad77243`):** fail-closed Scenario B HTTP adapter & admission (zero `?? 3` fallback, synthetic outer-window span rejection, enumerable `emulatedProduct` over HTTP, all comparator role engine validators), restored `5913855db` `invokeBatchedShardStage`, removed WASI `requireInputBudget` test sniffer, isolated `src/rebalancer/user-table-leader-placement-cure.js` back to `origin/main`, reconciled stale `sql_write_operations` contract prose, zero `data/tidb-comparison/*` changes.
- **Open Quests remaining after Wave 1+2 publication (Wave 3 next work):**
  - **A1** (`scenario-a-transaction-cost-attribution`, `3/7` + live A6 `raftDurability` handshake `c76636a99`): deferred `benchmark-oltp-attempt-capture.js` shifted-by-1 `transactionId` fix (after Scenario B Q3 settles) + measurement receipts.
  - **A3** (`scenario-a-statement-rpc-and-locking-read-efficiency`, `4/6` Step 1 landed): Wave 3 D2 piggybacked participant `BEGIN` + Step 2 `Q2-A` stagedRowImage (`R2`) + physical-lab `R5`.
  - **A4** (`scenario-a-coordinator-locality-and-metadata-load`, unsealed): multi-district capacity sweep (`districts >= workers`) & distributed ingress option.
  - **A6** (`scenario-a-raft-durability-and-scheduling-efficiency`, `5/6` census live): Wave 3 idle 59-group Raft heartbeat/empty-Ready churn reduction (`96.2%` empty Readies / 511k envelopes burning `~59%` cluster ELU at `0.63 tx/s`).
  - **A7** (`scenario-a-composed-performance-qualification`, unsealed): full scenario qualification + separately approved GCP campaign (no GCP provisioning authorized).
  - **`physical-scenario-a-review-repair`** (`class: fix`, open): all 9/9 witness files passed (`839/839` assertions) on `03ebe3102`; strict-240s 3-host run `bench-20261201-scenario-a-pub-240s` hit `readiness_exhausted` under `20%` `adams-gamla` Wi-Fi packet loss, and earlier `272.5s` research run (`p1-wave2-t2`) does NOT satisfy the 240s formation gate. Kept open without weakening 240s until an exact-candidate strict-240s pass is obtained.

**Wave 1 + Wave 2 Technical Summary (all independently design-reviewed and candidate-verified; complexity baseline tightened `1580 -> 1578`, navigability tightened `1609 -> 1607` / `351 -> 350`, all 4 untouched guards = 0):**
- **A1** (`623c6ead5` + `c76636a99`): exact-only join (`JOIN_STATE`), typed unavailable telemetry, live `components.raftDurability` pre/post window diffing via `diffRaftDurabilityCensusSnapshots`, retired `'statementOutcome'`. Control image built from `623c6ead5` (`src/` identical to `518b5912c`).
- **A2** (`0ff056532`, landed `1bcc4277c`): deleted transactional `sql_write_operations` persistence, buffering, backpressure and 9 COMMIT/ROLLBACK awaits; bounded `tx.writeOperations` to 64.
- **A2R** (`fbca41842`, landed `fb20e1b90`): deferred `sql_transactions` registration via synchronous `registerDeferredWorkflow` to first `AUTHORITATIVE` enlistment with single-flight guard and non-poisoning `advancedTransactionRow` handoff; pure read-only `order_status`/`stock_level` execute with `coordinatorTableProposals === 0`, `rounds === 0`.
- **A3 Step 1** (`ea62365fa`): fixed `IndexService.persistIndexMetadata` (`is_global: 0` for local `CREATE INDEX`), added O(1) `expectedActiveGlobalIndexSignature` fence (`STALE_INDEX_CATALOG`), added `isDisjointNonIndexedUpdate`. Locking-read fusion ruled out for measured Scenario A.
- **A5S** (`c8fae8476`, landed `a607a4fcc`): added `canAdvanceSessionValidation`, cut N=10 interleaved SQLite UPDATEs `55->10` / `100->10`, fixed `fastReplayedOperations` inflation.
- **A5C** (`b2e293d6f`, landed `03ebe3102`): canonical PK-prefix span footprints (`partition-footprint-span.js`, `partition-write-footprint-where.js`, `partition-participant-read-accumulator.js`), single-cutover `'spans'` `validationText` and v2 `_partition_write_generation_history` codec (zero legacy fallback), eliminating false partition-wide conflicts on `DELIVERY_MARK_LINES`, `DELIVERY_OLDEST_NEW_ORDER`, and `DELIVERY_LINES` (`disjointFalseConflicts 8 -> 0`, `retryElapsedMs 70.1 -> 0.0 ms`).
- **A6** (`e1c2bfcf0`): R13-bounded `raft-durability-census.js` + `raft_ready_persist` watchdog section, wired live into A1 telemetry.

**Live Lab Qualification Evidence (retained under `test-output/research-sessions/`):**
- **Paired P0 `lab-single-host` on `tv-dator`** (first-look causal only, not multi-host speed evidence; strict 240 s formation gate, 33/33 semantic gate PASS on all three; `100 ops @ 5/s, workers=2`):
  - Control (`623c6ead5`) → Wave 1 (`8ab932ec2`) → Wave 1+2 (`2865b278e`): committed `97 -> 98 -> 99/100`, conflict-exhausted `3 -> 2 -> 1`, discarded retry work `13,125 -> 10,306 -> 7,966 ms` (`-39.3%`), queue-inclusive e2e p50 `3,426 -> 1,278 -> 1,151 ms` (`-66.4%`), `BEGIN` mean `24.4 -> 26.2 -> 5.2 ms` (`-78.8%`), `order_status` p50 `54.6 -> 66.7 -> 8.0 ms` (`-85.3%`), `stock_level` p50 `98.4 -> 79.9 -> 35.1 ms` (`-64.3%`), `UPDATE order_line` mean `90.2 -> 72.5 -> 3.7 ms` (`-95.9%`), `INSERT orders` mean `20.1 -> 6.5 -> 6.1 ms` (`-69.6%`), `delivery` p95 `1,551 -> 334 -> 223 ms` (`-85.6%`), `COMMIT` mean `146.6 -> 134.5 -> 132.5 ms` (`-9.6%`), 3-node disk writes `427.2 -> 334.9 -> 331.7 MB` (`-22.4%`).
- **3-Physical-Host P1 `lab-multi-host`** (`adam-laptop`, `adams-gamla`, `tv-dator`, load generator `controller`):
  - Wave 1 (`bench-20261201-scenario-a-p1-wave1`, `8ab932ec2`, strict 240 s gate): **PASSED** (`227.5 s` formation, 33/33 semantic gate in `500.5 s`, `97/100` committed, `0` product errors).
  - Wave 1+2 (`bench-20261201-scenario-a-p1-wave2-t2`, `2865b278e`, 400 s research allowance, observed formation `272.5 s`): **PASSED** (33/33 semantic gate in `392.8 s` `-21.5%`, `96/100` committed, `0` product errors, `completeCluster: true` live A6 census). Wave 1 → Wave 1+2 on 3 physical hosts: `BEGIN` mean `126.8 -> 42.0 ms` (`-66.9%`), `order_status` p50 `691.9 -> 230.6 ms` (`-66.7%`), `stock_level` p50 `471.2 -> 234.3 ms` (`-50.3%`), `delivery` p50/p95 `1,528/3,014 -> 881/1,064 ms` (`-42.3%/-64.7%`), `UPDATE order_line` mean `624.0 -> 34.0 ms` (`-94.5%`), exec p50/p95 `2,377/8,219 -> 2,239/6,962 ms` (`-5.8%/-15.3%`).
  - Live 3-host A6 `raftDurability` census (`152.3 s` window, 177 replicas / 59 groups per node): `385,364` Ready drains (`370,531` = **96.2% empty**), `511,181` envelopes stepped, `7,412` synced `commitDurably` calls (`13.70 s`, `1.848 ms`/sync, `meanEntriesPerSyncedReady = 1.001`), `0` WAL checkpoints, `58.7%` cluster ELU at `0.63 tx/s`.
- **A4 Concurrency Sweep Probe** (`bench-20261201-scenario-a-p0-wave2-w4`, `workers=4 @ 10/s`, `tv-dator`): 195.1 s formation, 33/33 semantic gate PASS, 0 product errors; warmup hit 2/20 conflict-exhausted (`11` true `40001` conflicts on `UPDATE district SET next_order_id`) due to pigeonhole contention on the 1-warehouse × 2-district smoke dataset.

**Next measurable steps (Wave 3 & A7 GCP gate):**
1. **A6 Idle Raft Heartbeat / Empty-Ready Churn Reduction** (96.2% empty Ready drains / 511k envelopes across 59 groups/node burning ~59% cluster ELU at `0.63 tx/s`).
2. **A3 D2 Piggybacked Participant `BEGIN`** (eliminates 6–7 serial cross-host hops per `new_order`, 4 per `payment`/`delivery`, 2 per `order_status`/`stock_level`) + **A3 Step 2 (`Q2-A` stagedRowImage)** (`R2`).
3. **A1 Shifted-by-1 `transactionId` Fix** in `benchmark-oltp-attempt-capture.js` (after Scenario B Q3 merges).
4. **A4 Multi-District Capacity Sweep & Distributed Ingress Option** (once Scenario B Q3 settles).
5. **A7 GCP Cloud Campaign** remains strictly blocked on explicit operator approval of an exact cost-bounded manifest.

## Decision log

- 2026-11-30: Operator requested preservation of the reviewed Scenario A
  optimization plan in epic/Quest form, ready for the local agent. Registered
  nine unsealed bounded proposals and the handoff; retained the existing
  measured-latency epic and all sealed obligations. The proposed numerical
  milestones are research priorities, not performance or release acceptance.
- 2026-12-01: Composed Wave 1 (`8ab932ec2`: A1+A2+A3s1+A5S+A6) and Wave 2
  (`2865b278e`: +A2R+A5C+A1/A6 telemetry handshake) after independent design
  and candidate reviews (`6/6` receipts green on A2, A2R, A5S, A5C); verified
  on paired P0 (`tv-dator`) and 3 physical lab hosts (`adam-laptop`,
  `adams-gamla`, `tv-dator`, load generator `controller`) with live 3-node A6
  `raftDurability` census pinpointing idle Raft heartbeat churn and serial
  participant `BEGIN` hops as the next highest-leverage Wave 3 targets.

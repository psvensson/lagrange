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

Integrated on branch `work/scenario-a-sustained-throughput-20261201` (base `origin/main` `8ff84869e` + planning `0e5acd94e` + checkpoint `20fed81c8`, merged at `518b5912c`; Programme A `72a6c52b7` already patch-equivalent in `main`). Owner-quest reconciliation (`transaction-path-telemetry-export`, `transaction-redundant-progress-writes`, `physical-scenario-a-review-repair`) and read-only causal investigations (A1–A6) recorded at `30842fd82`.

**Wave 1 composed (`8ab932ec2`, 304/304 focused tests + all static/ratchet/guard gates green):**
- A1 (`623c6ead5`): exact-only join (`JOIN_STATE`), typed unavailable telemetry, no silent coordinator substitution. Control image built from `623c6ead5` (`src/` identical to `518b5912c`).
- A2 (`0ff056532`, 6/6 receipts PASS): deleted transactional `sql_write_operations` persistence, buffering, backpressure and 9 COMMIT/ROLLBACK awaits; bounded `tx.writeOperations` to 64.
- A3 Step 1 (`ea62365fa`, 4/6 receipts PASS): fixed `IndexService.persistIndexMetadata` (`is_global: 0` for local `CREATE INDEX`), added O(1) `expectedActiveGlobalIndexSignature` fence (`STALE_INDEX_CATALOG`), added `isDisjointNonIndexedUpdate`. Locking-read fusion ruled out for measured Scenario A.
- A5S (`c8fae8476`, 6/6 receipts PASS): added `canAdvanceSessionValidation`, cut N=10 interleaved SQLite UPDATEs `55->10` / `100->10`, fixed `fastReplayedOperations` inflation.
- A6 (`e1c2bfcf0`, 5/6 receipts PASS): added R13-bounded `raft-durability-census.js` and `raft_ready_persist` watchdog section.

**Wave 1 live lab evidence (first-look P0 + P1 multi-host):**
- P0 `lab-single-host` (`bench-20261201-scenario-a-p0-wave1`, `8ab932ec2`, first-look only): 198.1 s formation, 33/33 semantic gate PASS, 98/100 committed, 0 product errors, 34 conflicts (2 conflict-exhausted), `4.41 tx/s`. Confirmed: (a) A2R (`read_only` spends 50.9/63.4 ms = 80% on BEGIN+COMMIT), (b) A5C (34 conflicts inflating `new_order` client p50 `521 ms` vs `290 ms` server), (c) A6 (`raft_ready_persist` 3,900 calls / 4,017 ms = 20.1% coordinator busy ELU + follower apply 7.9%), (d) A1 exact-only join caught shifted-by-1 `transactionId` bug in `benchmark-oltp-attempt-capture.js` (104/132 shifted pairs refused misattribution).
- P1 `lab-multi-host` (`adam-laptop`/`adams-gamla`/`tv-dator`): 218.1 s and 224.0 s formation (<240 s) and 30/33 semantic assertions PASS with 0 Wave 1 errors before transient `adam-laptop` Wi-Fi loss (`ROUTER_MESSAGE_TIMEOUT`). Paired Control (`623c6ead5`) vs Wave 1 (`8ab932ec2`) P0 and P1 runs queued behind Scenario B Q3 lab lock.

**Wave 2 active (parallel isolated worktrees from `8ab932ec2`, disjoint from Scenario B Q3):**
- A2R (`scenario-a-read-only-obligation-lifecycle`): defer `sql_transactions` registration to first `AUTHORITATIVE` enlistment.
- A5C (`scenario-a-conflict-footprint-and-retry-cost`): canonical PK-prefix span footprints in `src/partition/` for `DELIVERY_*` partial-PK predicates.
- Queued after A5C / Scenario B Q3 settlement: A3 Step 2 (`Q2-A` stagedRowImage), A1/A6 harness handshake (`benchmark-oltp-attempt-capture.js` shifted ID fix + `components.raftDurability` ingestion + `'statementOutcome'` removal), and A4 worker/ingress sweep.
- A7 cloud tranche remains strictly blocked on explicit operator spending approval.

## Decision log

- 2026-11-30: Operator requested preservation of the reviewed Scenario A
  optimization plan in epic/Quest form, ready for the local agent. Registered
  nine unsealed bounded proposals and the handoff; retained the existing
  measured-latency epic and all sealed obligations. The proposed numerical
  milestones are research priorities, not performance or release acceptance.
- 2026-12-01: Composed Wave 1 (`8ab932ec2`: A1+A2+A3s1+A5S+A6) after independent
  design and candidate reviews; launched Wave 2 (A2R + A5C) in parallel isolated
  worktrees based on live P0 `8ab932ec2` causal attribution while queuing paired
  Control vs Wave 1 lab runs behind Scenario B Q3's lab lock.

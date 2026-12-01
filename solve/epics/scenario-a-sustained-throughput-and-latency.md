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

Planning registered 2026-11-30 against main `8ff84869eb400adee9b4cfe412333b767f150579`. Source review
checkpoint `20fed81c84cc56a419c4d6864a09250b9895212b`; inspected remote
integration head `8faf139aacaa1d082fedfa9a1cd7c89e04f6c777` (three commits
ahead of that main, including planning work). Reconcile actual local
HEAD, current board and preserved Programme A/B changes before assigning
work. No new run or proof is asserted here.

Local integration owner: start A1 and read-only causal investigations
for A2/A3/A4/A5C/A5S/A6 in parallel. Reconcile the existing telemetry
export rejection and existing progress-write Quest before overlapping
implementation. Once A1 identifies causes, choose the smallest measuring
red units and assign one writer per affected interaction; A2R follows
A2 contract handoff; A5S follows the validation contract of A5C.
Compose independently reviewed deltas and qualify on the physical lab.
A7 cloud tranche is blocked on specific operator spending approval.
No nightly GCP, no unapproved retry. Hypotheses already repaired or
disproved are recorded honestly; no fabricated red or forced new feature.

## Decision log

- 2026-11-30: Operator requested preservation of the reviewed Scenario A
  optimization plan in epic/Quest form, ready for the local agent. Registered
  nine unsealed bounded proposals and the handoff; retained the existing
  measured-latency epic and all sealed obligations. The proposed numerical
  milestones are research priorities, not performance or release acceptance.

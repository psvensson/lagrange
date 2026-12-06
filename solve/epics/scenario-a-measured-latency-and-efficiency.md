---
id: scenario-a-measured-latency-and-efficiency
status: open
proof: deterministic
roadmapRow: null
doneWhen:
  probe: script
  args:
    command: node scripts/checks/scenario-a-measured-latency-and-efficiency-guard.js --metric
    target: 0
quests:
  - transaction-redundant-progress-writes
  - recovery-decided-takeover-grace
  - recovery-decided-takeover-deferral
authorizes:
  - src/query/distributed/distributed-transaction-participant-set.js
  - src/query/distributed/distributed-transaction-statement.js
  - src/query/sql-query-engine-transaction-persistence-methods.js
  - src/workflow/durable-workflow-coordinator.js
  - src/partition/managed-workflow-record-coordinator.js
  - src/query/schema-provisioning-job-repository.js
  - src/query/distributed/distributed-transaction-telemetry.js
  - test/query/tx-metadata-pgwire-and-result-representation.test.js
  - test/query/transaction-participant-set-authority.test.js
  - test/query/scenario-a-transaction-coordination-fast-path.test.js
  - test/query/schema-provisioning-job-owner.test.js
  - test/bootstrap/transaction-telemetry-production-defaults.test.js
  - test/query/transaction-progress-write-witness-support.js
  - test/query/transaction-redundant-progress-writes.test.js
  - test/query/transaction-redundant-progress-writes-recovery.test.js
  - test/scripts/transaction-redundant-progress-writes-guard.test.js
  - test/scripts/scenario-a-measured-latency-and-efficiency-guard.test.js
  - scripts/checks/scenario-a-transaction-coordination-fast-path-guard.js
  - scripts/checks/transaction-redundant-progress-writes-guard.js
  - scripts/checks/scenario-a-measured-latency-and-efficiency-guard.js
  - test/shards/primary-classes.json
  - test/shards/resource-classes.json
  - test/shards/subsystem-classes.json
  - test/shards/impact-graph-seal.json
  - solve/changes/global-owner-debt-inventory/inventory.json
  - solve/changes/priority-recovery-owner-inventory/inventory.json
  - src/query/INDEX.md
  - src/query/distributed/distributed-transaction-coordinator-constants.js
  - src/query/distributed/distributed-transaction-recovery.js
  - src/query/sql-query-engine-instance-initializer.js
  - src/query/sql-query-engine-transaction-recovery-methods.js
  - test/query/transaction-recovery-decided-takeover-deferral.test.js
  - test/query/transaction-recovery-local-replica-discovery.test.js
  - test/transaction/transaction-support.test.js
  - docs/current-capabilities-and-limitations.md
  - docs/current-capabilities.json
  - solve/quests/recovery-decided-takeover-grace
  - src/query/distributed/INDEX.md
  - src/workflow/INDEX.md
  - src/partition/INDEX.md
---

# Scenario A: measured latency and efficiency of the transaction path

Successor to the two closed, deterministically proven Scenario A epics
(`scenario-a-transaction-coordination-fast-path`,
`scenario-a-deep-stack-throughput-and-latency`), whose gains were never measured
physically. Why now: the commit-path trace (`reports/r1-commit-path.md` in the OLTP
programme's coordination directory, `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/`)
shows that a write transaction waits for `9 + 2P` consensus rounds in sequence and
issues `6 + 6P` Raft proposals (P = tables written, one partition each): new_order 19
rounds and 36 proposals, payment 17 and 30. On three hosts every round costs a network
round trip to the fastest follower plus two synced SQLite commits in sequence, so the
fixed part of a transaction is dominated by these rounds and not by its statements. The
probe measures the shape of that path deterministically and in process. Through the one
measuring owner its quests share (`measureTransactionShape` in
`test/query/transaction-progress-write-witness-support.js`), it runs a new_order-shaped
and a payment-shaped write transaction through the real `SQLQueryEngine` and transaction
coordinator over the coordinator-table gateway double, with every consensus round taking
one tick of a virtual round clock. It prints the number of unmet rows of a budget that has been monotonically tightened
from its original seal budget of `14/13/31/26` (T-D ACTIVE-row removal + PO-2
evidence-in-decision, `db97b9596`, down from baseline `19/17/36/30`) -> `9/9/22/19`
(PO-1 deferred participant-set persistence, `8ab28309d`) -> the strict executable
`TARGET` of `7/7/16/14` (Stage 2b `PREPARED` status removal + settlement batching,
`e10914d15`), currently measuring `7/7/15/13` after Wave 1 A2 (`0ff056532`) and
preserved by Wave 2 A2R (`f4058b0a6`):
row 1, new_order sequential rounds at most 7 (original seal 14; PO-1 9; baseline 19);
row 2, payment sequential rounds at most 7 (original seal 13; PO-1 9; baseline 17);
row 3, proposals per transaction at most 16 for new_order and 14 for payment
(original seal 31 and 26; PO-1 22 and 19; baseline 36 and 30; currently 15 and 13). Zero means the commit path does at most this much
sequential and total consensus work, which is the structure the epic set out to reduce.
It reads the tree only, starts nothing, and fails closed (no number, exit 2) when it
cannot measure. It measures no time: latency claims of this epic are made only from
measured runs on the substrate ladder (first look, three lab hosts, then GCP), recorded
with their round-trip measurements, never from this probe.

## Follow-up research coordination (2026-11-30)

The operator-approved planning direction for remaining performance work is
recorded in [Scenario A sustained throughput and latency](scenario-a-sustained-throughput-and-latency.md).
It consumes this epic's existing structural proof and open Quest; it does not
alter this epic's doneWhen, thresholds, sealed record or existing assignment.
Reconcile the current executable guard and original evidence before adoption.
The follow-up owns only new measured residual gaps, local/composed qualification
and a separately authorized cloud tranche; no new run is asserted.

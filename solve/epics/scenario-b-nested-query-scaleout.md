---
id: scenario-b-nested-query-scaleout
status: open
proof: certification
roadmapRow: RM-2.0-scenario-b-comparison
doneWhen:
  probe: test-receipt
  args:
    file: solve/quests/scenario-b-native-comparative-scaleout-campaign/evidence/receipt.json
    requiredReceipts:
      - frozen-complete-comparator-matrix
      - repeated-seven-node-capacity-and-cost
      - strong-and-weak-scaling-evidence
      - rtt-working-set-and-placement-evidence
      - admitted-only-recomputed-publication
      - independent-full-matrix-review
quests:
  - scenario-b-native-nested-call-custody
  - scenario-b-dynamic-investigation-workload
  - scenario-b-native-public-path-lab-proof
  - scenario-b-budgeted-seven-node-campaign
  - scenario-b-seven-node-paired-research-pilot
  - scenario-b-native-comparative-scaleout-campaign
authorizes:
  - architecture
  - wit
  - src/service
  - src/runtime
  - src/wasm-service
  - src/bootstrap/shared
  - src/node
  - src/authoring
  - src/query
  - examples/scenario-b-risk-decision
  - test
  - docs/benchmarks
  - docs/development
  - docs/native-programming-model.md
  - docs/execution-semantics.md
  - docs/current-capabilities-and-limitations.md
  - data/tidb-comparison
  - scripts/checks
  - scripts/quest-evidence
  - test/shards
  - solve/quests
  - solve/specs
  - solve/epics
  - solve/changes
  - package.json
---

# Scenario B — nested query execution and seven-node scale-out

## Decision and boundary

Scenario A remains the conventional OLTP comparison. Scenario B must demonstrate
bounded programmable computation following the data, including actual executing
partition-level calls discovering and issuing further calls. Seven data nodes,
RF=3, are the primary research baseline; three nodes are a cheap correctness
gate, five optional for diagnosis, fifteen optional after evidence and approval.
Do not promise a win. Use the existing native public execution and comparative
evidence owners. No legacy callback path, fallback, synthetic success, separate
runner, or parallel state store.

This is the focused 2.0 research/comparison work package, consuming
RM-2.0-multi-stage-execution where needed, not a release promotion or claim of
full multi-stage execution. The active comparison owner
[developer-journey-and-measured-comparisons](developer-journey-and-measured-comparisons.md)
retains its measurement/publication authority and 0.5 obligations. The superseded
[multi-system matrix](multi-system-comparative-benchmark-matrix.md),
[scale-out series](distributed-scaleout-and-provenance-benchmark-series.md),
and [workload efficiency epic](comparative-workload-efficiency-evidence.md)
remain historical; consume the graduated workload-efficiency specification and
current canonical chain. Do not reopen their old quests or rewrite sealed records.

The one implementation/acceptance plan and runnable handoff are in
[requirements](../specs/scenario-b-nested-query-scaleout/requirements.md). This epic coordinates
dependencies and current ownership, not a second specification.

## Current work

Planning registered 2026-11-30, source inspection at `8ff84869eb400adee9b4cfe412333b767f150579`.
Reported implementation checkpoint `20fed81c84cc56a419c4d6864a09250b9895212b`
is one commit ahead of that main base and must be reconciled in the local
candidate before work; no test or cloud run is asserted here. No cloud
spending or publication of performance claims is authorized.

Integration owner: local agent. Begin with Q1 contract and production-path census,
Q2 workload/oracle proposal, Q4 offline budget/manifest work in disjoint worktrees;
one writer per interaction. Q3 follows Q1/Q2. Q5 follows Q3/Q4 plus explicit
spending authority. Q6 is staged only after analysis of Q5, with separate
approval for each tranche. Adopt preserved correct candidate work by content.
All six Quest records are unsealed proposals. Establish genuine measuring red
and assign bounded paths under current steering before `start`; no fabricated
receipt, seal, pass or active writer.

## Decision log

- 2026-11-30: Operator selected seven nodes as primary research baseline and
  requested cost-conscious experiments emphasizing queries initiated inside
  executing queries. Registered six bounded proposals and the single handoff.
  Keep all original evidence; separate local repair, lab service proof, pilot,
  capacity and full comparative/release claims. No resources provisioned.

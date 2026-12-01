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
  - scenario-b-native-descendant-parallel-execution
  - scenario-b-primary-profile-realization
  - scenario-b-call-path-cost-attribution
  - scenario-ab-live-campaign-spend-custody
authorizes:
  - architecture
  - wit
  - src/service
  - src/runtime
  - src/wasm-service
  - src/bootstrap/shared
  - src/diagnostics
  - src/raft
  - src/partition
  - src/control-plane/owners
  - src/cdc
  - src/cache
  - src/logging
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

## Current work — 2026-12-01

Q1–Q4 are recorded solved at `30c53f277dfbbcc28417f70c63f2c8af4ffe87c7`; Q3 retains the original
three-physical-host functional proof, not capacity or demonstrated
parallel descendant execution. Main has published Scenario A at
`0c990a4a9ca2b270790e9d478914ff937efaba78`. Reconcile main and B before further work; preserve stricter
admission and previous evidence. The [integrated delivery handoff](../specs/scenario-b-nested-query-scaleout/integrated-measurement-and-release-043.md)
coordinates one local integration root, PR #243 testing economy, B-R1–R4
bounded successor proposals, existing A7/Q5/Q6 GCP work, reader-first
comparison pages and conditional 0.4.3 artifact qualification.
No spend or tag authorization. No changed sealed acceptance. Actual
cloud stages require exact refreshed approval. Do not revive unsupported
historical concurrency or capacity claims.

## Decision log

- 2026-11-30: Operator selected seven nodes as primary research baseline and
  requested cost-conscious experiments emphasizing queries initiated inside
  executing queries. Registered six bounded proposals and the single handoff.
  Keep all original evidence; separate local repair, lab service proof, pilot,
  capacity and full comparative/release claims. No resources provisioned.

- 2026-12-01: Operator requested shared baseline, continued B refinements,
  proper A/B GCP measurements, reader-first generated comparison views and
  conditional 0.4.3 release after genuine installed artifact checks. Added
  bounded successor proposals; Q1–Q4 retained, Q5/Q6 unchanged.

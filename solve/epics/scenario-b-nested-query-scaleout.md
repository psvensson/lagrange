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
  - scenario-b-lagrange-services-invoked-evidence
  - scenario-b-publish-one-retry-owner
  - scenario-b-warm-path-phase-telemetry
  - call-cell-partition-fence-replan
  - cell-slot-pool-overload-admission
  - call-shard-read-view-reader-pool
  - request-cell-ingress-colocation-and-hotpath
  - call-cell-single-shard-ephemeral-reduce-fusion
  - wasi-component-runtime-warm-efficiency
authorizes:
  - architecture
  - wit
  - src/service
  - src/runtime
  - src/wasm-service
  - src/bootstrap/shared
  - src/bootstrap/bootstrap-api.js
  - src/rebalancer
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
  - src/storage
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

### Current work — 2026-12-02

**Research continuation (12 December 2026; planning only):** The [read-authority and follower computation investigation](../specs/consensus-and-execution-economics/read-authority.md) preserves the proposed ReadIndex, read-view and certified-freshness discriminators; [Multi-Raft economics](../specs/consensus-and-execution-economics/multi-raft-economics.md) indexes the related substrate measurements. No follower execution or stronger read guarantee is established, and existing workload and release acceptance remain unchanged.

Wave 1 (1A–1D) and Wave 2 (2A–2D) are integrated on `work/scenario-ab-convergence-20261201`
after independent adversarial review approval on all eight batches (`fa0ca80ee` base before
baseline tightening):
- **B-R1 (`scenario-b-native-descendant-parallel-execution`)**:
  - Wave 1A (`957fd0499`, `subagent:477324e0` APPROVE): Reconciled `TARGET_STALE` /
    `ROUTE_UNAVAILABLE` retry with canonical `callFailureProvesNoExecution` and Q1 R5
    (`5/5` pass), implemented multi-node bounded reservation delegation + abort/paged
    conservation (`R-B1`, `R-B2`), replaced blind active-invocation eviction with typed
    backpressure + wired production `completeInvocation`, and fixed expired deadline
    resolution + `AbortSignal` propagation across adapter/invoker/bridge/worker.
  - Wave 2A (`65dfc7d9a`, `subagent:0e4a9a77` APPROVE): Implemented genuine descendant-origin
    parallel `callFanOut` across `account`/`merchant`/`device`/`related-account`, disjoint
    sibling budget carving, cross-branch deduplication with per-stage local counter attribution,
    multi-shard partial reduction, pure 1-parameter SQL via `__lagrangeCallContext` with
    airtight bridge cycle refusal, runtime-owned multi-hop causal traces (`z1:` deflate
    header preserving non-enumerable `bodyBytes`), barrier-controlled 3-node simultaneous
    execution witness, and `inv-0034` ledger invalidation of Q3's historical synthetic-span
    claim (preserving `scenario-b-q3-lab-3node-qualification.json` and unweakened
    `isSerialFanOut` / `hasGenuineOverlappingFanOutStageSpans`). All 3 composed baseline
    findings (`R5`, `8/8` shapes, and Q3 ledger invalidation) now pass cleanly.
- **B-R2 (`scenario-b-primary-profile-realization`)**: Wave 1B (`4b8a44ec5`,
  `subagent:f381d9c7` APPROVE) realized versioned `b1-primary-v3` (~1 GiB, 48 split targets)
  and `b0-lab-partitioned-v3` (16 split targets, 3 nodes), bounded-memory streaming loader
  and composite-PK `COLLATE "C"` keyset readback hash, full-keyspace strided candidates,
  budget-faithful batched TiDB level queries, and O(L) single-table v2 PL/pgSQL verified
  bit-for-bit on live PostgreSQL 17 across all 8 shapes.
- **B-R3 (`scenario-b-call-path-cost-attribution`) & Lab Relay**: Wave 2B (`edf213f77`,
  `subagent:e7cc74e2` APPROVE) added zero-I/O `CallCellTelemetryStore` +
  `GET /api/admin/diagnostics/call-cells` paired with A6 `raftDurability`, cut redundant
  `call-cell-reduce-coordinator` SQL round-trips (`S=1`: 16 -> 7, -56.3%; `S=4`: 50 -> 13,
  -74.0%) with full `DistributedWriteCoordinator` failure-envelope parity, and fixed
  `scripts/lab/probe.js` remote-shard `LAGRANGE_EXECUTION_REPORT` relay.
- **B-R4 (`scenario-ab-live-campaign-spend-custody`) & A1**: Wave 1C (`28dc6da4e`,
  `subagent:64ba6141` APPROVE) + Wave 2D (`13fbcf219`, `subagent:263538ff` APPROVE)
  implemented manifest-derived spend/VM-creation accounting for A & B, triple-bound
  POSIX-locked spend ledger, fail-closed VM-creation gates (`machineType`/`bootDisk`/`vmCount`/
  `lifetime`/`candidate`) with unconditional teardown, SLO-eligible sustainable-throughput
  admission, strict fail-closed Scenario A/B cross-arm comparability, production cohort
  coexistence in `raw-observation-store.js`, and the A1 shifted-by-one `currentTransactionId`
  fix.
- **Presentation (`comparative-benchmark-reader-first-publication`)**: Wave 2C (`93f0f6aae`,
  `subagent:49b99b6a` APPROVE) implemented single canonical `comparative-headline-view-model.js`,
  reader-first Markdown + WCAG AA dark/light HTML + non-truncated accessible SVGs, honest
  empty states, recompute checks, and full scratch-invalidation falsifier.
- **Release (`release-installed-artifact-journey`) & T5 Integrity**: Wave 1D (`cfd6586ec`,
  `subagent:b7a839bf` APPROVE) fixed `Dockerfile` UID 10001 `DATA_DIR=/data`, reordered
  `.github/workflows/release.yml` to verify npm + SEA + Helm + real non-root Docker smoke
  before first registry mutation with candidate identity binding, passed live isolated npm
  (`PACKAGE_VERIFIED`) and Docker (`DOCKER_QUALIFIED`) 3-node SQL commit/rollback/restart
  journeys, and closed `test/manifests/proof-obligations.json` knip audit under-selection.
- **Repository Ratchets**: All 7 pre-existing `30c53f277` complexity violations resolved and
  ratchets tightened (`check-complexity.js` 0 new / 0 worsened / 5 improved;
  `check-unused-exports.js` 1291/1292; `test:cycles` 0/0; `test:deps` 0; `test:unused` 0;
  `audit:comparative-recompute` PASS).

### Attempt 10 — 3-Physical-Host Lab Qualification Evidence (`8c8838d4f`, 2026-12-03)

Full original evidence is stored in `solve-evidence` custody under
`scenario-b-call-path-cost-attribution` (round-trip SHA-256 verified):
- Raw observations (`638,287` bytes, `sha256:a023a173db37507458ac078c63e296bd71b1fd1b28f97b0f9a4d00eb9aa9007d`):
  `scenario-b-call-path-cost-attribution--scenario-b-v3-lab-qual-attempt10-8c8838d4f-raw-observations.ndjson`
  (`rawObservationsDigest: sha256:6955a6403f2974a7b93fef88d9dcd3336e746bbdaacb4ef561ce13a33d3bf2e1`,
  `manifestDigest: sha256:1c35ee0895a09616e253d2a09a76c80c4421f2d512a6de8f42006b43e73dd074`)
- Summary (`778` bytes, `sha256:0bc7f8cd8a68a25d95375f914f2f670a5162756ca441fa54c2180fc0e81c859d`):
  `scenario-b-call-path-cost-attribution--scenario-b-v3-lab-qual-attempt10-8c8838d4f-summary.json`
  (`state: completed`, `failureCode: null`, `closureComplete: true`; single-arm Lagrange-only
  lab run with `comparable: false` and expected single-arm `exitCode: 3`).

Verified facts from `raw-observations.ndjson` (`b0-lab-partitioned-v3`, `adam-laptop`
`192.168.86.34`, `adams-gamla` `192.168.86.41`, `tv-dator` `192.168.86.32`, controller client
`192.168.86.210`; measurement window `2026-12-03T03:24:12.761Z`–`03:24:58.315Z`, `45.555s`):
- **Correctness**: `32/32` committed, `0` errors/conflicts/unresolved, `32/32` oracle verified
  across all 8 graph shapes (4 requests/shape), immutable read-only storage checksum
  `d8bdb4e8f8a53c8723f6b2b8baf311df9e1de1e137ebd5a9e81c321ee3e4791c`.
- **Execution latencies (`executionElapsedMs`, min / median / max) & descendant traces**:
  - `local-only`: `763 / 1,993 / 4,781 ms` (1 stage, 0 nested calls, depth 1, `request-cell`)
  - `one-remote-stage`: `1,132 / 1,818 / 5,744 ms` (2 stages, 1 nested call, depth 1, 1–2 nodes, 2 partitions)
  - `sequential`: `1,546 / 2,539 / 3,619 ms` (3 stages, 2 nested calls, depth 2, 2–3 nodes, 3 partitions)
  - `fan-out`: `1,305 / 2,132 / 2,717 ms` (**4/4 `fanOutConcurrent`, 4/4 `overlappingExecutionProven`**, `maxInFlight=3`, 4 stages, 3 nested calls, 4 partitions; ~6.0× faster than Q3 `12.90s`)
  - `nested-two-hop-fanout`: `2,365 / 3,141 / 3,679 ms` (`maxInFlight=3`, 6 stages, 5 nested calls, depth 2, 5–6 partitions)
  - `nested-three-hop-chain`: `2,283 / 3,589 / 4,084 ms` (4 stages, 3 nested calls, depth 3, 4 partitions)
  - `nested-cycle-bounded-dag`: `2,358 / 3,416 / 4,266 ms` (`maxInFlight=3`, 10 stages, 9 nested calls, depth 2, 3/3 nodes, 7–8 partitions)
  - `nested-wide-correlation`: `2,537 / 3,007 / 3,594 ms` (`maxInFlight=3`, **13 stages, 12 descendant calls**, depth 2, 3/3 nodes, 8–9 partitions; ~13.9× faster than Q3 `41.71s`)
  - Achieved throughput `0.702 req/s` (vs Q3 `0.0604 req/s`); open-loop total latency
    (`p50=23.35s`, `p99=42.55s`) reflects queue wait behind 4 client workers at 10 offered/s.
- **Partition distribution**: `18/18` settled user partitions touched across all 3 physical hosts
  (`accounts=1`, `account_events=5`, `merchants=1`, `merchant_events=5`, `devices=1`,
  `device_events=2`, `related_accounts=1`, `related_account_events=2`), `0` transitioning,
  `0` leaderless.
- **Replicated-operation & Raft durability census**: `172/172` Call Cell invocations succeeded
  (`readyCellHits: 173`, `activationLeasesPublished: 0`, `bytesEmittedAsPartialsTotal: 288,748`,
  mean invocation `942.8 ms`), `1,034` coordination writes (`344 seed`, `345 lease`,
  `173 publishPartial`, `172 publishFinal`) + `172` `resolvePartials` reads; `205` active Raft
  groups across 3 nodes (`69 + 68 + 68`), `1,327` proposals (`1,209` turns, `90` batched),
  `3,875` synced commits (`6,503.4 ms` total sync, mean `1.68 ms`), `3,987` applied entries
  (`1,329`/node), `commitIndexWrites: 0`, `126,706 / 134,568` (`94.16%`) empty Readies.

### Prior baseline (2026-12-01)

Q1–Q4 are recorded solved at `30c53f277dfbbcc28417f70c63f2c8af4ffe87c7`; Q3 retains the original
three-physical-host functional proof, not capacity or demonstrated
parallel descendant execution. Main has published Scenario A Wave 1+2 (`0c990a4a9`)
and PR #243 T1/T2/T3 + guidance (`009375556`, `7463ad29f`, `ffc8147f5`, `0f17d9496`).
Branch `work/scenario-ab-convergence-20261201` (`e2a78d644`) reconciled `0f17d9496`
with `85c62bbbc`, preserving `main`'s stricter fail-closed admission and batched WASI
shard path alongside Q1–Q4 capabilities; the 3 honest baseline findings (`R5`, `7 !== 8`,
Q3 `serial-fan-out-execution`) and 7 pre-existing `30c53f277` complexity violations are
now resolved above without weakening any guard.

The [integrated delivery handoff](../specs/scenario-b-nested-query-scaleout/integrated-measurement-and-release-043.md)
(amended by `85c62bbbc`) coordinates one local integration root, B-R1–R4
bounded successor proposals, existing A4/A7/Q5/Q6 work, reader-first
comparison pages (`comparative-benchmark-reader-first-publication`), and
conditional 0.4.3 artifact qualification (`release-installed-artifact-journey`).
All `85c62bbbc` adversarial execution clarifications (manifest-derived run counts &
cost accounting, sustainable-throughput SLO admission, historical vs current cohort
separation, genuine descendant overlap, and pre-tag vs post-publication artifact
qualification) are incorporated directly into the existing Quests (zero new workstreams).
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

- 2026-12-11: Added `call-shard-read-view-reader-pool` (W3) and authorized
  `src/storage` under this epic for `POLICY_DOMAIN.IDLE_POOLED_QUERY_READER`
  integration in `src/storage/retained-read-view-custody.js`.

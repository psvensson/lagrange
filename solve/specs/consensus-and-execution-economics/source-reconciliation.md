---
audience: development
documentClass: planning
---

# Source reconciliation and documentation close-out

The operator supplied a documentation-based external assessment on 2026-12-12, then a response to a source-aware review. This record preserves the substantive recommendations, corrections and unresolved alternatives; it is not an immutable executable receipt. The source review used 669355467; the persistence baseline is [9f144306e](https://github.com/psvensson/lagrange/commit/9f144306e739c6193ade0396f426882f8fd239ac). No performance experiment was executed while writing this specification.

## Reconciliation of original recommendations

| Original concern or recommendation | Source-aware disposition |
| --- | --- |
| Independently replicated metadata tables and CDC imply unnecessary consensus | Plausible; compare one or a small number of semantic groups with current design. Never include high-churn transaction/diagnostic state blindly. Separate state watches from durable occurrence/effect delivery. |
| No control-plane or message-group compaction | Superseded as a blanket implementation claim. The cadence allowlist includes TABLES, LOGS, REPLICA_OPERATIONS, SERVICES; message-group consensus port has safe compact floor and membership gates. Universal bounded storage and release qualification are not established. |
| No named leadership publication owner | Existing partition metadata mutation/publication criticality and message-group metadata publication owners exist. Their completeness under every interaction still requires evidence. |
| Every read-only transaction makes four durable writes | Historical baseline. Current volatile no-durable-obligation lifecycle avoids them. |
| Per-statement sql_write_operations and redundant progress | Transactional bookkeeping detached; remaining non-transactional failures and authoritative recovery/manifest/decision obligations differ. Re-measure, do not delete recovery evidence. |
| One fixed coordinator partition is a global bottleneck | Worth measuring saturation; compare dedicated sharding, key-colocated decisions and primary-lock design. Make key identity stable across topology. |
| PK named id, composite unreachable, string-only ordering and AND last-writer-wins | Current resolver consumes declared primary key metadata and composite branch; typed boundary representation and intersection/contradiction checks exist. Public ingress, unsupported predicates, collations, affinity, nullable composite/range lifecycle and exact comparator parity still need scoped proof. |
| Pre-splitting/hash partitioning | Candidate for demonstrated ingestion/key-skew needs; preserve locality and organic adaptation qualification separately. |
| No ReadIndex; stale leader reads | Confirmed integration gap at reviewed source. Do not equate role/ready lease with quorum-backed authority; add read-view and follower constraints. |
| Locking reads inconsistent across docs | Preserve declared fail-fast public contract; distinguish internal settling waits from supported user-visible wait queues. Reconcile actual public behavior and cross-node release/restart proof. |
| PREPARED transaction across split | Real row-loss witness and bounded source transaction exclusion repair subsequently published; see transition below. No general topology-safe transaction relocation implied. |
| Unbounded coordinator merge overhead | Bounded child-process pool, chunked IPC and worker cancellation/replacement already present; measure and reduce data movement before engine replacement. |
| Serialized shard instances | Current slot pool, warm execution, pooled read views, ingress colocation and reduce fusion landed; do not rebuild. Follower compute remains proposed. |
| Create-only Bindings / static paths; unused surfaces | Confirmed current contract; investigate immutable versions + activation, service prefix routing, lifecycle; census unused SqlRequest/legacy service/KeyRangeManager and unadopted source kinds. |
| Security and recovery after optional transports | Current roadmap already puts secure pilot at 0.5; supported backup/PITR is 1.0 and optional infrastructure remains chronological predecessor. Preserve explicit proposed reordering pending operator decision. |

## Source and evidence pointers

- [Organic adaptation receipt](../../quests/organic-partition-adaptation-liveness-and-efficiency/evidence/receipt.json) — bounded apply, split pipeline, compaction, retirement, formation. Local 3-host RF3: 50 MiB split 7.49 s, 100 MiB split 10.97 s; seven-node local qualification 212.7 s formation. Not equivalent to independently hosted GCP.
- [Owned scheduling audit](../../quests/organic-adaptation-owned-scheduling-044/evidence/scheduling-audit.md) — why 1,204 impact-selected files missed the injected-clock interaction and the subsequent native/virtual witnesses.
- [Transaction exclusion](../../quests/pre-snapshot-transaction-exclusion-045/evidence/transition.md) — public delayed-COMMIT row-loss counterexample, source certificate, release and recovery requirements.
- [Checkpoint publication custody](../../quests/raft-checkpoint-publication-custody-044/transition.md) — real concurrent generation-8 publication race, preserved generation 7 and learner witness; exact release proof is separate.
- [Read-only lifecycle](../../../docs/evidence/scenario-a-read-only-obligation-lifecycle-2026-12/transition-record.md), [bookkeeping removal](../../../docs/evidence/scenario-a-observational-bookkeeping-detachment-2026-12/transition-record.md), [Raft durability and scheduling](../../quests/scenario-a-raft-durability-and-scheduling-efficiency/evidence/receipt.json).
- Current implementation paths at the persistence baseline: [typed partition boundaries](../../../src/partition/partition-boundary-representation.js), [partition resolver](../../../src/query/partition-resolver.js), [key conditions](../../../src/query/partition-resolver-key-conditions.js), [message-group compaction](../../../src/message-group/message-group-consensus-port.js), [partition cadence](../../../src/partition/partition-snapshot-cadence.js), [readiness and owner contracts](../../../architecture/readiness-and-owner-contracts.md), [Cell slot pool](../../../src/runtime/wasi-component-cell-slot-pool.js).

The December 12 cloud campaign, image digest and all 448 oracle-verified decisions belong to 6378c4fa6 only. Its 323.5 s formation missed the comparative 240 s target by 83.5 s. Neither that evidence nor a research document certifies a corrected release SHA. The later planning and density observations are operator-reported; retain raw local evidence at the actual source before upgrading their status.

## Use existing graduation rules

The [documentation lifecycle](../../../docs/development/documentation-lifecycle.md#graduation-rules) already requires a completed change to update canonical current documentation. Apply this, not a parallel documentation authority. In the affected transition record, name each changed architectural contract and current claim, the evidence supporting a change, the remaining qualification limit, and the canonical producer for generated projections. At close-out verify architecture, current capability source, generated output, and roadmap only where scope or remaining work actually changes. Preserve historical measurements and receipts; append corrections, do not edit their meaning.

Initial reconciliation candidates include process-partitioning and process-replication, the canonical current-capabilities JSON and its generated public view, old TX1 timing narratives, Cell lifecycle prose, and the AGPL feature map's distinction between implemented behavior and remaining qualification. Correct source-proven inaccuracies in current prose without asserting unsupported end-to-end availability. The capability source and generated output must be reconciled via their canonical producer/checker, not hand-edited output or promoted solely from a source grep. A conservative capability boundary may still be justified; explain implementation versus qualification. Historic exact-SHA narratives must stay attributed rather than being rewritten to sound current.

This record is a research close-out guide, not a permanent gap ledger. Route each remaining truth repair to its existing owner and retire this planning material through normal graduation when the relevant decisions and work are complete.

---
audience: development
documentClass: planning
---

# Consensus and execution economics — research decision brief

Recorded 2026-12-12 from the operator-supplied architecture assessment, the subsequent adversarial exchange and a source reconciliation. Initial source review: [669355467](https://github.com/psvensson/lagrange/commit/66935546776aa76dd4bd2f3fb71c68b6c5791ceb); persistence baseline: [9f144306e](https://github.com/psvensson/lagrange/commit/9f144306e739c6193ade0396f426882f8fd239ac). Follow source and the actual current assignments on resume; these are dated observations, not live status.

**Status: research and planning.** The operator requested durable persistence of these insights. This record neither authorizes a substrate replacement nor changes the approved release sequence, sealed acceptance, current capability declarations, edition boundaries or cloud-spend authority. Do not start overlapping implementation from this brief. Reconcile current writers and worktrees through the existing epic owners.

## Objective and architectural direction

Lagrange's differentiator is dynamic, complex execution over distributed data, colocated with the data, with durable state and explicit authority. Improve the economics of that substrate rather than accumulate infrastructure technologies. Prefer deleting unnecessary mechanisms to building compensating ones. Replicate durable decisions at the narrowest boundary that actually owns them; derive observations and local projections where safe.

The following are design/evaluation principles, not claims that the alternatives are implemented:

- Keep logical relational representation independent of the physical consensus boundary; group together mutually dependent, low-volume authoritative metadata when evidence supports it.
- Distinguish a convergent state projection from delivery of an individual durable occurrence and from an execution obligation.
- Keep transaction decision identity independent of physical routing and replica incarnation.
- A logical Raft group need not own a dedicated physical synchronization operation; any sharing preserves its durability and recovery obligations.
- Admit reads and computation according to explicit consistency, topology, view and effect contracts, never mere proximity.
- Preserve immutable deployment versions; activation, traffic shifting, rollback and retirement need separate authoritative ownership.
- Prefer the minimum secure, recoverable, commercially useful operating envelope; justify additional execution and transport technologies by a demonstrated requirement.

## Research index and dependencies

| Investigation | Proposed priority / relation | Existing coordination owner |
| --- | --- | --- |
| [Metadata consensus and projection](metadata-consensus.md) | 1: reduce the number of groups and redundant distribution layers | [Operation integrity and reliable formation](../../epics/operation-integrity-and-reliable-formation.md#current-work); existing metadata, CDC and workflow owners |
| [Multi-Raft resource economics](multi-raft-economics.md) | 2: quiet CPU and active persistence are separate experiments | [Scenario A](../../epics/scenario-a-sustained-throughput-and-latency.md#current-work), existing Raft durability and scheduling efficiency Quest |
| [Transaction custody and latency](transaction-custody.md) | 3: single-partition latency, general path and distributed decision ownership | [Scenario A](../../epics/scenario-a-sustained-throughput-and-latency.md#current-work); transaction and topology owners |
| [Read authority and follower computation](read-authority.md) | 4: establish read authority before follower execution | [Scenario B](../../epics/scenario-b-nested-query-scaleout.md) and [pilot public-path proof](../../epics/pilot-readiness-and-public-proof.md) |
| [Operating envelope and roadmap proposal](operating-envelope.md) | Independent security/recovery and product decisions; do not wait for all research | Existing pilot, security, service lifecycle and roadmap owners |
| [Source reconciliation and close-out](source-reconciliation.md) | Documentation and historical evidence custody | Existing documentation, capability and Quest owners |

Investigations may proceed independently only with disjoint ownership, local resource admission and existing task authority. Concurrent range adaptation remains design-only pending resource stability and proved transaction/topology handoff. No new GCP expenditure is authorized. The active v0.4.4 stabilization and exact-candidate qualification retain priority and their own owners.

For a new bounded investigation, first reuse the existing Quest, if present; otherwise propose an unsealed statement and a cheap discriminating witness through the [Quest workflow](../../../docs/steering/workflow-guidelines/solver-quests.md). This specification is not a second board or acceptance ledger. No Quest is declared solved, no measurement target is a new release gate, and no new feature implementation is authorized merely by a hypothesis here. The approved [feature map](../../../docs/development/agpl-feature-map.md) and [roadmap policy](../../../docs/development/roadmap-policy.md) govern allocation and sequencing.

## Evidence standard

Each study should deliver: exact source/artifact and topology; an actual baseline, causal hypothesis, matched control and alternatives (including retaining the current implementation); affected owner/consumer inventory; safety and liveness constraints; cost and latency distributions; a bounded executable discriminator; a deletion list with proof of equivalent obligations; limits and a recommendation. Record failed or null experiments, not just improvements. A meaningful negative result is a valid research outcome. Preserve existing source/receipt identity and do not infer performance from a fixture or capability from source alone.

Start with inexpensive local deterministic and physical evidence, using the existing proof-reuse and thermal admission machinery. Do not launch separate complete corpora per track or new instrumentation platforms. Keep Core application-independent. Before proposing a production cutover, name one implementation owner, one authoritative state transition path, an evidence-backed migration/recovery strategy and the exact mechanisms to retire. No dormant second product path or permanent compatibility fallback.

Graduation follows the [documentation lifecycle](../../../docs/development/documentation-lifecycle.md): accepted contracts go to the relevant architecture owner; implemented and qualified capabilities go to their canonical source and generated projections; unresolved work remains with existing epics; historical measurements retain their original identities. Do not turn this brief into current runtime guidance.

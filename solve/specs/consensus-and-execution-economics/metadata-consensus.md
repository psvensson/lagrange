---
audience: development
documentClass: planning
---

# Metadata consensus and revision-indexed projections

Status: alternative design investigation; no selected new metadata substrate.

## Problem and hypothesis

The original assessment attributed slow formation and reconciliation complexity to independently replicated metadata system tables and replicated Message Group delivery. This is a plausible causal hypothesis, not a measured attribution of formation time. The existing [replication architecture](../../../architecture/process-replication.md), [runtime contracts](../../../architecture/runtime-contracts.md) and [authority and recovery contract](../../../architecture/contracts/authority-and-recovery.md) govern current behavior. December 12 GCP formation was 323.5 s, including 200.1 s for system tables, on 6378c4fa6; the comparative target is 240 s. No counterfactual has been measured. Initial message-group and selected control-plane compaction already exist; do not use old claims of universal unbounded logs as evidence for consolidation.

Keeping metadata in queryable tables does not require each table to own a separate Raft group. Investigate hosting related authoritative metadata tables inside one replicated state machine, or a small number of state machines with coherent semantic boundaries. One committed revision may then describe related changes atomically and allow projection consumers to resume in order.

## Classification before changing consensus boundaries

| State or work | Candidate representation |
| --- | --- |
| Cluster membership, catalog and topology | Compact strongly ordered authority with monotonic revision |
| Placement operations, reservations and pending effects | Durable state-machine obligations, potentially colocated with related topology |
| Node resource observations | Ephemeral or explicitly expiring observations; no accidental mutation authority |
| Transaction decisions and high-frequency participant records | Horizontally scalable key-addressed custody, not the global metadata hot path |
| Service invocation coordination | Existing execution/placement owners, distributed where appropriate |
| Logs and high-volume diagnostics | Separate from essential control-plane authority |
| User-table state and event occurrences | Independent data partitions and durable occurrence custody where required |

This is a candidate taxonomy. Inventory actual mutation rates, authority, consumers, keys, atomicity, fault domains and retention before classifying a table. One global group can become a serialization bottleneck and concentrate unavailability. Multiple groups reintroduce cross-group ordering issues; never advertise a globally monotone index across unrelated logs.

## State watches are not occurrence queues

A consumer of current topology need not see every intermediate leader value. It may read a consistent snapshot at revision R, then observe complete committed revisions after R. If history was compacted or a gap occurs, rehydrate from a new consistent snapshot and resume. Persist a local cursor only if its projection is durably bound to it; otherwise rebuild. Changes and deletes must apply atomically at the declared revision and not resurrect older state. Define a snapshot/watch handoff with no missed changes, bounded retention, slow-consumer behavior and explicit cluster/authority incarnation. Separate watch freshness from quorum-backed authority; a coherent local projection may be stale.

A durable CDC occurrence or application effect can require individual replay, recipient identity, acknowledgement, deduplication and recovery; it cannot be replaced by latest-state observation. Current internal Message Groups already carry durable obligations. Inventory every control-plane consumer, including retired-source redrive, placement, membership, service activation and CDC recovery. Classify each as:

1. Latest authoritative state: revision-indexed watch plus snapshot fallback.
2. Outstanding durable state-machine obligation: discover from current authoritative state, execute under a fence, record completion. A wake is a hint, not the durable obligation.
3. Independently significant occurrence/effect: retain appropriate occurrence delivery, replay and acknowledgement semantics.

Do not remove MessageGroupService solely because state consumers can change. Demonstrate which existing recipients do not need a replicated queue. Eliminate redundant second-stage consensus for already committed metadata only when the replacement preserves the consumer contract. A local projection must never mint authority to mutate topology or delete a replica. Establish current epoch/quorum and identity at the effect sink.

etcd's revision/watch/snapshot model, TiKV PD and Kafka KRaft are comparative design references, not promises of equivalent Lagrange semantics. Verify actual interfaces before borrowing an implementation.

## Alternatives and discriminator

- A: current independent system-table consensus groups and existing CDC.
- B: one authoritative multi-table metadata state machine with revision-indexed projections.
- C: a small number of groups split by semantic responsibility and traffic, with explicit cross-domain coordination.

First build a source-bound census of current metadata writes, Raft groups and cross-table invariants. Replay the same representative formation/placement/catalog changes through a bounded prototype or model of B/C; count required consensus interactions, bytes, queueing, time on critical path and recoverable obligations. Compare on matched local topology and data. Include cold boot without a seed bottleneck, churn, slow consumers, reconnect after compaction, leadership change mid-watch, conflicting placement, interrupted effects and recovery from a snapshot. Include throughput and p99 at growing node, partition and operation counts; a tiny metadata database is not proof of scale. Explicitly test the counterexample where moving several busy tables together worsens tail latency or availability.

Success is a defensible decision, not a predetermined rewrite. Name which mechanisms can disappear: candidate cache HLC/LWW merge, delete tombstones, anti-entropy sweeps, extra leader resolution or readiness workarounds, metadata-specific Message Group replicas, wake/retry paths. Each deletion requires a producer/consumer census and equivalent safety/liveness witness. Preserve failure detection, current authority, durable effects and independent application CDC. Do not maintain both complete distribution systems after a cutover.

Coordinate with [operation integrity and reliable formation](../../epics/operation-integrity-and-reliable-formation.md#current-work) and the existing [membership lifecycle and placement investigation](../membership-lifecycle-placement-hard-cutover/single-owner-cutover-completion-plan.md), whose earlier projection-removal hypothesis was narrowed after finding necessary failure-detection/readiness responsibilities. Reuse those findings; do not resurrect a rejected premise.

---
audience: development
documentClass: planning
---

# Transaction decision custody and commit latency

Status: research under existing [Scenario A](../../epics/scenario-a-sustained-throughput-and-latency.md#current-work) and transaction/topology owners; not authorization for a second coordinator or protocol.

## Reconciled baseline

The original assessment used historical [TX1 service-time decomposition](../../../docs/benchmarks/tx1-service-time-decomposition.md), including four sequential read-only transaction writes and a 62-Raft-write / approximately 133-fsync example. Those are historical observations, not the current cost. At the December 12 persistence baseline 9f144306e, the canonical coordinator implements volatile registration until the first authoritative enlistment and the read-only settlement path elides coordinator writes when no durable obligation exists. Locking reads, writes, index operations and other authoritative enlistments are not ordinary volatile reads. The [read-only obligation lifecycle](../../../docs/evidence/scenario-a-read-only-obligation-lifecycle-2026-12/transition-record.md) and [observational bookkeeping detachment](../../../docs/evidence/scenario-a-observational-bookkeeping-detachment-2026-12/transition-record.md) record earlier work. Transactional sql_write_operations persistence is removed; non-transactional failure bookkeeping is a different responsibility. Redundant participant progress writes have also been reduced. Re-measure the actual current path before making another deletion.

The delayed-COMMIT split witness is a critical constraint: a public successful commit previously left only four of five rows after promotion. The [pre-snapshot transaction exclusion transition](../../quests/pre-snapshot-transaction-exclusion-045/evidence/transition.md) records the source-certified PIN barrier, synchronous PREPARE/reservation exclusion, applied snapshot watermark, fenced release and split/merge witnesses. Preserve these semantics and their proof; do not infer general topology-safe decision relocation or complete release qualification from a bounded repair.

## Three separable opportunities

1. **Latency:** a strictly eligible single-partition transaction should not need a separate coordinator consensus decision when one participant can own the complete durable outcome. Compare consensus rounds, disk syncs and public latency against the existing path.
2. **Per-transaction cost:** remove remaining duplicated durable progress only after proving which authority, obligation, deduplication and recovery consumer each write serves. Batch real durable work; don't replace needed evidence with volatile hints.
3. **Throughput:** horizontally distribute coordinator decision custody instead of serializing all transactions through a small number of fixed system partitions. Sharding can reduce contention and queueing but does not inherently remove a consensus hop for an uncontended multi-partition transaction.

## Stable, key-addressed identity

The decision record has a stable logical key and transaction identity, independent of partition ID, owner incarnation or routing epoch. Route recovery through the current authoritative key range. Carry the original frozen participant manifest, prepare evidence, commit/abort decision and decision identity across split, merge, migration, replacement and recovery. A newly elected or relocated coordinator may recover existing obligations but cannot overwrite an immutable committed decision or use its newer epoch to erase an earlier obligation.

Compare:

- A: existing transaction state partitions and canonical general protocol.
- B: dedicated, sharded transaction metadata, key-addressed from the outset; preferred first feasibility study because it changes less of the protocol.
- C: transaction record colocated with a stable designated participant key, if relocation and recovery are proved.
- D: participant-driven/primary-lock protocol (Percolator-like), a larger alternative, not a starting commitment.

Do not assume moving a decision row automatically moves ownership, preserves participant reservations or locates all participants. Bind logical identity, writer epoch, current route and durable settlement obligations separately. Any prior-format or mixed-artifact admission follows the existing compatibility and release owners. Avoid metadata routing depending circularly on an unavailable coordinator or a transition waiting on the same transaction. Reclamation requires positive settlement and retention evidence; timeout is not permission to forget a decision.

## Narrow single-partition path

Use the canonical transaction owner. Eligibility requires the exact complete participant set and all durable pre-PREPARE obligations, including locking reads, global-index work, dynamic enlistment and uncertain proposals, to fit the same authoritative partition. An autocommit single statement and an interactive transaction are different cases. If eligibility has not been established, use the canonical general protocol before any conflicting effect; never switch after a potentially committed fast-path effect or create a silent fallback. Preserve staged read-your-own-writes, conflict validation, explicit outcomes, deduplication, failure/cancellation, fencing, durable decision replay, CDC and release semantics. Do not promise one round trip if a pre-existing obligation or lock requires earlier durable work.

## Discriminating tests

Use current public SQL paths and the existing Scenario A telemetry. Census actual Raft proposals, durable Ready transactions, sync time, per-stage latency, decision table write rate and queueing. Separate ordinary read-only, empty transaction, locking read, single-shard write, multi-shard write and index-maintaining write. Increase independent key ranges and ingress distribution at fixed offered load, then vary load; distinguish achieved throughput from client rate and latency from queue delay. Compare a bounded routing/decision prototype with the existing protocol, retaining stable logical keys and exact outcome/readback.

Correctness controls: delayed COMMIT and ROLLBACK; lost reply before and after commit; coordinator and participant restart/leadership change; source and target split/migration while PREPARED or decided; merge with multiple sources; stale route/epoch; duplicate decision; unavailable authoritative census; rollback/lock-release progress and eventual topology convergence. Assert actual row conservation and exactly one durable decision through public clients and physical state. No extra full corpus per variant.

The output is a measured choice among A–D and a justified list of removable writes/hops. A result showing a different bottleneck is acceptable. No new GCP expenditure and no change to sealed acceptance.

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

## 2026-12-13 source-bound census and adversarial challenge (`06fd7ab91`)

**Status: design study only — physical consensus migration is NOT approved.**

### Source-bound group inventory (fresh 7-node cluster before user tables)

- `SYSTEM_TABLE_SCHEMAS` (`src/bootstrap/system-table-schemas-constants.js:72-119`) creates **46 independent system-table Raft groups** (`<tableName>-p1`, RF=3 = 138 voters) plus **1 self-hosted `MessageGroupService` Raft group per node** (`7` groups = 21 replicas), totaling **53 control-plane Raft groups / 159 steady-state replicas**.
- Compaction allowlist covers only `4/46` system partitions (`tables-p1`, `logs-p1`, `replica_operations-p1`, `services-p1`). `25/46` tables are `CONTROL_NO_INTERNAL_PROPAGATION`; `5/46` (`live_queries`, `code`, `service_timers`, `package_registry_mappings`, `package_registry_overrides`) have zero production runtime writers in `src/`.
- For the `21/46` propagated system tables, a write today incurs up to 3 Raft commits: source partition commit + `_cdc_obligations` insert, `MessageGroupService` `proposeCDCCommand`, and source partition `CDC_DELIVERED` ack.

### Adversarial challenge findings (failure-path audit — two initial claims refuted)

1. **Consumer occurrence audit (32 registrations across 4 surfaces, NOT 19):**
   - `26/32` registrations are genuinely Category 1 (latest-state projection) or Category 2 (state-machine obligation wake + authoritative re-read under fence, verified crash/retirement-safe via local fsynced tombstones and authoritative rows).
   - **6 surfaces FAIL naive watch replacement or `MessageGroupService` removal** and require explicit contract migration before any cutover:
     1. `CDCConfirmationTracker` (`src/cdc/cdc-confirmation-tracker.js:94-202,248`) waits on exact `operation`/`causeId`/`expectedFields` against an 8-event buffer and hangs under supersession or compaction; must be replaced by monotonic revision-indexed wait.
     2. `DynamicConfigStartupWiring` (`src/config/dynamic-config-startup-wiring.js:546-592`) binds directly to `messageGroupService.on('cdcApplied')` and uses per-event `DELETE`/`HEALED_BY_CDC` healing; must rewire to watch + full reconcile on snapshot resync.
     3. `ReplicaDispatchService` non-CDC application messages (`NODE_STATE_UPDATE`, `REPLICA_OPERATION_DISPATCH` via `registerApplicationMessageCompletionHandler`) depend on `MessageGroupService` transport today and must move to direct RPC ingress before removing `MessageGroupService`.
     4. `AdminWebSocketAPI.broadcastCDCEvent` (`src/admin/admin-websocket-message-dispatch-methods.js:531-543`) streams per-transition `CDC_EVENT`s to Admin/CLI clients; needs explicit snapshot-reset semantics on compaction.
     5. `IndexServiceCDCHandler` (`src/index-management/index-service-cdc-handler.js:51-54`) clears `indexPartitionsByName` only on `INSERT` (misses snapshot/UPSERT resync; unwired `handlePartitionsCDCEvent` dead code should be deleted). `TableCreationService` (`src/query/table-creation-service-split-merge-coordination.js:108-250`) also needs snapshot-reset re-evaluation.
     6. `ModuleMirror` and `DebugCoordinator` bind `cdcIntegrationService.on(CDC_EVENT.*)` (local-writer-only; pre-existing remote-invalidation bug).
2. **Cross-domain invariants (7 live couplings found — "zero cross-domain invariants" refuted):**
   - **Critical circular cutover trap:** `replica-handler-participant-cutover.js:223-281` (`releaseControlOwnerFirst`) synchronously RPCs hardcoded `sql_transactions-p1` before **any** partition (including system metadata partitions) can complete release cutover. This must be decoupled before changing transaction custody boundaries.
   - **Must stay inside `meta-core` (not split out):** `schema_operations`, `schema_migrations`, `schema_migration_partitions` (mutual-exclusion lock on `tables.partition_transition_state` + GSI backfill retention check) and mutable `service_packages`, `service_revisions`, `service_installations`, `service_install_failures`, `call_activation_leases` (readiness/rollout coupling with `service_bindings`/`service_definitions`/`services`). Only immutable binary blobs (`artifact_payloads`, `artifact_payload_chunks`, `code`) and high-volume diagnostics (`logs`, `debug_snapshots`, `call_cell_reduce_*`) stay outside `meta-core`.
   - **`nodes` telemetry split constraint:** High-frequency volatile telemetry (`PLACEMENT_RESOURCE_COLUMNS`, memory/disk usage) can move off Raft only if tagged with `(node_id, boot_incarnation, sample_id)` with explicit expiry; membership, `host_id`, `boot_incarnation`, `ready_lease_expires_at`, and `storage_budget_bytes` must remain in authoritative `meta-core` `nodes`.
3. **Transaction custody comparison (fixed single-group `meta-tx` REJECTED):**
   - Current durable write TXs incur `4 + P` coordinator-table Raft commits (`5` for 1-shard write, `6–7` for 2-shard write; 4 sequential barriers). Merging `sql_transactions` + `sql_transaction_participants` + `sql_write_operations` into one fixed `meta-tx` group creates an unscalable single-leader fsync ceiling and a 100% cluster-wide write + partition-cutover blast radius.
   - **Preferred direction for future study:** Keep `meta-core` for low-rate control-plane metadata and use **key-addressed sharded transaction custody** (co-locating each TX's `sql_transactions` + `sql_transaction_participants` rows per shard, matching `transaction-custody.md` Option B + narrow single-partition fast path), after decoupling `releaseControlOwnerFirst`.

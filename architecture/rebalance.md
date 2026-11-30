# Raft, Rebalancing, And Placement

Where data and services live, and how that changes safely: the unified address
format, Raft consensus configuration, the UnifiedRebalancer,
storage-capacity-aware placement, and message-group assignment.

Partitions, message groups, and runtime-service Cells are all placed by the
same rebalancer — a partition is one kind of rebalanced entity, not a special
case. The membership and ownership rows these decisions read are
defined in [control-plane.md](control-plane.md); the readiness states that
gate moves are in [runtime-lifecycle.md](runtime-lifecycle.md);
operator-facing capacity controls are in
[../docs/storage-capacity-operations.md](../docs/storage-capacity-operations.md).

## Address Format

All services use a unified address format:
```
{nodeId}/{entityType}/{entityId}
```

Examples:
- `node-1/partition/partition-nodes-p1-r1`
- `node-2/message-group/mg-1-r2`
- `node-3/wasm-service/my-service-r1`
- `seed-node/lifecycle`

Entity types:
- `partition` - Partition service replicas
- `message-group` - Message group replicas
- `wasm-service` - Legacy WASM replica address vocabulary; no production
  rebalancer currently constructs this entity kind
- `runtime-service` - Placed runtime-service Cells (e.g., PG wire)
- `lifecycle` - Node lifecycle handler

## Raft Consensus

### Configuration
- Heartbeat interval: `CONFIG_KEY.RAFT_HEARTBEAT_INTERVAL_MS`
  (`src/config/config-constants.js`), defaulting to
  `RAFT_ELECTION_TIMING.HEARTBEAT_DEFAULT_MS` (`src/raft/constants.js`)
- Election timeout range:
  `CONFIG_KEY.RAFT_ELECTION_TIMEOUT_MIN_MS` /
  `CONFIG_KEY.RAFT_ELECTION_TIMEOUT_MAX_MS`
  (`src/config/config-constants.js`), defaulting to
  `RAFT_ELECTION_TIMING.ELECTION_MIN_DEFAULT_MS` /
  `RAFT_ELECTION_TIMING.ELECTION_MAX_DEFAULT_MS`
  (`src/raft/constants.js`)
- Replica-index-based jitter uses
  `RAFT_ELECTION_TIMING.JITTER_PER_REPLICA_MS`
  (`src/raft/constants.js`) to prevent election storms
- The native raft-rs core randomizes within `[electionTick, 2 * electionTick)`.
  `describeEffectiveRaftRsTiming` in `src/raft/raft-rs-runtime-tuning.js`
  describes the actual tick-rounded timing; the requested min/max range and
  replica jitter do not guarantee election winner order.

### Leadership
- Single-replica groups become leader immediately
- Multi-replica groups use standard Raft election
- Deferred election start during bootstrap prevents storms
- Learner phase for new replicas joining existing groups

### Log Storage
- Message groups: persistent SQLite consensus store (`RaftRsDurableStore`:
  `_raft_rs_log`, `_raft_rs_hard_state`, `_raft_rs_applied_state`,
  `_raft_rs_snapshot` in `src/raft/raft-rs-durable-store.js`), uncompacted log
- Partitions: persistent SQLite consensus store (`RaftRsDurableStore`:
  `_raft_rs_log`, `_raft_rs_hard_state`, `_raft_rs_applied_state`,
  `_raft_rs_snapshot` in `src/raft/raft-rs-durable-store.js`) alongside user and
  partition metadata tables
- Runtime-service Cells have no service-state Raft log; durable state remains in
  partitioned tables.

### Snapshot Creation
The snapshot protocol exists end to end and is wired into production for
file-backed SQLite partition replicas (`SN1`): checkpoint creation and
validation (`src/raft/snapshot-checkpoint-constants.js`,
`src/raft/snapshot-checkpoint-format.js`,
`src/raft/snapshot-checkpoint-store.js`,
`src/raft/snapshot-application-content.js`), atomic install at the
closed-handle boot boundary (`src/raft/snapshot-install.js`,
`src/raft/snapshot-install-constants.js`),
bulk transfer over a dedicated byte-bounded per-peer channel
(`src/raft/snapshot-transfer.js`, `src/raft/snapshot-transfer-constants.js`,
`src/raft/snapshot-transfer-receiver.js`,
`src/transport/bulk-transfer-channel.js`), compacted-follower catch-up
(`src/raft/snapshot-catchup.js`), and bounded retention with proof-gated
physical `_raft_rs_log` compaction (`src/raft/snapshot-retention.js`,
`src/raft/snapshot-compaction.js`, `src/raft/raft-rs-snapshot-witness.js`).
Partition checkpoints (`SN1`) preserve user tables, partition metadata tables,
`raft_rs_peer_identity`, and `maxCommittedHlc` while compacting `_raft_rs_log`
entries up to the checkpoint boundary. A leader-only checkpoint cadence
(`src/partition/partition-snapshot-cadence.js`) seals a generation, sweeps
retention, and proof-gate-compacts the committed prefix so a lagging or
from-scratch SQLite follower catches up by snapshot install rather than
replaying an unbounded prefix. Message-group logs in `RaftRsDurableStore`
remain uncompacted.

## Rebalancing

### UnifiedRebalancer

The `UnifiedRebalancer` is the single rebalancer implementation for
partitions, message groups, and `runtime_service` Cells. Partition and
message-group instances run on their entity's Raft leader; runtime-service
instances are owned by the `service_definitions` planning leader. The
`wasm_service` enum retains a default policy, but production startup constructs
no rebalancer for it.

Key characteristics:
- **Per-entity rebalancer**: Each partition, message group, or active runtime
  service has its own rebalancer instance
- **Leader-driven**: Entity Raft leaders own partition/message-group decisions;
  the `service_definitions` planning leader owns runtime-service decisions
- **Event-driven**: Emits `nodeStateChange` and `rebalanceNeeded` events for observability
- **Policy-based**: Uses `TablePolicyService` for placement decisions
- **Coordinator delegation**: Delegates operation execution to `RebalanceCoordinator`

### Triggers
- Node join/leave (via CDC events)
- Replica failure
- Policy changes
- Periodic checks

### Budget Coordination
- Cluster-wide budget stored in `config` via
  `REBALANCER_CONFIG_KEY.REBALANCE_BUDGET`
  (`src/rebalancer/rebalancer-constants.js`), defaulting to
  `REBALANCER_DEFAULT.UNIFIED.REBALANCE_BUDGET`
  (`src/rebalancer/rebalancer-constants.js`)
- Before planning moves, queries `replica_operations` via SQL engine for in-flight count
- Proposed moves capped at `max(0, budget - in_flight_count)`
- When budget exceeded, backs off with jitter and retries next cycle
- Critical moves (under-replicated) get `budget * CRITICAL_BUDGET_MULTIPLIER`

### Stabilization
- Range clamps to `REBALANCER_DEFAULT.UNIFIED.MIN_STABILIZATION_MS` and
  `REBALANCER_DEFAULT.UNIFIED.MAX_STABILIZATION_MS`
  (`src/rebalancer/rebalancer-constants.js`)
- Prevents thrashing during cluster changes
- Timer resets on state changes

### Policies
- Target replica count from the entity's policy; the application partition
  creation default is 3 and its configuration admits 1 or an integer at least 3.
  Odd voter counts are efficient for quorum tolerance, not a universal
  validation rule for every entity's desired replica count.
- Placement constraints (spread across nodes)
- Resource thresholds (CPU, memory, disk)

### Move Strategy
- ADD moves execute first to ensure data availability
- Critical REMOVE moves (failed replicas, wrong nodes) execute alongside ADDs
- Non-critical REMOVE moves (spread optimization) deferred until ADDs complete

## Read-Locality Routing (Service↔Data Affinity)

Placement (above) decides *where replicas live*; read-locality routing decides
*which replica a read is sent to*. They are distinct layers — read-locality
needs no placement move.

Read-locality is a **per-service** policy carried by the durable
`service_definitions.read_locality` column (`SERVICE_READ_LOCALITY` in
`src/constants/service.js`):

- `any` — uniform routing over routable replicas (implicit load spreading). The
  default when no policy is set.
- `same_group` — prefer replicas in the reader's own latency group, local node
  first.

At read time, `SqlCore` calls `resolveIssuingServiceReadLocality(queryOptions)`
(`src/query/sql-query-engine-table-routing-methods.js`), which reads the issuing
service's definition from the node-local CDC-fed `SystemTableCache`. No issuing
service, no definition, or `any` yields uniform routing; `same_group` steers
partition-routing candidate selection toward the local latency group
(`src/query/sql-query-engine-select-execution.js`). This is the current
service↔data affinity mechanism.

**Not to be confused with** the *placement*-side data-access affinity scoring
dimension (`calculateDataAffinityScoreDimensions` in
`src/rebalancer/placement-owner-decision.js`). Placement and read routing remain
separate decisions, but both are active: fresh, decaying
`service_partition_access` evidence is aggregated by runtime-service policy into
`dataAffinity.groupWeights`, and production policy sets `preferDataAffinity`
when usable evidence exists. The placement scorer then trades that affinity
gradient against spread, capacity, and incumbent movement cost. Read-locality
routing above still independently selects which data replica serves a read.

## Storage Capacity-Aware Placement

Placement decisions are gated by per-node storage budgets, admission
checks, and reservation accounting. This prevents over-commitment of
node storage during replication, recovery, and split workflows.

### Ownership Map

| Concern | Owner | Notes |
|---------|-------|-------|
| Control-plane readiness classification | `ControlPlaneReadinessService` | Canonical per-node readiness snapshot with `repairEligible` and `serveEligible` stratification; internal topology consumers gate on `repairEligible`, routing/benchmark on `serveEligible` |
| Metadata publication mode | `CDCGroupPropagationService` | Canonical grouped/conservative-fanout/repair-only publication owner |
| Budget resolution/registration | `NodeStorageBudgetService` | Seed/join startup-owned integration |
| Replica size estimation + capacity snapshot | `StorageCapacityAccountingService` | Derives used/reserved/available from metadata |
| Admission decision + reservation API | `StorageAdmissionService` | Single gate for ADD/REPLACE/SPLIT increases; consumes readiness + publication owners |
| Operation lifecycle transitions | `RebalanceCoordinator` | Delegates reservation state changes and routes ADD/REPLACE creation through admission owner |
| Placement planning | `MovePlanner` | Consumes admission/accounting APIs; no duplicate planner |
| Pressure-state behavior | `StoragePressureBehavior` | Gates moves by per-node pressure state |
| Split gating integration | `PartitionSplitMergeManager` | Calls admission owner for feasibility |
| Managed split workflow admission | `ManagedSplitWorkflow` | Persists admission_pending/blocked/deferred outcomes from the admission owner |
| Capacity metrics | `StorageCapacityMetrics` | Collects per-node metrics and admission counters |
| Migration/backfill | `StorageCapacityMigration` | Deterministic backfill for existing nodes |

### Metadata Model

Node budget metadata is stored as extensions to the `nodes` table:
- `storage_budget_bytes` — resolved budget in bytes
- `storage_budget_source` — origin of budget (`absolute`, `ratio`)
- `storage_budget_updated_at` — last budget update timestamp

The `storage_reservations` system table tracks in-flight reservations:
- `reservation_id` — unique identifier
- `operation_id` — associated replica operation
- `node_id` — target node
- `estimated_bytes` — reserved byte count
- `status` — reservation lifecycle state
- `created_at`, `expires_at` — TTL tracking

Capacity snapshots are derived projections (not persisted) computed by
`StorageCapacityAccountingService` from `nodes`, `services`,
`partitions`, and `storage_reservations` cache data.

### Admission Flow

```
Storage-Increasing Operation (ADD/REPLACE/SPLIT)
       │
       ├── ControlPlaneReadinessService projects canonical node readiness
       │
       ├── CDCGroupPropagationService exposes current publication mode
       │
       ▼
StorageAdmissionService.checkAdd/checkReplace/checkSplit
       │
       ├── Consume readiness + publication diagnostics
       │
       ├── Get capacity snapshot from StorageCapacityAccountingService
       │   (reads nodes, services, partitions, storage_reservations)
       │
       ├── Evaluate projected utilization against thresholds
       │   - Normal: allow
       │   - Soft: allow (non-critical with reduced priority)
       │   - Hard: deny non-critical, allow critical with headroom
       │   - Exhausted: deny non-critical, allow critical with headroom
       │
       ├── Apply configured admission policy override
       │
       └── Return structured decision (allow/deny, reason, projected %)

Callers:
- `ManagedSplitWorkflow` persists admission outcomes for split workflows.
- `RebalanceCoordinator.createOperation()` invokes the same owner for ADD and
  REPLACE workflows before operation rows are created.
```

### Pressure States

| State | Threshold | Behavior |
|-------|-----------|----------|
| normal | utilization < soft threshold | All operations allowed |
| soft | soft threshold <= utilization < hard threshold | Critical allowed, non-critical reduced priority |
| hard | hard threshold <= utilization < 100% | Critical with emergency headroom only |
| exhausted | utilization >= 100% | Critical with emergency headroom only |

Thresholds are configurable via `rebalancer.storageSoftPressurePercent`
and `rebalancer.storageHardPressurePercent`.

### Configuration

Node startup keys:
- `node.storageBudgetBytes` — absolute budget in bytes
- `node.storageBudgetRatio` — fraction of physical disk

Rebalancer/storage keys:
- `CONFIG_KEY.REBALANCER_STORAGE_SOFT_PRESSURE_PERCENT`
  (`src/config/config-constants.js`) — soft threshold, default
  `DEFAULT_CONFIG.rebalancer.storageSoftPressurePercent`
- `CONFIG_KEY.REBALANCER_STORAGE_HARD_PRESSURE_PERCENT`
  (`src/config/config-constants.js`) — hard threshold, default
  `DEFAULT_CONFIG.rebalancer.storageHardPressurePercent`
- `CONFIG_KEY.REBALANCER_STORAGE_RESERVATION_TTL_MS`
  (`src/config/config-constants.js`) — reservation expiry TTL, default
  `DEFAULT_CONFIG.rebalancer.storageReservationTtlMs`
- `rebalancer.storageEmergencyHeadroomPercent` — critical-only headroom
- `rebalancer.minimumReplicaBytes` — floor for size estimation
- `rebalancer.splitAmplificationFactor` — split write-amplification multiplier
- `rebalancer.storageAdmissionMode` — `observe` or `enforce`
- `rebalancer.partitionReplicaOverheadBytes` — per-partition replica overhead
- `rebalancer.messageGroupReplicaOverheadBytes` — per-message-group replica overhead
- `rebalancer.serviceReplicaOverheadBytes` — per-service replica overhead

### Storage Capacity Anti-Patterns (Forbidden)

1. No duplicate capacity cache outside `SystemTableCache`.
2. No alternate admission path bypassing `StorageAdmissionService`.
3. No direct reservation management outside `RebalanceCoordinator`.
4. No parallel pressure-state tracking outside `StoragePressureBehavior`.
5. No ad-hoc storage accounting maps or sets in planner or coordinator.
## Message Group Assignment

When a new node joins the cluster, it needs at least one message-group replica
for communication. Every joining node uses `CREATE_SELF_HOSTED`:

### CREATE_SELF_HOSTED Join Strategy

```
New Node joins
     │
     ▼
┌─────────────────────────┐
│ Create new message group│
│ with 3 local replicas   │
└───────────┬─────────────┘
            │
            ▼
┌─────────────────────────┐
│ All 3 replicas on new   │
│ node (initial group)    │
└───────────┬─────────────┘
            │
            ▼
┌─────────────────────────┐
│ UnifiedRebalancer plans │
│ FreshMG ADD/REPLACE/    │
│ REMOVE across nodes     │
└─────────────────────────┘
```

### Retired MOVE_REPLICA Strategy and FreshMG Replication

`MOVE_REPLICA` join assignment was retired and is refused because reusing an
existing message-group replica identity on a joining node's empty store violated
Raft peer-id safety (vote amnesia and duplicate leadership in one term).

Off-seed message-group replication instead uses `UnifiedRebalancer`
fresh-identity `ADD`, `REPLACE`, and `REMOVE` operations (`FreshMG`):
1. A new message-group replica receives a fresh replica and Raft peer identity.
2. The group leader admits the fresh peer as a Raft learner (`ADD_LEARNER`),
   transfers state, and records the committed learner origin.
3. Once the leader proves the learner is caught up in the applied leader term,
   the workflow promotes the learner to a voter (`ADD_NODE`) and records the
   voter stamp before retiring any replaced source replica.

# Control Plane Architecture

The control plane is the layer that decides cluster state — which nodes are
members, which replicas exist where, and what is allowed to serve. This
document covers control-plane predictability rules, system-table ownership and
CDC propagation classes, the node state vocabulary, control-plane services,
and configuration ownership.

Read [overview.md](overview.md) first for the single-path ownership contract
these rules enforce. How the system tables get populated on a fresh node is
[bootstrap.md](bootstrap.md); the placement and rebalancing decisions built on
top of them are [rebalance.md](rebalance.md); service readiness and lifecycle
states are [runtime-lifecycle.md](runtime-lifecycle.md).

## Control-Plane Predictability and Determinism

Control-plane progression (dispatch, rebalance, split) follows a
deterministic owner-key model. Events enqueue work; reconcile
executors drain it one-at-a-time per owner key. Supporting modules
enforce invariants, timeout budgets, failure closure, and migration
exit gates.

### Owner-Key Reconcile Queue

`OwnerKeyReconcileQueue` (`src/workflow/owner-key-reconcile-queue.js`)
is the single progression entry for dispatch, rebalance, and split.

| Rule | Detail |
| --- | --- |
| Enqueue only | Events enqueue owner keys with typed reasons; no inline progression |
| De-duplication | Pending items are merged by owner key; reasons accumulate |
| Single in-flight | At most one reconcile execution per owner key at any time |
| Fence validation | Stale fence tokens are rejected with typed diagnostics |
| Recovery path | Periodic polling enqueues into the same queue; no alternate mutation path |

Single-Path Contract items 4 and 8 reference this queue.

### Membership Publication Drain (Risky Path)

Membership publication moves reconciled active nodes to *published* by draining a
snapshot queue through `reconcileActiveGateMembershipPublication`
(`src/control-plane/membership-publication-active-gate-reconcile.js`). This drain
must retain a wake obligation while any reconciled node remains unpublished
(`missingPublishedCount > 0`). Publication-row readback treats `ABSENT_ROW` as
not published, and owner-locality or epoch-fence deferral returns a typed
retry/wait action instead of proving completion. The invariant is
`publication-drain-deterministic`: while reconciled active nodes remain
unpublished, a drain or wake action must stay enabled. Full failure class,
risky-path analysis, and executable regression guards are contributor-only
verification material rather than part of this conceptual description.

### Convergence and Publication Ownership

An active node progresses through connected, joined, control-plane-writable,
snapshot-covered, and published states. The transitions have explicit owners;
no consumer may infer readiness from elapsed time or from a missing row:

| Transition | Current owner and contract |
| --- | --- |
| Connection and join | Bootstrap and transport owners return typed retryable or terminal outcomes |
| Control-plane participation | `ControlPlaneReadinessService` builds the canonical readiness dimensions |
| Publication planning | `MembershipPublicationCoordinator` selects eligible targets and queues publication work |
| Durable publication | `reconcileActiveGateMembershipPublication` validates owner/epoch fences, drains the queue, and confirms row visibility |
| Projection | Readiness and admin projections expose the durable publication state and typed residual reason |

### Node-Liveness Semantic Projection

`NodeLivenessSemanticProjectionOwner`, hosted by
`ControlPlaneReadinessService`, owns the current meaning of every
time-dependent node fact used by readiness and membership planning. The pure
projection in `src/control-plane/node-liveness-semantic-projection.js` consumes
one numeric `nowMs` from the readiness `TimeSource`; callers do not compare raw
heartbeat, lease, repair, or grace timestamps themselves. Diagnostic ages and
ISO timestamps are rendered only after the semantic projection is decided.

The projection keeps distinct facts distinct. Cluster-member heartbeat
freshness uses 30 seconds, active-node derivation grace uses 60 seconds,
authoritative repair freshness uses 10 seconds, and transport grace uses 15
seconds. Ready-lease validity uses the deadline written in the node row. These
dimensions produce one immutable per-node projection and the minimum future
`nextSemanticChangeAtMs` at which any current verdict can change.

The hosted owner reprojects on relevant cache and transport-owner changes and
uses the readiness service's timeout seam to maintain one coalesced, unref'd
timer for the earliest known transition across all nodes. Passage of time may
therefore rotate a node's semantic generation without a table write. A raw
timestamp write that moves a future deadline but preserves all verdicts does
not rotate that generation. Reads that observe an overdue deadline first
reproject through the same owner, which is the delayed-event-loop backstop.
Shutdown clears the timer and transport subscriptions.

`active-node-projection.js` remains a membership-policy consumer. It consumes
the owned liveness projections supplied by readiness planning and does not own
liveness thresholds or timers. The planning snapshot owner may consume the
per-node liveness identity for invalidation, but it may not reconstruct these
facts from raw rows or schedule their transitions.

Publication deferral uses the active-gate handoff contract. Its next action is
typed as proceed, retry, wait for owner recovery, or stop. A retryable residual
must retain an enabled queue or wake action; a silent no-change return is not a
valid terminal outcome while reconciled active nodes remain unpublished.
Convergence-critical publication and join work uses the protected pressure
lanes, while background node-state publication remains background work.

Historical diagnoses and rejected hypotheses are intentionally absent from this
current architecture description.

### Invariant Engine

`InvariantEngine` (`src/control-plane/invariant-engine.js`) evaluates
canonical control-plane invariants against a state snapshot.

| Invariant | Severity | Catalog ID |
| --- | --- | --- |
| Leader uniqueness by owner rows | hard | `LEADER_UNIQUENESS` |
| Workflow step monotonicity | hard | `MONOTONIC_STEPS` |
| Claim exclusivity by operation and owner key | hard | `CLAIM_EXCLUSIVITY` |
| No orphan in-flight operations | soft | `ORPHAN_IN_FLIGHT` |
| Single writer for owner-managed `replica_operations` fields | hard | `CONTROL_PLANE_REPLICA_OPERATIONS_SINGLE_WRITER` |
| Acknowledgement before executor-owned phase advance | hard | `CONTROL_PLANE_ACK_BEFORE_ADVANCE` |
| Split resume completeness | hard | `CONTROL_PLANE_SPLIT_RESUME_COMPLETENESS` |
| Readiness dimension correctness | hard | `CONTROL_PLANE_READINESS_DIMENSION_CORRECTNESS` |
| Transaction coordinator required for atomic cut points | hard | `CONTROL_PLANE_TRANSACTION_COORDINATOR_REQUIRED` |

Hard breaches fail deterministic test gates. Diagnostics bundles also emit
catalog-shaped artifact records so the same failures can surface in harness
reports. Invariant definitions live in `src/invariants/invariant-catalog.js`.

### Failure Class Registry

`FailureClassRegistry` (`src/control-plane/failure-class-registry.js`)
maps harness-discovered failures to deterministic test IDs.

Closure policy:

1. A failure class is `open` until a deterministic reproduction
   exists below full harness scale.
2. Each closed class requires a deterministic repro test, an
   owner-path regression, and an invariant assertion.
3. Harness reruns are confirmation artifacts, not sole closure
   evidence.

### Forbidden Patterns

1. Running long progression logic inline from event handlers.
2. Multiple reconcile executions in flight for the same owner key.
3. Mixing cache and SQL fallback in one semantic decision path.
4. Starting nested operations with fresh timeout budgets instead
   of deriving from remaining budget.
5. Closing harness-discovered failures without a deterministic
   reproduction test.
6. Maintaining dual progression paths for one semantic concern.

## System Tables

### CDC Propagation Classification

A system table is CDC-propagated when every node must hold an up-to-date
copy in its local `SystemTableCache` for routing, placement, rebalancing,
or topology decisions. A table MUST be propagated when any rule applies:

1. **MEMBERSHIP** — describes which nodes, partitions, message groups, or
   replicated services exist and where they live.
2. **ROUTING** — consulted during query routing, leader discovery, or
   endpoint resolution.
3. **PLACEMENT** — read by the rebalancer, move planner, or admission
   service to decide replica placement.
4. **CLUSTER CONFIG** — carries cluster-wide configuration (epoch, budgets,
   feature flags) that every node must observe.
5. **TOPOLOGY** — defines network topology, latency groups, or inter-group
   measurements used for CDC fanout or routing.

A table MUST NOT be propagated when ALL of the following hold:

- It is high-cardinality or high-write-rate.
- It is scoped to a specific service, session, or execution context
  rather than cluster-wide topology.
- It can be queried on demand from its owning partition without affecting
  routing, placement, or cluster-health decisions.

Any new system table MUST be classified in `CDC_PROPAGATED_TABLES` or
`CDC_NON_PROPAGATED_TABLES`, derived from `src/cache/cdc-table-policy.js` and
re-exported by `src/cache/cache-constants.js`. Tables
not in `CDC_PROPAGATED_TABLES` are excluded from cache hydration
snapshots and CDC subscriptions by default.

### CDC-Propagated Tables (cached on every node)

| Table | Purpose | Primary Key | Propagation Rule |
|-------|---------|-------------|------------------|
| `nodes` | Node registry and state | `node_id` | MEMBERSHIP |
| `partitions` | Partition key ranges and replica counts | `partition_id` | MEMBERSHIP |
| `services` | Replica locations and Raft roles | `service_id` | MEMBERSHIP, ROUTING |
| `tables` | Table schemas and policies | `table_id` | MEMBERSHIP |
| `schema_migrations` | Durable schema migration workflow state | `migration_id` | CLUSTER CONFIG |
| `message_groups` | Message group membership | `group_id` | MEMBERSHIP |
| `indices` | Secondary index definitions | `index_id` | MEMBERSHIP |
| `config` | Cluster-wide configuration (epoch, budgets) | `config_key` | CLUSTER CONFIG |
| `replica_operations` | In-flight rebalancing operations | `operation_id` | PLACEMENT |
| `node_endpoints` | Node transport endpoints | `endpoint_id` | ROUTING |
| `service_definitions` | Service runtime definitions | `service_id` | ROUTING |
| `service_instances` | Bound service-instance identity and projection wakes | `service_id` | ROUTING |
| `service_bindings` | Immutable Binding generations and reconciliation wakes | `binding_version_id` | ROUTING |
| `service_endpoints` | Replicated service endpoints | `endpoint_id` | ROUTING |
| `debug_sessions` | Distributed debug trace session state | `session_id` | CLUSTER CONFIG |
| `storage_reservations` | In-flight storage reservations | `reservation_id` | PLACEMENT |
| `control_plane_publications` | Membership/publication owner records | `publication_id` | MEMBERSHIP |
| `latency_groups` | Latency group assignments | `group_id` | TOPOLOGY |
| `inter_group_latencies` | Inter-group RTT measurements | `latency_edge_id` | TOPOLOGY |
| `service_partition_access` | Bounded observed service/data access | `access_id` | PLACEMENT |
| `call_activation_leases` | Temporary call-host placement requirements | `lease_id` | PLACEMENT |

#### Convergence mechanism and boundary

For the same retained event set, an origin write HLC carried on CDC `data`
drives an HLC-LWW compare (deterministic
under equal-`updated_at` ties and cross-leader clock skew), DELETE tombstones fence
a reordered DELETE-before-INSERT from resurrecting a row, and an authoritative
catch-up anti-entropy sweep removes any row a genuinely-lost DELETE left behind.
The sweep runs on authoritative catch-up and owned repair paths; a periodic
owner-rate-limited sweep for stable nodes is not implemented. A dropped event
therefore does not have an unconditional bounded repair interval merely because
row merging is order-insensitive. Tombstone retention is also bounded by TTL and
size. See
[CDC apply convergence semantics](runtime-components.md#cdc-apply-convergence-semantics-order-insensitive).

#### `services` Row Ownership Matrix

`services` is a shared control-plane table. Ownership is split by field subset
and must remain single-path:

| Field subset | Owner | Mutation rule |
|-------------|-------|---------------|
| Identity: `service_id`, `service_type`, `node_id`, `partition_id`, `group_id`, `replica_id`, `address`, `created_at` | Canonical service-row creation owner for that service kind | Written on initial row creation only; later code must not recreate or replace these fields ad hoc |
| Lifecycle: `status`, `state_entered_at`, `previous_state`, `trigger_reason`, `error_message`, `updated_at` | `ReplicaStateMachine` for partition replicas; corresponding canonical lifecycle owner for other service kinds | Updated through the lifecycle owner only |
| Raft metadata: `raft_role` | `PartitionService` / `MessageGroupService` role persistence path | Written independently of lifecycle state; no other component may shadow or rewrite it |
| Rowless partition-storage cleanup: `service_type = partition_cleanup`, `status = cleanup_owned`, `cleanup_token` | `ReplicaCleanupTombstoneOwner` | Acquired by INSERT on an absent key, or by exact-generation UPDATE from `REMOVING`; retained until every owned DB/WAL/SHM/journal artifact is positively absent; released by exact-token DELETE |

Hard rules:

1. Initial row creation and later lifecycle transitions are separate operations.
2. Missing `services` rows must be handled by the canonical creation owner, not
   by a status updater.
3. `INSERT OR REPLACE` is not allowed for steady-state lifecycle updates.
4. Cache rows may be observed for routing or diagnostics, but must not be used
   to reconstruct owner-managed fields for writes.
5. All `services` creators use INSERT-only admission. A non-applied or
   acknowledgement-lost INSERT is resolved by an owner-RPC/leader-required
   point read: the exact live row is idempotent success, a cleanup marker is
   typed `CLEANUP_IN_PROGRESS`, a conflicting live row is a conflict, and an
   unavailable answer is a retryable defer.
6. Cleanup markers are bounded non-lifecycle owner rows. They are excluded from
   hydration as replicas, routing, placement counts, readiness, and runtime
   construction. Marker takeover nulls live-only replica fields.
7. Physical storage deletion accepts only a freshly revalidated exact cleanup
   token. REMOVING status alone, generic row absence, or another token never
   authorizes unlinking.
8. For partition replicas, identity-owner `created_at` is the durable live-row
   incarnation. Every canonical partition SERVICES creator shares one
   process-lifetime monotonic mint; the data-directory guard excludes another
   writer process, and process-local registration-evidence brands do not
   survive restart. Therefore an admissible old evidence object cannot observe
   a recreated same-ID row with its former incarnation value. Lifecycle owners
   fence on this immutable value and never rewrite it.

### Non-Propagated Tables (queryable from owning partition only)

| Table | Purpose | Primary Key | Exclusion Reason |
|-------|---------|-------------|------------------|
| `logs` | System logs | `log_id` | High cardinality, append-only |
| `contexts` | Function execution contexts | `context_id` | Per-execution, transient |
| `code` | Stored functions/procedures | `function_id` | Query on demand |
| `live_queries` | Active live query subscriptions | `query_id` | Per-session |
| `service_timers` | WASM persistent timers | `timer_id` | Service-scoped |
| `module_manifests` | WASM module metadata | composite (`namespace`, `name`, `version`) | Query on demand |
| `package_registry_mappings` | Namespace registry mappings | `namespace` | Query on demand |
| `package_registry_overrides` | Per-package source overrides | composite (`namespace`, `name`) | Query on demand |
| `module_dependency_locks` | Immutable dependency locks | `lock_id` | Query on demand |
| `wasm_operations` | Async operation journal | `operation_id` | Transient workflow state |
| `schema_migration_partitions` | Per-partition schema migration progress | composite (`migration_id`, `partition_id`) | High-write workflow progress, owner-local |
| `schema_operations` | Durable schema provisioning jobs | `job_id` | Owner workflow state |
| `sql_transactions` | Transaction coordinator custody | `transaction_id` | Transaction-scoped |
| `sql_transaction_participants` | Participant progress hints | `participant_id` | Transaction-scoped |
| `sql_write_operations` | SQL write operation custody | `operation_id` | Operation-scoped |
| `service_packages` | Immutable installed manifests | `package_id` | Query on demand |
| `service_revisions` | Immutable package/config revisions | `revision_id` | Query on demand |
| `service_installations` | Installation intent and status | `installation_id` | Query on demand |
| `service_install_failures` | Installation failure facts | `failure_id` | Query on demand |
| `call_cell_reduce_slots` | Call reduction coordination | `invocation_id` | Invocation-scoped |
| `call_cell_reduce_results` | Published call results | `result_id` | Invocation-scoped |
| `artifact_payloads` | Sealed artifact payload metadata | `payload_digest` | Artifact-scoped |
| `artifact_payload_chunks` | Bounded artifact bytes | composite (`payload_digest`, `chunk_number`) | Artifact-scoped |
| `debug_breakpoints` | Debug breakpoint state | `breakpoint_id` | Transient |
| `debug_snapshots` | Debug snapshot state | `snapshot_id` | Transient |

### Schema Migration Workflow Ownership

Schema migration execution is explicitly single-owner:

1. `MigrationCoordinator` is the sole lifecycle owner for
   `schema_migrations` and `schema_migration_partitions`.
   It creates rows, advances stages, persists retry/cursor/error state,
   and performs cancellation/rollback transitions.
2. `PartitionService` owns local partition-side ALTER execution only.
   It applies migration ALTER SQL through the partition Raft log and
   does not mutate migration lifecycle rows directly.
3. `SQLQueryEngine` (`SqlCore`) owns SQL routing into the migration
   entrypoint (`MigrationPipeline`) and exposes migration observability
   through normal SELECT query paths.
4. Stage progression is monotonic through
   `pending -> dual_write -> dual_write_complete -> backfill ->
   backfill_complete -> cutover_pending -> completed`, with terminal escape
   states for `failed` and `cancelled` (via `cancelling`).
5. Cutover is atomic: `MigrationCoordinator` composes
   `DistributedTransactionCoordinator` to commit `tables.schema_definition`
   and per-partition completion updates in one transaction.
6. Recovery is startup-owned: `recoverMigrations()` is invoked on startup and
   on leader-election recovery paths to resume non-terminal migrations.
7. CDC visibility split is strict: `schema_migrations` is cluster-propagated
   in `SystemTableCache`; `schema_migration_partitions` remains owner-local and
   queryable from its owning partition.

## Node State Vocabulary

All node states use the unified `NODE_STATE` enum from `src/constants/node-state.js`. There is no separate `NODE_STATUS` or node-specific `STATE` enum.

| State | Meaning |
|-------|---------|
| INITIALIZING | Node starting up, pre-bootstrap |
| STARTING | Seed node bootstrap in progress |
| CONNECTING | Establishing connections |
| DISCOVERING | Discovering cluster topology |
| JOINING | Joining node bootstrap in progress |
| SYNCING | Synchronizing node state |
| READY | Node ready to serve queries |
| ACTIVE | Node fully operational |
| SUSPECTED | Heartbeat delayed, under suspicion |
| FAILED | Confirmed failure |
| RECOVERING | Recovery detected, health checks in progress |
| DRAINING | Graceful shutdown, draining traffic |
| SHUTTING_DOWN | Shutdown in progress |
| STOPPED | Fully stopped |

The general `STATE` enum (`src/constants/states.js`) carries connection-state
values `CONNECTED`, `DISCONNECTED`, `READY`, and the general `NORMAL` value;
node lifecycle status remains owned by `NODE_STATE`.

`NodeRegistrationOwner` acquires a node's canonical `JOINING` row together
with its `boot_incarnation`. `HeartbeatService` only observes and level-triggers
publication. Local heartbeat ingress and routed `ReplicaDispatchService`
ingress both delegate to `NodeLifecyclePublication`
(`src/control-plane/node-lifecycle-publication.js`), the semantic owner of
durable CONNECTED liveness and READY promotion. Its mutation is an exact CAS over node id,
boot incarnation, source status/connection, creation identity, and the observed
heartbeat revision. A zero-row or lost outcome is resolved by authoritative
readback; only the exact destination is idempotent success.

### ReplicaStateMachine (Single Replica State Owner)
- Single authority for all replica state tracking
- ReplicaHandler delegates to it (no independent state maps)
- All replica state changes produce exactly one CDC write to the services table
- Owns partition-replica lifecycle persistence in `services`:
  initial row creation for runtime-created replicas and later partial lifecycle
  transitions
- Does not own `raft_role`; Raft-role persistence remains with the replica
  service (`PartitionService` / `MessageGroupService`)

### Control Plane Services

Four focused services each follow a
CREATED -> INITIALIZED -> RUNNING -> STOPPED lifecycle:

- **HeartbeatService** (`src/control-plane/heartbeat-service.js`) — periodic heartbeat updates, consecutive failure tracking
- **LeaseService** (`src/control-plane/lease-service.js`) — lease-based readiness tracking, expired lease sweeping
- **EndpointService** (`src/control-plane/endpoint-service.js`) — endpoint registration and management
- **ReplicaDispatchService** (`src/control-plane/replica-dispatch-service.js`) — replica operation dispatch, message forwarding to leaders

A thin `ControlPlaneService` facade remains for backward compatibility, delegating to these focused services.

### UnifiedRebalancer
- Manages replica placement for partitions, message groups, and
  `runtime_service` Cells
- Does not construct a `wasm_service` rebalancer; that enum and policy remain
  legacy scaffold
- Operates autonomously (no manual placement)
- Uses policies to determine target replica count and placement
- Runtime services (`sys-postgres-wire`) use cluster-global
  `replica_count` semantics (not per-node)
- Stabilization period prevents thrashing
- Cluster-wide rebalance budget limits concurrent moves (stored in
  config table)
- Critical moves (under-replicated from node failure) get elevated
  budget via multiplier
- Reads in-flight operation count via SQL engine before planning
  moves
## Configuration

Configuration is centralized in ConfigurationManager, with sections including:
- `node` - Node identity and addresses
- `raft` - Raft consensus parameters
- `messageGroup` - Message group settings
- `partition` - Partition management
- `logging` - Logging configuration
- `transport` - WebSocket transport settings
- `query` - Query execution settings
- `bootstrap` - Bootstrap process settings

Runtime dynamic configuration wiring is startup-owned and CDC-fed from the
`config` system table:
- `logging.persistMetricsLogs` applies immediately to `LoggingService`.
- `raft.heartbeatIntervalMs`, `raft.electionTimeoutMinMs`,
  `raft.electionTimeoutMaxMs` apply immediately to live `MessageGroupService`
  and `PartitionService` replicas through `applyRaftTimingConfig()`.
- The same raft timing values are written into `ConfigurationManager` so
  replicas created after a dynamic update use the latest timing values.

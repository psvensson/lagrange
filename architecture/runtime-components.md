# Runtime Components

A catalogue of the moving parts on a node: node-local components, replicated
service owners, metadata services, and core runtime service components — what
each owns and how they connect.

Use this as the "who is who" reference when other architecture documents name
a component. The ownership rules the components must respect are in
[overview.md](overview.md) and [control-plane.md](control-plane.md); their
startup and readiness lifecycle is
[runtime-lifecycle.md](runtime-lifecycle.md).

## Component Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              Node                                            │
├─────────────────────────────────────────────────────────────────────────────┤
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────────────────┐  │
│  │   Admin API     │  │  Bootstrap API  │  │      SQL Query Engine       │  │
│  │  (WebSocket)    │  │    (HTTP)       │  │                             │  │
│  └────────┬────────┘  └────────┬────────┘  └──────────────┬──────────────┘  │
│           │                    │                          │                  │
│           ▼                    ▼                          ▼                  │
│  ┌──────────────────────────────────────────────────────────────────────┐   │
│  │                        System Table Cache                             │   │
│  │          (In-memory, CDC plus owned hydration/repair)                 │   │
│  └──────────────────────────────────────────────────────────────────────┘   │
│           │                    │                          │                  │
│           ▼                    ▼                          ▼                  │
│  ┌──────────────────────────────────────────────────────────────────────┐   │
│  │                         Message Router                                │   │
│  │           (WebSocket-based, handles local and remote)                 │   │
│  └──────────────────────────────────────────────────────────────────────┘   │
│           │                    │                          │                  │
│           ▼                    ▼                          ▼                  │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────────────────┐  │
│  │ Message Group   │  │ Message Group   │  │    Partition Services       │  │
│  │ Replica 1       │  │ Replica 2       │  │    (SQLite + Raft)          │  │
│  │ (Raft)          │  │ (Raft)          │  │                             │  │
│  └─────────────────┘  └─────────────────┘  └─────────────────────────────┘  │
│                                            ┌─────────────────────────────┐  │
│                                            │ Runtime-service Cells      │  │
│                                            │ (disposable local state)   │  │
│                                            └─────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────┘
```

Seed bootstrap creates definitions for `sys-wasm-meta`, `sys-admin-meta`, and
`sys-postgres-wire`, all with `replica_count = 0`. A definition does not imply a
running replica. The two meta definitions have no startable lifecycle module in
the current runtime. Their command builders and routing helpers remain internal
substrate; `routeToMetaService` returns routing metadata, not an executed command.

The current admin WebSocket composition translates query/cache messages into
service envelopes and executes them through its default in-process dispatcher
and the SQL engine (`src/admin/admin-websocket-api-base.js`). It does not require
a placed `sys-admin-meta` or `sys-wasm-meta` leader. Public deployment is owned by
the lifecycle SQL path described in [minimal-deployment-surface.md](minimal-deployment-surface.md).
PostgreSQL wire has a working runtime module, but an operator must explicitly
activate its desired replicas. Activated runtime services select their driver
through `service_definitions.runtime_kind` and the shared lifecycle owner.

## Key Components

### AdminWebSocketAPI
- Node-local compatibility adapter for administrative SQL/cache operations
- WebSocket endpoint: `/api/admin/stream`
- HTTP landing and test admin endpoints:
  - `/` and `/ui/tests` for operator dashboard
  - `/api/admin/tests` and `/api/admin/test-runs*` for test administration
  - `/ui/playback-viewer` and `/ui/test-output/*` for run artifact access
- Default listening port: REST + 1 (`8081` for the default REST port)
- `ADMIN_WS_PORT` / `admin.websocketPort` may override the derived default
- Live run output stream uses SSE endpoint:
  `/api/admin/test-runs/:runId/stream`
- Test-run process orchestration and saved-run indexing is owned by
  `AdminTestRunService` (`src/admin/admin-test-run-service.js`)
- Standalone userland launcher (`scripts/start-test-run-dashboard.js`) starts
  the same HTTP test admin surface without bootstrap/node lifecycle coupling

### Debug Runtime Foundation Ownership
- Debug ingress is exposed on existing admin adapter routes:
  - `/api/admin/debug/sessions*`
  - `/api/admin/debug/snapshots/:snapshotId`
  - `/api/admin/debug/dap/request`
- Required debug ingress headers are:
  - `x-tenant-id`
  - `x-principal`
  - `x-roles`
- `DebugMetadataStore` is the single owner for debug metadata operations:
  - `debug_sessions`
  - `debug_breakpoints`
  - `debug_snapshots`
- Metadata persistence/reads are SQL/CDC-only through
  `SqlCore.executeRequest(SqlRequest)`; direct cache mutation is forbidden.
- `AdminWebSocketAPI` may route DAP envelopes, but DAP request handling is owned
  by the injected debug DAP router backend.
- Distributed stage handoff ownership is handled by `DebugCoordinator` using
  metadata + CDC updates for endpoint transitions.

Debug ownership flow:

```
Client (debug headers)
      │
      ▼
AdminWebSocketAPI debug route adapter
      │
      ├── metadata ops ─► DebugMetadataStore
      │                    │
      │                    ▼
      │              SqlCore.executeRequest(SqlRequest)
      │                    │
      │                    ▼
      │                SQL write/read + CDC propagation
      │
      └── DAP request ─► Debug DAP Router (backend owner)
```

### NodeService (Singleton)
- Administrative component present on every node
- Manages service lifecycle and health monitoring
- Owns the system table cache (singleton per node)

### NodeLifecycleStateMachine
- Unified state machine for all node lifecycle states using NODE_STATE enum
- Supports sub-phases within STARTING (bootstrap) and JOINING states
- Bootstrap sub-phases: INFRASTRUCTURE -> MESSAGE_GROUPS -> PARTITIONS -> REGISTRATION -> CACHE_HYDRATION
- Joining sub-phases: CONTACTING_SEED -> CONNECTING_WEBSOCKET -> CREATING/JOINING_MG -> WAITING_LEADERSHIP -> QUERYING_STATE
- Phase gates can be registered per sub-phase for validation
- Terminal sub-phases auto-advance the parent state

### FailureDetector (Single Instance)
- Single failure detection component
- Reads node state via SQL engine (not direct cache access)
- Writes status changes via CDC (single write per status change)
- Supports adaptive thresholds for flapping nodes
- Detects recovery when failed nodes resume heartbeating

### MessageRouter
- Unified message routing for local and remote communication
- Remote delivery uses WebSocket transport
- Local delivery short-circuits to a registered in-process handler; the
  node's self-WebSocket is a fallback when no local handler is registered
- Address format: `{nodeId}/{entityType}/{entityId}`

### SystemTableCache
- In-memory cache of all system tables
- CDC is the steady-state primary writer; the sanctioned bootstrap, join,
  authoritative-repair, and owner-local seed paths below are explicit
  exceptions
- Provides read-only wrapper for safe access
- Supports cache change listeners for reactive updates

#### CDC apply convergence semantics (order-insensitive)

CDC fan-out is point-in-time delivery with no global ordering. For the same
retained event set, the apply path resolves duplicate and reordered updates
using row order and DELETE tombstones. Lost events require authoritative
catch-up; delivery loss is not repaired by the row merge alone
(`src/cache/system-table-cache-row-merge.js`, `src/cache/system-table-cache.js`):

- **HLC-LWW compare.** `isStaleForExistingRecord` prefers each row's origin write
  HLC (`updated_at_hlc`, carried end-to-end on CDC `data` — see CDCIntegrationService /
  PartitionService) over wall-clock `updated_at`. The HLC is a total causal order
  (physical, logical, nodeId), so equal-millisecond UPDATE ties and cross-leader
  wall-clock skew resolve deterministically and identically on every replica. When a
  row carries no HLC the path falls back to the prior wall-clock comparison.
- **DELETE tombstones.** A DELETE records a per-table tombstone keyed by row key +
  delete HLC. A later-delivered but causally-older write (a reordered DELETE-before-
  INSERT) is fenced and cannot resurrect the row; a genuinely-newer write supersedes
  and clears the tombstone (legitimate re-create). Tombstones are GC'd by a TTL plus a
  per-table size cap.
- **Anti-entropy sweep.** `reconcileAgainstAuthoritativeTruth(snapshot, {evictOlderThanMs})`
  evicts cache-only rows absent from a COMPLETE authoritative row set — the backstop for
  a genuinely-lost DELETE (no tombstone could form). It is wired into the authoritative
  catch-up (see CDCIntegrationService) and runs only against owner-authoritative reads,
  with a race guard that preserves rows newer than the read snapshot.

#### Sanctioned direct applySystemTableChange call sites

The current direct call sites are owned by these paths:

- `src/message-group/cdc-handler.js`: canonical CDC application.
- `src/bootstrap/bootstrap-cache-hydration-applier.js`,
  `src/bootstrap/node-joining-cdc-subscription-and-backfill.js`, and
  `src/bootstrap/phases/query-system-state-phase.js`: bootstrap/join hydration
  and subscription catch-up.
- `src/bootstrap/phases/create-message-group-phase.js`: owner-local service
  registration hydration before fan-out reaches the joining node.
- `src/node/replica-handler-create-status-methods.js` and
  `src/partition/partition-service-metadata-delivery-methods.js`: owner-local
  replica/status cache updates after the corresponding owner decision.
- `src/cdc/cdc-integration-service-cache-visibility-authority.js` and
  `src/control-plane/control-plane-system-table-gateway-cache-reconciliation.js`:
  authoritative repair, committed CDC application, and complete-table
  reconciliation through the mutation gateway.
- `src/cache/system-table-cache-row-preview.js`: applies to a disposable copy
  to preview a row change; it does not mutate the shared node cache.

These paths do not authorize consumers to invent cache mutations. Durable
metadata writes remain SQL/CDC-owned; additional cache application paths need
an explicit owner contract.

### CDCIntegrationService
- Routes all system table writes through SQL
- Bootstrap mode for seed node direct writes (temporary, cleared after registration)
- Normal mode routes through SQL engine to partition leaders
- Generates CDC events that update all node caches
- Single bootstrap writer for system-table mutation
- Runtime CDC event processing is instantiated once via `CDCEventHandler`
- `handleEpochChangeCDC` and `handleNodeStateCDC` delegate to that single runtime handler path
- Epoch propagation is cluster-scoped via `config.current_epoch` and `setEpochManager(...)`
- **Authoritative catch-up + anti-entropy sweep.**
  `hydrateCdcPropagatedTablesFromAuthority` re-reads every CDC-propagated table from
  the authoritative owner path at join/recovery readiness (closing the
  bootstrap-snapshot → fan-out-targetability window). The UPSERT-only catch-up cannot
  remove a row a lost DELETE resurrected, so on an **owner-authoritative** read
  (`source === OWNER_RPC_LANE`) it follows the upsert with
  `applyAuthoritativeCacheSweep`, which deletes cache-only rows absent from that
  complete authoritative set. Local-replica reads (a possibly-lagging follower) never
  drive eviction. No periodic owner-rate-limited sweep for stable nodes is
  implemented.

### PartitionService
- SQLite-backed Raft group for data storage
- Consumes the frozen semantic Raft operation port backed by the vendored
  raft-rs/WASM runtime. There is no production backend selector or fallback
  consensus implementation.
- Generates CDC events on writes; the leader stamps each event's `data` with the
  origin write HLC (`updated_at_hlc`) at generation
  (`src/partition/partition-cdc-generator.js`). The stamp rides `data` unchanged to
  every replica's cache (the envelope-level timestamp is re-minted per receiver and is
  not origin-stable), making the cache LWW compare and tombstone fence skew-immune. It
  is cache-only — the durable-write path filters unknown columns, so it is not persisted.
- Owns participant-side distributed transaction behavior (`BEGIN`,
  `PARTICIPANT_PREPARE`, `PARTICIPANT_DECISION`, and session staged queries) for
  partition-local state (`TX1`)
- Replicates `PARTICIPANT_PREPARE` and bound `PARTICIPANT_DECISION` commands
  through the partition's `raft-rs` group and persists participant transaction
  records in `_participant_transactions` and `_partition_write_generation`
- Replays session staged writes over current committed state for
  read-your-own-writes visibility inside an open transaction
- Enforces partition-write-generation first-committer-wins conflict detection at
  prepare and apply
- Uses coordinator-driven persisted-deadline recovery and bound `ROLLBACK`
  tombstones without autonomous participant hold-timeout release

### MessageGroupService
- Reliable inter-service communication
- 3-replica Raft groups using the raft-rs semantic operation port with durable SQLite consensus state
- Ensures message delivery with retry logic
- Every node has at least one message group replica

### RuntimeDriverRegistry
- Implemented by `src/runtime/runtime-driver-registry.js`
- Single owner mapping `runtime_kind` to runtime driver implementation
- Deterministic lookup; unknown kinds fail closed with typed errors
- No fallback to alternate runtime drivers

### ServiceRuntimeLifecycle
- Implemented by `src/runtime/service-runtime-lifecycle.js`
- Single owner for runtime `prepare/start/stop/health` orchestration
- Coordinates endpoint intent registration through one write path
- Coordinates operation lifecycle transitions through SQL/CDC-owned records
- Shared owner across the kernel-internal provider, `wasm_component`, and
  `oci_container`
- Injects service-scoped query executors into replica contexts during `start()`
  so service Cells can query tables through the standard SQL execution path.
  The query executor factory is owned by `SQLQueryEngine` and wired via
  `setQueryExecutorFactory()`. This is the single injection point for
  service-to-table query access — no driver or lifecycle module may create
  its own query path.

### Runtime Drivers
- Kernel-internal driver:
  runs first-party handlers in replicated runtime execution
- `Wasm_Component_Driver`:
  runs WASM component/module workloads with existing policy checks
- `OCI_Container_Driver`:
  validates digest-pinned OCI descriptors and supports the in-memory lifecycle
  scaffold when `oci_container_enabled` is enabled; real container activation
  is not implemented

### WasmServiceReplica and WasmServiceLifecycle
- `WasmServiceReplica` (`src/wasm-service/wasm-service-replica.js`) and
  `WasmServiceLifecycle` (`src/wasm-service/wasm-service-lifecycle.js`) run on
  the `raft-rs` operation port for bound WASM service-instance creation and
  consensus lifecycle (`entityType = WASM_SERVICE`, composing `SessionKVStore`,
  `SafetyInterval`, `TimerManager`, and `WasmExecutor`).
- Public HTTP request Bindings and distributed call Bindings execute as
  stateless per-request Cells through `WasmComponentDriver`
  (`src/runtime/wasm-component-driver.js`) and `WasiComponentCellRuntime`
  (`src/runtime/wasi-component-cell-runtime.js`); durable application state
  remains in partitioned tables.

### WasmMetaService (`sys-wasm-meta`)
- Built-in definition for WASM entity management, shipped with zero replicas
- Provisioned during seed bootstrap via `createWasmMetaDefinition`
  (`src/wasm-service/meta-service-factory.js`)
- Lifecycle helper functions in
  (`src/wasm-service/meta-service-lifecycle.js`)
- Routing metadata and availability via `routeToMetaService` and
  `checkMetaServiceAvailability`
  (`src/wasm-service/meta-service-router.js`)
- Module/operation builders (`src/wasm-service/meta-command-handlers.js`):
  `handlePublishModule`, `handleGetModule`, `handleListModules`,
  `handleGetOperation`, and `handleListOperations`. These builders are internal
  substrate; their existence does not establish a running meta-service endpoint.
- Validation pipeline (`src/wasm-service/meta-validation-pipeline.js`)
  reuses existing validators without duplication
- Write executor (`src/wasm-service/meta-write-executor.js`) routes all
  mutations through SQL/CDC ownership paths
- Operation lifecycle (`src/wasm-service/operation-lifecycle.js`) persists
  async workflow state in `wasm_operations` table
- Operation stream (`src/wasm-service/operation-stream.js`) publishes
  status updates for async command tracking
- Returns operation IDs for async workflows; no direct partition mutation
  path outside bootstrap exception rules

### AdminMetaService (`sys-admin-meta`)
- Built-in definition for generalized admin control surfaces, shipped with zero
  replicas alongside `sys-wasm-meta`
- Command handlers (`src/admin/admin-meta-command-handlers.js`):
  `executeQuery`, `getCacheDump`, `getNodeStatus`, `listServices`, `listNodes`,
  `listPartitions`, `listLatencyGroups`, and `listInterGroupLatencies`. These
  validate intent and return SQL or table descriptors for their caller.
- `delegateToWasmMeta` (`src/admin/admin-meta-delegator.js`) returns routing
  metadata for the `WASM_META_ACTION` set: `publishModule`, `getModule`,
  `listModules`, `getOperation`, and `streamOperations`
- Endpoint records built by `buildMetaServiceEndpoints`
  (`src/admin/admin-meta-endpoint-builder.js`)
- Adapter helpers live in `src/admin/admin-api-adapter.js`; the live WebSocket
  query/cache path uses `AdminWebSocketAPI`'s local service dispatcher
- Deprecation warnings for direct mutation paths use
  `src/admin/admin-deprecation.js`
- Mutation guard (`src/admin/admin-mutation-guard.js`) rejects
  bypass attempts in `reject` mode
- Preserves single-path mutation ownership in service handlers

### PostgresWireService (`sys-postgres-wire`)
- Built-in placed runtime service for PostgreSQL wire protocol
  ingress (`META_SERVICE_ID.POSTGRES_WIRE = 'sys-postgres-wire'`)
- Its definition is seeded by `createPostgresWireDefinition` with zero replicas;
  the operator activates it explicitly. The shipped runtime configuration is
  loopback host `127.0.0.1`, `authMode = trust`, and `tlsMode = disable`
- `service_type = runtime_service`, with runtime selection owned by
  `SQL_ENGINE_RUNTIME_KIND`, and `runtime_ref = postgres-wire-runtime`
  (`META_SERVICE_RUNTIME_REF.POSTGRES_WIRE`)
- Cluster-global `replica_count` semantics: the rebalancer treats
  the service as a single entity with a target replica count spread
  across nodes (not per-node)
- Placement managed by `UnifiedRebalancer` with entity type
  `REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE`
- Replica operations (`ADD/REMOVE/REPLACE`) execute through
  `RuntimeServiceHandler` via `ServiceLifecycleManager`
- Endpoint publication: each replica writes a `service_endpoints`
  row with `protocol = postgresql`
  (`WASM_SERVICE_PROTOCOL.POSTGRESQL`) for client discovery

Key components:
- `PostgresWireRuntimeModule` — native runtime module implementing
  `prepare/start/stop/health`; `start()` binds TCP listener and
  returns endpoint intent
- `PgWireProtocolHandler` — wire protocol message handling
  (startup, auth handshake, simple/extended query protocol)
- `PgWireSession` — per-connection session state and lifecycle
- `PgWireAuthHandler` — authentication and tenant/principal context
  mapping for authorization before query execution
- `PgwirePortAllocator` — port allocation with fixed-port and
  dynamic-range modes; bind conflicts produce typed errors
- `PgWireStartupSafetyGate` — ensures control-plane readiness
  before PG wire startup; prevents bootstrap/join deadlocks on
  PG wire failure
- `PgWireCutoverGuard` — listener-uniqueness verification; rejects any
  standalone listener startup path outside the runtime service

Ownership rules:
- No standalone PG wire TCP listener path exists. The replicated
  runtime-service path is the only listener owner.
- Session state is replica-local by design. Horizontal scaling
  works through endpoint discovery and client reconnect.
- All metadata writes flow through SQL/CDC; the runtime module
  does not write system tables directly.

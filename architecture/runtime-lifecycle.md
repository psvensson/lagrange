# Runtime Lifecycle Architecture

How services start, become ready, and are owned over their lifetime: readiness
classification, the unified service lifecycle owners, ownership consolidation
traceability, runtime descriptors, and observability contracts.

Lifecycle sits between bootstrap and steady state: a node arrives via
[bootstrap.md](bootstrap.md), its services are managed by the owners described
here, and the resulting readiness states feed the placement decisions in
[rebalance.md](rebalance.md) and the control-plane rows in
[control-plane.md](control-plane.md). The components being lifecycle-managed
are catalogued in [runtime-components.md](runtime-components.md).

## Lifecycle Readiness Classification

The lifecycle vocabulary distinguishes potentially load-ready and non-ready
states. These labels alone do not grant traffic: serving also consumes the
committed readiness contract, live lease, and applicable replica/leader checks
in [readiness-and-owner-contracts.md](readiness-and-owner-contracts.md).

1. Node lifecycle states `ready` and `active` are load-ready.
2. Node lifecycle states `initializing`, `starting`, `connecting`,
   `discovering`, `joining`, `syncing`, `suspected`, `failed`,
   `recovering`, `draining`, and `shutting_down` are repair-only or otherwise
   non-ready.
3. Replica raft roles `leader` and `follower` are load-ready.
4. Replica raft roles `candidate` and `learner` are repair-only or otherwise
   non-ready.
5. Replica lifecycle state-machine state `active` is load-ready.
6. Replica lifecycle state-machine states `pending`, `creating`, `syncing`,
   `removing`, and `failed` are repair-only; `removed` is terminal and
   non-serving.
## Unified Service Lifecycle Owners

Current owner map for service lifecycle:

1. `ServiceLifecycleManager` is the only owner of create/start/stop/restart
   for all service kinds (`partition`, `message_group`, `runtime_service`).
2. `ServiceReconciler` is the only owner of desired-vs-actual convergence and
   emits lifecycle actions only through `ServiceLifecycleManager`.
3. `ServiceDispatcher` is the only canonical dispatch path for
   `Service_Message` envelopes after ingress adapter translation.
4. `AdminWebSocketAPI` remains an ingress adapter and first translates
   dispatchable messages into canonical `Service_Message` envelopes.
5. `ServiceTypeAdapter` implementations are execution adapters only and do not
   own metadata writes.

Required observability dimensions across lifecycle, reconciliation, and
dispatch logs:

1. `serviceId`
2. `serviceType`
3. `runtimeKind`
4. `operationId`
5. `nodeId`

Unified diagnostics surface:

1. `GET /api/admin/diagnostics/services` exposes reconciler decision history
   and lifecycle adapter selection/metrics snapshots.
2. `GET /api/admin/diagnostics/cdc` exposes node-local CDC subscription
   readiness, backlog, and authoritative-fallback telemetry.
3. `GET /api/admin/diagnostics/partitions` exposes canonical partition leader
   identity, replica-role consistency, voter counts, and replica-operation
   liveness.
4. `GET /api/admin/diagnostics/sql` exposes node-local SQL execution telemetry
   such as coordinator fanout metrics, provision-target diagnostics, and split
   evaluation owner diagnostics.
5. `GET /api/admin/diagnostics/transactions` exposes node-local
   transaction-path telemetry from memory: session-lane operations, COMMIT and
   ROLLBACK sub-phases, participant requests and metadata persistence by
   purpose, plus rings of the last 512 completed transactions and the last 128
   completed without a sample (restored from rows), each joined with its
   participant requests from the executor's 16384-record ring (the `delivery`
   section reports that ring's `capacity`, `retainedCount` and `droppedCount`).
   The whole serialized answer never exceeds 8 MiB
   (`TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES`): identifiers longer than 256 UTF-8
   bytes are truncated (`truncated: true`, `truncatedBytes`), joined
   `participantRequests` on without-sample entries and on a page's first sample
   truncate with `state: "truncated"` and `droppedCount` when they would cross
   the bound, further samples page, and a reader continues from
   `samples.nextSinceSequence` while `samples.moreFollows`. A cursor above 0
   names its window (`bootIncarnation`, `telemetryEpoch`); a malformed cursor
   answers 400 and one not issued by this window 409 with its reason
   (`OTHER_BOOT_INCARNATION`, `OTHER_TELEMETRY_EPOCH`, `AHEAD_OF_RING`).
   Building and serializing a full answer blocks the node's main thread for 25
   to 57 ms. It counts no open or in-doubt transactions; node-level metadata
   persistence and readbacks count only transactions the coordinator holds. See
   [Admin API Reference](../docs/admin-api-reference.md#transaction-path-telemetry).

Unified lifecycle anti-patterns (forbidden):

1. Direct startup of partition/message-group replicas from bootstrap/join phase
   entrypoints (`phaseMessageGroups`, `phasePartitions`,
   `phaseCreateSelfHostedMessageGroup`, `phaseJoinExistingMessageGroup`).
2. Branching admin ingress behavior on "dispatcher path vs local path" before
   canonical envelope translation.
3. Parallel reconciliation loops outside `ServiceReconciler`.
4. Feature flags or fallback branches that preserve alternate lifecycle
   ownership paths.

### Startup Adapters and Steady-State Owners

`BootstrapService` and `NodeJoiningService` remain startup adapters only.
They provision transport, hydrate cache state, subscribe to CDC, and hand work
to the steady-state owners. They do not retain a parallel ownership path for
lifecycle, placement, or readiness after startup handoff.

Mandatory owner boundaries:

1. `ServiceLifecycleManager` is the only owner of replica create/start/stop/
  restart operations.
2. `ServiceReconciler` is the only owner of desired-vs-actual convergence for
  partition, message-group, and runtime service placement.
3. `BootstrapService` and `NodeJoiningService` may request startup-time
  convergence through those owners, but may not directly keep runtime-only
  helper seams once continuity coverage exists.
4. Phase labels in startup flows are progress markers for operators and tests,
  not independent ownership domains.
5. Readiness decisions consume canonical owner rows and declared read models;
  startup adapters may surface those decisions but do not redefine them.
6. Transport evidence from `MessageRouter` may repair health assessment when
  cache propagation lags, but it does not replace owner-row authority for
  placement or leader identity.

## Ownership Consolidation (Architecture Traceability)

This table is the canonical current owner map for runtime startup and
steady-state composition.

| Concern | Owner | Runtime boundary |
| --- | --- | --- |
| Message router setup | `MessageRouterSetup` | `BootstrapService`, `NodeJoiningService` |
| CDC setup + upgrade | `CDCIntegrationSetup` | `BootstrapService`, `NodeJoiningService` |
| Replica handler setup | `ReplicaHandlerSetup` | `BootstrapService`, `NodeJoiningService` |
| Control-plane setup | `ControlPlaneSetup` | `BootstrapService`, `NodeJoiningService`; creates `StorageCapacityAccountingService` + `StorageAdmissionService` and injects both into `RebalanceCoordinator` |
| Node storage budget registration | `NodeStorageBudgetService` | `BootstrapService`, `NodeJoiningService` |
| Message-group CDC apply path | `CDCHandler` | `MessageGroupService` |
| System cache key mapping | `SYSTEM_CACHE_KEY_DESCRIPTOR` | `SystemTableCache`, `SQLiteSystemCache` |
| Runtime startup wiring | `createRuntimeStartupWiring` | Startup constructors only |
| Dynamic config hot-reload wiring | `createDynamicConfigStartupWiring` | Entrypoint startup only |
| Runtime driver selection | `RuntimeDriverRegistry` | `ServiceRuntimeLifecycle` |

No-dual-path policy for these concerns is mandatory:

1. No fallback owner creation is allowed at call sites.
2. No parallel key maps are allowed outside the canonical descriptor.
3. No direct runtime setup constructor duplication is allowed outside setup owners.
4. Ownership violations fail fast and must not silently continue.

## Latency Topology Ownership

Latency-aware topology follows the same single-owner contract as core bootstrap
and control-plane workflows.

| Concern | Owner | Runtime boundary |
| --- | --- | --- |
| RTT sampling and inter-group latency writes | `LatencyMeasurementService` | `LatencyTopologySetup` |
| Group assignment and reassignment lifecycle | `LatencyGroupManager` | `LatencyTopologySetup` |
| Representative/coordinator deterministic selection | `GroupSelectionService` | `LatencyTopologySetup` |
| In-memory latency graph/tree derivation | `LatencyTreeService` | `LatencyTopologySetup` |
| Grouped CDC fanout orchestration | `CDCGroupPropagationService` | `LatencyTopologySetup` |
| Final cache-apply CDC owner path | `CDCHandler` via `MessageGroupService.applyCDCEvent` | Message-group runtime |

### Latency Topology Data Flow

1. Authoritative topology metadata lives in system tables only:
   `nodes.latency_group_id`, `latency_groups`, `inter_group_latencies`.
2. `LatencyMeasurementService` and `LatencyGroupManager` persist updates via the
   SQL/CDC ownership path; no direct side caches are introduced.
3. `LatencyTreeService` derives an in-memory routing view from
   `SystemTableCache` and recomputes on topology-table cache changes.
4. `CDCGroupPropagationService` chooses grouped fanout targets from the tree and
   delegates final apply to `MessageGroupService.applyCDCEvent`.
5. Bootstrap and joining flows instantiate/start/stop topology owners through
   `LatencyTopologySetup`; they do not construct topology owners directly.

## Unified Service Runtime

### Current Owner Contract

1. Bootstrap seeds `sys-admin-meta`, `sys-wasm-meta`, and `sys-postgres-wire`
   definitions with zero replicas. The two meta definitions have no startable
   lifecycle modules. Their command builders are internal substrate; the
   default admin WebSocket dispatcher executes query/cache envelopes in-process.
2. Node-local admin ingress defaults to REST + 1 through the shared listener
   port model and accepts the explicit `ADMIN_WS_PORT` override. It remains a
   compatibility adapter rather than a mutation owner.
3. Runtime lifecycle operations are owned by
   `Service_Runtime_Lifecycle` with runtime selection through
   `Runtime_Driver_Registry`.
4. SQL profile services select the kernel-internal provider through
   `SQL_ENGINE_RUNTIME_KIND`.
5. `sys-postgres-wire` is a built-in placed runtime service
   providing PostgreSQL wire protocol ingress after explicit activation. Lifecycle, placement,
   and endpoint ownership follow the unified runtime model. No
   standalone listener path exists.

Runtime descriptors remain explicit in `service_definitions`
(`runtime_kind`, `runtime_ref`, `runtime_config`). Adapter ingress remains
node-local and configuration-driven. Metadata mutation ownership stays with the
SQL/CDC and domain owners, independently of whether an ingress runs in-process.

### Runtime Kinds

| Runtime Kind | Purpose | Status |
|-------------|---------|--------|
| `wasm_component` | Run WASI component workloads with manifest/capability/dependency enforcement | Genuine WASI component execution on the Binding/Cell readiness path (transpile, instantiate, budget and declared-table enforcement); the callback example remains a JavaScript envelope rehearsal, not component execution |
| `oci_container` | Validate digest-pinned OCI container descriptors | Descriptor and in-memory lifecycle scaffold; no real container activation |

The authoritative human-readable support matrix is
[Current Capabilities And Limitations](../docs/current-capabilities-and-limitations.md).
The sections below describe the implemented owner model. The capability matrix
is authoritative for whether a runtime has a real activation provider.

## Canonical Owner Rows vs Read Models

Runtime metadata must separate canonical ownership from supporting replica
detail.

| Concern | Canonical owner row | Supporting read model |
| --- | --- | --- |
| Partition leader identity | `partitions.leader_node_id` | `services.raft_role`, `services.address`, `services.status` |
| Message-group leader identity | `message_groups.leader_node_id` | `services.raft_role`, `services.address`, `services.status` |
| Replica role and availability | `services` | Control snapshots, readiness views, CLI tables |

Required read order:

1. Read the owner row first for canonical leader identity.
2. Read replica rows second for supporting detail.
3. Report disagreements explicitly as inconsistency diagnostics.
4. Never rebuild canonical leader truth from `services` row iteration order.

### Control-Plane Decision Read-Model Contract

Each control-plane decision path declares exactly one read-model source.
Mixed cache/SQL fallback within a single semantic decision is forbidden.
The implementation registry lives in `src/control-plane/read-model-contract.js`;
required decision authority is defined by
[Runtime Contracts](runtime-contracts.md#cache-and-read-models). A stale registry
entry does not authorize cache-based gating or establish completed conformance.

| Source | Usage |
| --- | --- |
| `SYSTEM_TABLE_CACHE` | CDC-propagated presentation, diagnostics, discovery and reconciliation triggers; no grants |
| `AUTHORITATIVE_SQL` | Committed owner facts for admission, promotion, serving eligibility, writes and deduplication |
| `RECOVERY_SQL` | Explicit recovery sweeps with typed reason codes |
| `DIAGNOSTICS_SQL` | Reconciliation and diagnostics with typed reason codes |

Decision methods are annotated with `@readModel` JSDoc tags referencing
the declared source from `CONTROL_PLANE_DECISION_READ_MODEL`.

### Cache Observation Boundary

Topology workflows treat cache visibility as observation only, not proof of
executor completion.

1. Executor-owned phase completion requires authoritative owner commit plus
   explicit acknowledgement where the semantic boundary is participant-owned.
2. Cache divergence is emitted as a typed diagnostic event and may feed
   invariant artifacts, but it does not authorize direct mutation fallback.
3. Recovery from divergence re-enters the same owner-key reconcile queue used
   by normal progression.
## Extension Path for New Raft-Backed Runtime Services

Any new raft-backed runtime service must extend the shared lifecycle and
metadata ownership path instead of copying existing service logic.

Required implementation sequence:

1. Define the group-owner row and the exact field subset it owns.
2. Define the per-replica `services` row shape and keep replica-only fields in
   that row.
3. Route leader/follower/candidate and leader-change behavior through the
   shared `raft-rs` operation-port lifecycle path (`PartitionService`,
   `MessageGroupService`, and `WasmServiceReplica` manage their `raft-rs`
   operation-port lifecycle directly through the shared lifecycle binder).
4. Route role persistence and owner-row leader persistence through the shared
   authoritative row mutation helper.
5. Expose canonical diagnostics so control snapshots read the owner row first
   and attach replica-role detail separately.
6. Add owner-path regressions proving:
   - leader-change demotion works without a separate follower event
   - owner-row mutation uses the shared helper
   - owner rows outrank replica rows in diagnostics

Forbidden implementation patterns:

1. Service-local raft event wiring that duplicates shared lifecycle semantics.
2. Service-local retry or cache-gap loops for owner-row mutations.
3. Canonical leader derivation from `services.raft_role = leader` rows.
4. Silent fallback from owner rows to replica rows when owner data is present.

### Runtime Descriptor Model (`service_definitions`)

Runtime-aware service rows use:
1. `runtime_kind` - execution type selector
2. `runtime_ref` - artifact identity (module/handler id or image digest ref)
3. `runtime_config` - runtime-specific JSON configuration

Compatibility WASM-centric fields remain readable, but runtime selection and
lifecycle ownership follow the unified runtime model above.

### Runtime Control Flow

Public lifecycle SQL reaches the catalog, Binding, and access-policy owners
through authenticated PostgreSQL wire. Binding reconciliation derives desired
runtime state; the runtime-service rebalancer places actuals; and
`ServiceRuntimeLifecycle` selects a driver through `RuntimeDriverRegistry`.
The current runtime drivers are the kernel-internal provider,
`WasmComponentDriver`, and the scaffold-only OCI driver.

The lifecycle owns SQL/CDC metadata and operation-journal transitions. During
`start()`, it obtains a service-scoped executor from the factory wired by
`SQLQueryEngine` and injects `replicaContext.queryExecutor` plus the canonical
SQL-request executor. Service Cells use that standard query path. The admin
query/cache compatibility ingress has its own local service dispatcher; there
is no placed meta-service hop in the default composition.

### Runtime Anti-Patterns (Forbidden)

1. Parallel lifecycle systems by runtime kind.
2. Runtime fallback driver selection.
3. Node-local adapter mutation ownership.
4. Driver direct writes to system metadata bypassing SQL/CDC.
5. Schema/model command drift for `service_definitions`.
6. Unlabeled active-vs-target documentation claims.
7. Marking closure tasks complete without production-path evidence.
8. Standalone PG wire TCP listener outside the replicated service
   path (`sys-postgres-wire` is the only PG wire listener owner).
9. Service Cells creating their own query routing, partition
   resolution, or SQL execution path instead of using the injected
   `replicaContext.queryExecutor` from `ServiceRuntimeLifecycle`.

### Runtime Ownership Invariants

The unified runtime model has one steady-state posture:

1. Node-local admin and internal WASM entrypoints are adapters. They consume
   domain owners and the SQL/CDC write path without owning a separate mutation
   algorithm. The default admin query/cache dispatcher is in-process; seeded
   meta-service definitions are not evidence of placed handlers.
2. Direct node-local mutation ownership paths are not reachable after
   initialization.
3. Rollback, if required, happens by reverting the deployment or branch to a
   prior implementation, not by restoring a live fallback path in the same
   runtime.

### Related Runtime Closure Docs

1. `docs/admin-api-reference.md`
2. `docs/wasm-services-user-guide.md`

## Bound WASM Service Replicas and Stateless Component Cells

`WasmServiceReplica` (`src/wasm-service/wasm-service-replica.js`) and
`WasmServiceLifecycle` (`src/wasm-service/wasm-service-lifecycle.js`) run on
the `raft-rs` operation port for bound WASM service-instance creation and
consensus lifecycle (`SafetyInterval`, `SessionKVStore`, `TimerManager`, and
`WasmExecutor`).

Public HTTP request Bindings and distributed call Bindings run as stateless
per-request Cells through `Wasm_Component_Driver`
(`src/runtime/wasm-component-driver.js`) and `WasiComponentCellRuntime`
(`src/runtime/wasi-component-cell-runtime.js`) in `runtime_service` Cells. Their
durable state and synchronization use tables and the ordinary partition
replication path.

## Epoch Management

Partition assignments use `config.current_epoch` as the sole epoch authority.
Epoch reads and writes flow through the SQL/CDC path; no secondary epoch state
machine or parallel owner is allowed.

Canonical behavior:
- Writers that change assignment state read `config.current_epoch`, perform any
  conditional update against that canonical row, and publish the change through
  the existing CDC path.
- Readers consume the propagated `config.current_epoch` value from the owning
  row and may cache or log it, but must not mint an alternate epoch authority.
- Helper utilities may normalize payloads or wrap retries around the canonical
  SQL write path, but they remain thin wrappers and do not own epoch state.
## Performance Metrics Instrumentation

Structured metrics logging is emitted on hot paths using the `metrics.*`
log tag namespace. All metrics use `logger.info()` level, structured
objects (no string interpolation), and `Ms` suffix for duration fields.
Most paths emit one metric per operation; ultra-hot transport delivery
metrics use trigger-based sampling to avoid log flood.

Constants: `METRICS_LOG_TAG` in `src/constants/metrics-constants.js`.

### Instrumented Paths

| Log Tag | Owner Component | Method |
|---------|----------------|--------|
| `metrics.query.lifecycle` | `SQLQueryEngine` | `executeQuery()` |
| `metrics.query.dispatch` | `SQLQueryEngine` | `executeRequest()` |
| `metrics.select.distributed` | `QueryExecutor` | `executeSelect()` |
| `metrics.fanout.complete` | `ParallelQueryCoordinator` | `executeParallel()` |
| `metrics.partition.sqlite` | `PartitionService` | `executeQuery()` |
| `metrics.partition.raft_propose` | `PartitionService` | `proposeWrite()` |
| `metrics.transport.deliver` | `MessageRouter` | `deliver()` |
| `metrics.transport.endpoint` | `MessageRouter` | `deliverViaEndpoint()` |
| `metrics.cdc.write` | `CDCIntegrationService` | `insertSystemTableRow()` / `updateSystemTableRow()` |
| `metrics.cdc.sql_route` | `CDCIntegrationService` | `executeSQL()` |
| `metrics.cdc.propagation` | `CDCEventHandler` / `MessageGroupService` | `applyCDCEvent()` |
| `metrics.hydration.table` | `CacheHydrationService` | `hydrateTable()` |
| `metrics.hydration.complete` | `CacheHydrationService` | `hydrateCache()` |
| `metrics.rebalance.operation` | `RebalanceCoordinator` | terminal state transitions |
| `metrics.pgwire.handshake` | `PgWireProtocolHandler` | startup/auth handshake |
| `metrics.pgwire.query` | `PgWireProtocolHandler` | query execution |
| `metrics.pgwire.session` | `PgWireSession` | session lifecycle |
| `metrics.pgwire.protocol_error` | `PgWireProtocolHandler` | protocol errors |

### Conventions

- All log tags use the `metrics.` prefix namespace.
- Duration fields use `Ms` suffix with integer milliseconds.
- Throughput fields use explicit units (e.g., `rowsPerSecond`).
- `metrics.transport.deliver` is sampled for steady-state success traffic;
  immediate emission still happens for faults, slow deliveries, and
  queue backpressure transitions.
- Metric-tagged logs are hidden from default process console output.
- Metrics persistence into the logs table is controlled by
  `logging.persistMetricsLogs` and defaults to disabled (`false`).
- CDC row-fetch info logs (`FETCHED_INSERT_ROW`, `FETCHING_UPDATE_ROW`,
  `FETCHED_UPDATE_ROW`) are suppressed for `logs` table writes to prevent
  write-amplification feedback loops in logging persistence.
- No new dependencies, caches, or state introduced by instrumentation.
- Metrics logging failures do not propagate to callers.

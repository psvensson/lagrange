# Architecture

Start with the question you need answered. The architecture is layered from the
service contract down to storage and control-plane mechanisms.

## One picture

```mermaid
%%{init: {'theme':'base','darkMode':false,'themeVariables':{'background':'#ffffff','lineColor':'#334155','textColor':'#0f172a'}}}%%
flowchart LR
  APP["Existing application"]:::ext -->|"HTTP endpoint"| H["Service handler"]:::svc
  H -->|"declared operation"| PLAN["Partition plan"]:::ctrl
  PLAN --> A["run() on partition host A"]:::data
  PLAN --> B["run() on partition host B"]:::data
  PLAN --> C["run() on partition host C"]:::data
  A & B & C -->|"bounded partials"| R["reduce()"]:::svc
  R -->|"one result"| H
  H --> APP

  classDef data fill:#dbeafe,stroke:#1e40af,color:#0b2545
  classDef svc fill:#dcfce7,stroke:#166534,color:#052e16
  classDef ctrl fill:#fef3c7,stroke:#b45309,color:#451a03
  classDef ext fill:#f1f5f9,stroke:#475569,color:#0f172a
```

For a distributed call, a shard is one selected partition's task. Its `run()`
executes on the partition leader's host and reads that host's local SQLite
replica. Reduction runs on the holder of the invocation's reduce lease, not on
every data replica. The exchange carries emitted partials and the final result;
replication and coordination still generate their own network traffic.

This call path reads user tables; it does not make the service functions part
of Raft's replicated state-machine execution. Cells are disposable execution
instances, not per-service consensus groups. Durable service state belongs in
ordinary replicated tables. See [Vocabulary](../docs/vocabulary.md).

Internal collaborators such as `replicaContext.queryExecutor` are engine-internal
bridge interfaces connecting host drivers to the query runtime, not public application
APIs. Application developers author services exclusively using the guest-safe authoring
library ([JavaScript Service Reference](../docs/reference/javascript-service-reference.md)).

### Three Locality Mechanisms

Do not conflate the three distinct locality mechanisms:

1. **Leader-local distributed calls**: For a distributed operation, `run()` executes
   synchronously on the host holding the targeted partition's active leader replica,
   evaluating directly against local storage with zero network row transfer.
2. **Read-locality routing**: Fast, per-query read routing for ordinary SQL reads
   (`service_definitions.read_locality`) that directs queries to an eligible local or
   low-latency replica.
3. **Placement affinity**: A slower, topology-level feedback loop where the Cell rebalancer
   continuously migrates runtime service Cells toward hosts with high observed partition access.

The latter two do not replace the distributed call path's leader-local execution requirement.

### Formation Health and Diagnostic Status

Cluster health and diagnostic status must be interpreted within the context of consensus
quorum envelopes rather than raw node counts:

- **Health Probes**: `/livez` verifies process liveness; `/startupz` reports the
  one-time startup handoff; `/readyz` evaluates this node's current traffic
  dependencies, including priority control-plane recovery. A successful probe
  does not certify every application's partition quorum or desired replica count.
  [Bootstrap readiness probes](../docs/bootstrap-readiness-probes.md) defines the
  separate join-intake and membership-publication boundaries.
- **Write-Health States**: `src/bootstrap/control-plane-write-health-owner.js`
  derives these from heartbeat-publication failures, publication mode, and
  control-plane pressure; they are not a census of every partition's Raft group.
  - `healthy`: Consecutive publication failures are below the configured
    threshold (three by default).
  - `background_backlog_contained`: A steady heartbeat publication has reached
    the failure threshold, background work is contained, and the control-plane
    pressure owner is not backpressured. This is a soft readiness dependency.
  - `recovery_write_deferred`: Recovery-mode publication has reached the
    threshold without control-plane backpressure; this is also a soft dependency.
  - `critical_write_unhealthy`: The remaining threshold-exceeded cases are a
    hard readiness dependency. The state alone does not identify quorum loss as
    the cause; use its failure stage/reason and the affected owner's diagnostics.
- **Interpreting Status**: In a three-voter group (RF = 3), a majority of two voters commits
  writes. A single offline node preserves full quorum health; conversely, a raw node presence
  ratio does not guarantee health if Raft leader elections are unresolved.

## Current architecture

For architecture onboarding, start with the [programming model](../docs/native-programming-model.md) and
[execution semantics](../docs/execution-semantics.md) for what an application
can rely on. Continue through the implementation in this order.
For a bounded task, use [By question](#by-question) and its relevant owners;
this sequence is not a prerequisite to every edit.

1. [The Lagrange System Model](system-model.md) - tables, partitions, replicas,
   Artifacts, Bindings, Cells, and durable-state ownership.
2. [Process: Request Routing](process-request-routing.md) - ordinary SQL,
   HTTP requests, and leader-local distributed calls.
3. [Process: Replication](process-replication.md) - commit, propagation,
   snapshot recovery, and replica repair.
4. [Process: Data Affinity](process-data-affinity.md) - observed-access
   placement, read preference, and call-host activation leases.
5. [Process: Rebalancing](process-rebalancing.md) - continuous placement and
   movement safety.

The [related-systems guide](../docs/related-systems.md) provides external
reference points. For implementation status rather than architecture, use
[Current Capabilities And Limitations](../docs/current-capabilities-and-limitations.md).

## Implementation and qualification

[PostgreSQL Locking Reads](postgres-locking-reads.md) describes the implemented
`SELECT ... FOR UPDATE` path, its fail-fast reservation policy and remaining
cross-node/recovery qualification. [Live Query Data Plane](live-query-data-plane.md)
describes the target for general push-backed query observation. A source binding
or design document does not establish complete service acceptance.

## By question

| Question | Start here |
| --- | --- |
| What does the cluster store? | [System model](system-model.md) |
| How is a table divided? | [Partitioning](process-partitioning.md) |
| How does a write become durable? | [Replication](process-replication.md) |
| How are reads and writes routed? | [Request routing](process-request-routing.md) |
| How does PostgreSQL `SELECT ... FOR UPDATE` acquire reservations, and what remains unverified? | [PostgreSQL locking reads](postgres-locking-reads.md) |
| How should a query result stay current after remote writes? | [Live query data plane](live-query-data-plane.md) |
| How does one service call fan out and reduce? | [Execution semantics](../docs/execution-semantics.md), then [minimal deployment surface](minimal-deployment-surface.md) |
| How is missing compute activated on a data host? | [Data affinity](process-data-affinity.md) |
| What moves after failures, splits, or load changes? | [Rebalancing](process-rebalancing.md) |
| How do nodes form a cluster? | [Bootstrap](bootstrap.md) |
| How does PostgreSQL-wire ingress work? | [PostgreSQL wire](postgres-wire.md) |
| Which runtime component owns a concern? | [Runtime components](runtime-components.md) |
| How does an application operate across nodes without seeing topology? | [Application consumers and the distributed public seam](images-distributed-public-seam.md) |

## Important current boundaries

- Lagrange includes its own partitioned SQL storage. It does not inject service
  functions into an existing PostgreSQL cluster.
- The public service paths are HTTP request Bindings and distributed call
  Bindings.
- A call uses a declared single-table selector with typed positional parameters,
  bounded shard batches or an explicit paged accumulator, bounded canonical
  finite-JSON partials, and a reducer. Invocation cancellation and waiter
  detachment are distinct from rollback of effects already committed.
- PostgreSQL `SELECT ... FOR UPDATE` is parsed and routed through transaction
  participant enlistment and reservation execution. Its complete cross-node
  conflict and recovery guarantee remains subject to the
  [locking-read contract](postgres-locking-reads.md).
  The current transaction model uses session
  staged read-your-own-writes over current committed state plus
  partition-write-generation first-committer-wins write-conflict detection at
  prepare and apply.
- The generic push-backed live-query data plane is an approved Phase 0.3 target,
  not a current general application-data capability. Existing admin/cache-backed
  live-query pieces must not be read as proof of that broader contract.
- Managed OCI container activation is not a public service path.
- PostgreSQL compatibility is a measured subset, not an arbitrary ORM claim.
- Node-to-node transport assumes a trusted private network.
- Backup/PITR, a supported rolling-upgrade contract, and a public-path scale
  benchmark remain unavailable.

## Deeper reference

- [Architecture overview](overview.md) - implementation principles and owner
  boundaries.
- [PostgreSQL locking reads](postgres-locking-reads.md) - locking-read
  implementation, ownership, and proof boundary.
- [Live query data plane](live-query-data-plane.md) - target live-observation
  ownership, CDC reuse, grouping, snapshot/frontier, and no-polling contract.
- [Runtime lifecycle](runtime-lifecycle.md) - runtime readiness and driver
  ownership.
- [Control plane](control-plane.md) - durable progression and metadata
  ownership.
- [Runtime components](runtime-components.md) - node-local and replicated
  components.
- [Query runtime](query-runtime.md) - SQL and programmatic execution internals.
- [Operational appendices](operational-appendices.md) - error, test, endpoint,
  and discovery details.

Compatibility scaffolds, source-file owner maps, and
machine-pinned contracts are deeper implementation material. They do not define
the recommended service-authoring path.

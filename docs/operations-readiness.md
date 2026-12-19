# Operations Readiness

Lagrange has substantial distributed-systems machinery, but it does not yet
have a complete production operations contract. This page separates active
recovery mechanisms from missing product guarantees.

## Deployment shape

A normal cluster runs one Lagrange process or container per node. Every node can
store partition replicas, host service Cells, accept selected ingress, and make
routing decisions from its local metadata view.

Persistent node state lives under `DATA_DIR`. Container deployments must mount
that directory. A node identity is minted on first start and restored from the
same directory; do not set a new `NODE_ID` for an existing volume.

Default listeners:

| Listener | Default | Notes |
| --- | ---: | --- |
| REST | 8080 | Liveness, startup, readiness, request Bindings |
| Admin WebSocket | 8081 | Unauthenticated; loopback by default |
| Node transport WebSocket | 8082 | Trusted private network only |
| PostgreSQL wire | Dynamic service endpoint | Exists where `sys-postgres-wire` is placed |

The REST, admin, and transport ports can be overridden independently but must be
distinct.

## Minimum topology

The default partition replica count is three. Three nodes are the technical
minimum for a normal three-voter shape, but they leave no maintenance headroom
after one node is unavailable.

For a serious pilot, use at least five nodes when resources permit. That is a
pilot recommendation, not a supported topology declaration. Record the actual
failure domains, storage capacity, and quorum assumptions in the pilot report.

A single-node demo proves API behavior only. It does not prove quorum,
replacement, placement, or failure recovery.

## Readiness

Use the dedicated probes:

- `/livez` -- process liveness only;
- `/startupz` -- bootstrap handoff;
- `/readyz` -- traffic readiness; and
- `/health` -- compatibility endpoint, not an orchestration oracle.

Do not route traffic because the process opened a port. Wait for readiness and
preserve structured retry or wait outcomes from long-running cluster changes.
When cluster credentials are configured, internal cluster HTTP ingress endpoints
(`/cluster/state`, `/bootstrap`, and `/register-service`) enforce authentication,
while `/livez`, `/startupz`, and `/readyz` remain probe-accessible without credentials.

## Replica recovery

File-backed SQLite user partitions and four allowlisted high-churn
control-plane partitions (`TABLES`, `LOGS`, `REPLICA_OPERATIONS`, `SERVICES`)
run an integrated `raft-rs` checkpoint cadence (`2,500` entries or `16 MiB`
pending log bytes) on leaders and followers, retention sweep, proof-gated
`_raft_rs_log` compaction (`compactRaftRsCommittedEntries`), and
lagging-follower snapshot catch-up (`SN1`) through
[`partition-snapshot-cadence.js`](../src/partition/partition-snapshot-cadence.js),
[`snapshot-checkpoint-store.js`](../src/raft/snapshot-checkpoint-store.js),
[`snapshot-compaction.js`](../src/raft/snapshot-compaction.js), and
[`snapshot-catchup.js`](../src/raft/snapshot-catchup.js). Partition checkpoints
preserve user tables, partition metadata tables, `raft_rs_peer_identity`, and
`maxCommittedHlc`, and refuse checkpoint creation while prepared transactions
are pending (`PREPARED_TRANSACTIONS_PENDING`). Learner promotion waits for an
initial scheduling delay and then requires a current-leader match-index progress
proof (`src/raft/learner-promotion-progress.js`).

Operators must still plan around the remaining boundaries:

- Control-plane partitions `nodes-p1` and `partitions-p1` remain excluded from
  partition snapshot cadence, and SQLite-backed message-group replicas implement
  peer-progress-gated threshold log compaction (`COMPACT_FLOOR`) without
  snapshot-install catch-up for lagging replicas or full long-running
  storage-bound and release qualification.
- Partition snapshots are internal replica repair, not a user backup/restore or
  point-in-time recovery product, and no published RPO or RTO SLA is claimed.
- A pilot should still wipe and rebuild one non-leader replica under foreground
  writes and reconcile all acknowledged writes against an independent oracle on
  its target hardware. The
  [capability page](current-capabilities-and-limitations.md) records the current
  supported and unsupported states.

## Node loss and replacement

One lost replica in a healthy three-voter partition leaves a two-voter quorum,
but no further fault headroom. Under-replication receives elevated repair
priority and replacement uses the normal durable operation workflow.

A node-loss drill should verify:

- writes continue or fail in the expected quorum cases;
- under-replication becomes visible;
- replacement is placed on an eligible node;
- the new replica catches up;
- service Cells reactivate where needed;
- no acknowledged write is lost; and
- the cluster returns to its target replica shape.

Do not infer success from an empty local cache or a process remaining alive.
Inspect durable operation state and final data.

## Partition split and merge

Partition split and merge are durable workflows. The source partition remains
authoritative until cutover, and descriptor epochs fence requests that resolved
against an obsolete partition layout.

Current routing limitations make key choice operationally important:

- partition narrowing resolves the table's declared primary/partition-key columns (never falling back to a default column named `id`), while missing key metadata or non-leading composite predicates scatter conservatively;
- split boundaries and query routing use unified UTF-8 byte-order (`BINARY`) key comparison, while mixed-type key comparisons fail closed;
- non-usable predicates scatter to all partitions; and
- partition-local secondary indexes do not narrow cross-partition routing.

Before a pilot load, verify the primary-key shape, expected split points, write
hot spots, and fan-out behavior with `EXPLAIN DISTRIBUTED` and telemetry.

## Public SQL semantic safety

Public PostgreSQL-wire and other exposed SQL write operations must preserve
accepted statement semantics or be refused by the SQL/transaction owner with
a typed result **before any side effect**. SQL `INSERT` and `UPDATE` statements
support expression evaluation, safe string literal escaping, and dollar-quoted
strings; unsupported AST nodes fail closed with SQLSTATE `0A000` rather than
silently corrupting or storing `NULL`. `CREATE TABLE` enforces `PRIMARY KEY`
(including composite keys), `UNIQUE`, and `CHECK` constraints per partition,
while `FOREIGN KEY` and `REFERENCES` declarations across distributed partitions
are explicitly refused before creation. PostgreSQL `ON CONFLICT DO UPDATE`
is refused before mutation with SQLSTATE `0A000` (`UNSUPPORTED_SQL_FEATURE`)
rather than using replacement semantics.

A lost reply or timed-out distributed `COMMIT` is not proof of abort. Until
a caller-visible idempotency/reconciliation contract is proven on the public
path, clients must treat an unknown outcome as unknown and avoid blind retries.
The coordinator prepares participants, including a single participant, and
records one durable decision before decision fanout. A recorded COMMIT remains
owned for recovery if participants are unavailable or the caller's budget
expires; incomplete participant settlement is not permission to roll it back.
The TX1 transaction owner
retains the real composition and restart proof; these mechanisms alone do not
establish a measured recovery bound for the current deployment.
See the owned [PostgreSQL compatibility contract](../architecture/postgres-wire.md)
for the required refusal and verification boundary.

## Service operation

Service code is immutable and Cells are disposable. Installed component bytes
are stored in replicated internal tables; local artifact files are caches.

The service runtime currently needs operators to understand these limits:

- zero, one or multiple declared operations in `service-cell-v2` components;
- bounded sequential nested calls within the original request budget;
- typed selector parameters, bounded shard input or explicit paged accumulators,
  and bounded canonical finite-JSON partial output;
- one active invocation per component instance; and
- invocation-owned cancellation with separate waiter detachment. Detaching one
  waiter does not cancel work still awaited by another, and cancellation cannot
  revoke a recorded transaction decision.

The [pilot operations gate](#pilot-operations-gate) must qualify
the selected public journey's cancellation, failure and resource-release behavior
on the actual topology; source implementation does not establish that gate.

Capacity planning must include both storage and service CPU, memory, I/O, and
failure headroom. Colocation does not make application CPU disappear.

## Backups and disaster recovery

Raft snapshots are replica-recovery artifacts. They are not a user-facing
backup product.

There is no supported backup, restore, or point-in-time recovery surface today.
There is no published procedure for rebuilding a whole cluster after losing all
replicas and system metadata.

For an evaluation:

- keep the source system as the system of record;
- keep independent exports of all loaded data;
- rehearse recreating the cluster and reloading the pilot dataset; and
- define the maximum acceptable data-loss and restore window outside Lagrange.

Do not claim an RPO or RTO that has not been measured end to end.

## Upgrades

`0.x` releases carry no backward-compatibility guarantee. There is no published
supported rolling-upgrade, downgrade, or mixed-version contract.

In-place upgrade, rolling or full-stop, is unsupported from any pre-0.2.6 build
that moved a message-group replica to a joining node under its existing replica
name: every release through 0.2.5 and main before the 0.2.6 identity-reuse fix.
After such an upgrade a node holding a message-group replica whose name it did
not create can elect a second leader and lose acknowledged writes. Rebuild such
a cluster, or dump and restore it, instead. See
[current capabilities and limitations](current-capabilities-and-limitations.md).

Before changing versions:

1. reproduce the workload on a disposable cluster;
2. read the changelog and capability page for both versions;
3. export or preserve the source data independently;
4. drain or account for non-terminal transactions and operations;
5. test full-stop upgrade and rollback; and
6. run the same correctness and failure drills used for the pilot.

A successful rolling-restart test in the repository is engineering evidence,
not a general mixed-version support promise.

### Cluster format revision: no in-place upgrade, no downgrade

Every build carries one cluster format revision, owned by the support-envelope
owner (`src/bootstrap/owners/support-envelope-owner.js`). The seed writes its
build's revision into the original allocation it founds, so a cluster is
founded at exactly one revision. Revision 1 is the release that ships the
formation latch, the placement owner, single-voter founding, the coordinator
SQLite merge and row-level participant concurrency together; Revision 2 adds
concurrent disjoint-host runtime-service placement admission carrying its
committed `runtimeConcurrentAddPolicy` discriminator; every earlier
build has no revision.

The revision is a fence, and it fails closed:

- A joining node sends its build's revision with every bootstrap request. The
  admitting node refuses an absent or different revision with the terminal
  conflict `OUTSIDE_SUPPORT_ENVELOPE` before it claims an admission slot,
  decides a takeover or reserves an assignment. The joiner applies the same
  rule to the admission response, so a new build never joins a node that
  carries no revision or another one. This covers fresh joins, rejoins and
  durable rejoins (including a seed that restarts after its bootstrap
  completed, which rejoins through its peers).
- A seed whose data directory holds a retained original allocation without
  this build's revision refuses to start, typed
  `ORIGINAL_ALLOCATION_FOUNDING_LAYOUT_UNSUPPORTED`, before any founder opens:
  the startup decision refuses it, and so does the original-allocation
  preparation.
- A release transition or rollback through the management API checks the
  configured support envelope and this build's revision. Without an envelope,
  in-place transitions and rollbacks are refused `OUTSIDE_SUPPORT_ENVELOPE`.
  This policy check is not proof that the configured artifacts or drills ran.

There is therefore no in-place upgrade, rolling or full-stop, across a cluster
format revision, and no downgrade. A build older than the cluster's revision
also fails closed when it replays the newer log: it refuses an entry it does
not know (`COMMITTED_COMMAND_UNRECOGNISED`, for example `FORMATION_TRANSITION`
or `PLACEMENT_ADMIT`) and stops applying instead of diverging. Do not start an
older build on a data directory a newer revision has written; recovery is
re-founding.

**Re-founding a cluster across a revision:**

1. With the old build still running, export the data you need through an
   application-owned path (SQL export or the pilot dataset reload). There is
   no backup product to carry data across the boundary.
2. Stop every node of the old cluster.
3. Preserve the old data directories and volumes separately. Allocate empty
   directories or new volumes for the new cluster; it must not reopen the old
   revision's storage.
4. Start the new build's seed on an empty data directory. It founds the
   cluster at the new revision.
5. Start the other nodes on empty data directories; each is admitted at the
   same revision.
6. Reload the exported data and re-run the pilot's correctness drills.

A refusal names its reason: `OUTSIDE_SUPPORT_ENVELOPE` in the joiner's terminal
seed-contact failure and the admitting node's conflict log, or
`ORIGINAL_ALLOCATION_FOUNDING_LAYOUT_UNSUPPORTED` in the seed's startup
failure. Either means a node or data directory of another revision, and the
answer is re-founding, never a retry.

### Support-envelope policy and evidence

[`support-envelope.json`](support-envelope.json) declares the version pair,
topology, protocol and schema boundaries, rebuild limits and rollback cutoff.
The authenticated transport boundary is a policy requirement. Current node
transport remains plain WebSocket.

Management reports policy validity and physical evidence availability
separately. Upgrade admission requires physical evidence. Management can refuse
an upgrade with `OUTSIDE_SUPPORT_ENVELOPE` and a rollback past the cutoff with
`ROLLBACK_CUTOFF_EXCEEDED`.
The upgrade and recovery owner
retains qualification of actual old/new artifacts, rolling upgrade, rollback
boundary, node failure, wiped-replica rebuild and service-artifact upgrade.
Original execution and write reconciliation must be admitted before advertising
a supported pair. No supported user backup/restore or certified snapshot follows
from this envelope.

## Observability

Available building blocks include structured logs, readiness probes, admin
views, runtime resource diagnostics, placement evidence, durable operation rows,
and test playback tools.

Missing product-level pieces include a published metrics contract, stable
alerting rules, tracing/export integrations, retention guidance, dashboards,
and named SLOs.

A pilot should produce its own dashboard for:

- request rate and latency;
- call fan-out and selected partitions;
- batch rows and bytes;
- partial counts and bytes;
- component CPU, wall time, and memory refusals;
- retries by classification;
- node and replica state;
- under-replication and operation age;
- storage admission pressure; and
- snapshot transfer duration and failure.

## Kubernetes and containers

The repository ships a distroless Linux/amd64 image and a Helm chart. The chart
uses persistent volumes, publishes REST and transport, and keeps the admin
listener pod-local.

The chart is deployment scaffolding, not a production certification. Verify
pod disruption, storage classes, anti-affinity, network policy, resource
requests and limits, endpoint publication, and recovery behavior in the target
cluster.

Node transport still requires a trusted private network even inside
Kubernetes. Apply a NetworkPolicy or equivalent control.

## Cross-region operation

Latency groups and placement machinery exist, but no supported cross-region
replication, failover, data-sovereignty, or latency contract is published.

Keep early pilots within one low-latency region unless the explicit goal is to
measure and implement the missing cross-region behavior.

## Pilot operations gate

Before making any path authoritative, require:

- a documented topology and failure-domain model;
- persistent storage and node-identity recovery;
- readiness-based traffic admission;
- one-node loss and replica rebuild under load;
- full-cluster recreation from an independent data copy;
- an upgrade and rollback rehearsal;
- listener-level security controls;
- resource and storage headroom measurements;
- operator dashboards and runbooks; and
- explicit acceptance of every unsupported operation.

Continue with [Security](security.md),
[Migration and adoption](migration.md), and
[Current capabilities and limitations](current-capabilities-and-limitations.md).

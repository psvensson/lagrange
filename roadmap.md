---
audience: human
documentClass: planning
---

# Lagrange Roadmap

Lagrange is a distributed runtime for data-intensive services, with partitioned
and replicated SQL storage. This roadmap describes the intended scope of its
AGPL runtime and proposed enterprise operating services.

Lagrange Images and Lagrange Object Environment are optional development
companions, never prerequisites for any Lagrange Enterprise operation.
They can contribute application-specific checks through public extension
contracts. Ordinary SQL applications, and planned Hono/WASM and OCI application
paths as they qualify, must remain usable without either companion. Companion
licensing is owned by their repositories.

This is one ordered release programme. Each planned deliverable has one version
that owns its initial completion, including its research, documentation and
acceptance evidence. Later versions name the extension or stronger guarantee
they add. Independent bounded implementation may proceed concurrently when its
consumed contracts are defined. One writer owns each changing interaction;
dependent changes integrate in order and publication follows one release train.

The latest published experimental alpha is
[0.4.3](https://github.com/psvensson/lagrange/releases/tag/v0.4.3), and 0.4.4
is currently in preparation (not yet tagged or published).
The 0.4.1 release included bounded correctness repairs, 0.4.2 repaired
startup of the packaged single executable, and 0.4.3 shipped chunked
`PUBLISH SERVICE ARTIFACT` onboarding, Scenario B descendant-origin parallel
`callFanOut`, Call Cell diagnostics telemetry, and pre-mutation release
artifact verification. The remaining Queryable Core,
service, developer-journey, comparison and pilot qualifications belong to 0.5.
For available behavior and exact release changes, see
[Current capabilities](docs/current-capabilities-and-limitations.md) and
the [changelog](CHANGELOG.md).

## Release sequence

| Version | Milestone | Completion outcome |
| --- | --- | --- |
| 0.4.0 | Published implementation baseline | Released alpha implementation; outstanding feature and comparison acceptance remains explicit. |
| 0.4.1 | Bounded correctness, operation integrity and claim repairs | Complete admitted generic results or refuse them explicitly, enforce byte bounds, preserve end-to-end operation contracts for reliable three-node formation and user-table routability, repair stale checks and align published claims with measured support. |
| 0.4.2 | Released packaging repair | Fix worker path resolution when booting the single executable. |
| 0.4.3 | Chunked artifact publication, Scenario B fan-out and release verification | Ship bounded chunked `PUBLISH SERVICE ARTIFACT $1` with server-derived tenant/package identity, descendant-origin parallel `callFanOut` with composite-key organic splits, `GET /api/admin/diagnostics/call-cells` telemetry, and pre-mutation npm/Docker/SEA release qualification. |
| 0.4.4 | Placement, transport backpressure and bulk-load stability (in preparation) | Upcoming release adding deterministic SHA-256 Rendezvous partition and split-child placement, 240 s wall-clock formation acceleration, O(1)-heap Raft durability metadata reads, post-abort fresh split/merge child IDs, Raft-ordered absence fencing, transport HOL backpressure, and 7-node Scenario B v3 crossover harness support. |
| 0.5 | Standard HTTP services and pilot-ready operation | Hono/Fetch authoring, remaining query and practical-service journeys, reproducible measured comparisons, working latency groups with topology-scoped locality diagnostics, and a secure, recoverable pilot envelope (not yet named cross-region qualification). |
| 0.6 | Native OCI Call Cells | Real managed native services execute functions at the data through the same service model. |
| 0.7 | Transport independence and NATS | Complete NATS-only cluster operation and effective Raft timing profiles follow a measured transport baseline. |
| 0.8 | Veilid-only networking | The complete cluster workload works over Veilid alone within a measured envelope. |
| 0.9 | Customer-installable service products | A separately released service completes installation, operation, upgrade, rollback and removal through one lifecycle. |
| 1.0 | Production-supported release | Named profiles have supported correctness, durability, usable backup/restore/PITR, compatibility and capacity guarantees. |
| 1.1 | Broader SQL compatibility | Additional SQL and ordered-index features preserve the established distributed contracts. |
| 1.2 | AGPL cross-region qualification and enterprise operations | Open regional durability/locality profiles are measured; separate enterprise identity, policy, fleet, billing and release-governance services have explicit contracts. |
| 2.0 | Deeper distributed execution and planning | Dynamic multi-stage execution, advanced planning and the complete Scenario B comparison are demonstrated. |
| 2.1 | Specialized search services | Vector, full-text, spatial and related services have their own semantics, lifecycle and acceptance. |

Major product capabilities require a tangible, credible journey through their
ordinary public entrypoint and real production composition. Existing applicable
evidence is reused; a bounded repair can complete while a wider feature remains
open with a named owner. Publication alone does not complete a feature.

## Released - 0.1 Internal coherence

The earlier phase established the transaction, schema-migration and split/merge
foundations, including recovery, typed split-key comparison, durable dissolution
witnesses, fenced abort behavior and the split/merge overlap guard. Current
support remains bounded by the capability declaration.

## Released - 0.2 Foundation through 0.2.8

[0.2.6](https://github.com/psvensson/lagrange/releases/tag/v0.2.6) shipped the
raft-rs consensus cutover through WASM, replicated transaction decisions and
participant apply, fresh-identity message-group replacement, durable boot
incarnations and generation-fenced replica lifecycle, and automatic user-partition
snapshot compaction and follower reconstruction.

0.2.7 added SQL/routing, ingress, runtime-bound, packaging and developer-workflow
repairs, but publication reached npm before its Docker build failed.
[0.2.8](https://github.com/psvensson/lagrange/releases/tag/v0.2.8) repaired the
Docker build context and release-proof recording/reuse. Improved service
scaffolding, package authoring and onboarding are part of this baseline.

Published alpha artifacts do not establish general production support or close
every stabilization obligation. User-partition replica repair is distinct from
control-plane/message-group log coverage and from a user backup/PITR product.

## Released - 0.3.0 implementation baseline

[0.3.0](https://github.com/psvensson/lagrange/releases/tag/v0.3.0) is the published
baseline for completing Queryable Core. Credit its delivered implementation
without inferring that every public journey or inherited stabilization obligation
passed. [PR #151](https://github.com/psvensson/lagrange/pull/151) subsequently
merged the Scenario A framework and runtime corrections onto main. That work is
carried into later implementation baselines; historical branch receipts do not
certify the current milestone.

## Released - 0.4.0 Implementation baseline

[0.4.0](https://github.com/psvensson/lagrange/releases/tag/v0.4.0) established an
alpha implementation baseline, including its JSON-object HTTP-body correction. Preserve the
delivered implementation and its applicable evidence. Release publication is
separate from completing the broader practical-service and comparison promises.
Those unfinished obligations, including inherited 0.3.1/0.3.2 work, retain their
existing acceptance owners under the 0.4.1 and 0.5 allocations below.

## Released - 0.4.1 Bounded correctness, operation integrity and claim repairs

Repair current admitted behavior and enforce one coherent operation contract
across authority, readiness, lifecycle, configuration, CDC propagation and
diagnostics before broadening the service API. A fresh three-node cluster must
form through the public startup path, open each serve lane under its committed
authority contract, spread required priority partitions, settle replica
operations to quiet, and complete `CREATE TABLE`, `SELECT COUNT(*)`, `INSERT`
and readback through every node. Preserve the approved `CREATE TABLE` cohort
contract (`under_replicated` at the sealed quorum minimum, typed `57P03`
unavailability below quorum, and retained replication responsibility), while
keeping observation causally read-only. Generic
reduction must include every admitted contribution or return an explicit bound
error; an internal result limit must not silently discard contributions. Apply
byte bounds before oversized partials consume the protected resource. Correct
stale assertions and claim text, including comparative claims without qualified
physical evidence. These are bounded repairs, not a new HTTP or query API.

The reviewed correction sequence covers recovery of canonical membership and
checkpoints, replica completion that cannot overwrite a newer generation,
complete CDC application after image replacement, safe retirement of retained
SQLite readers and truthful PostgreSQL descriptions. Current locking-read
promises require authoritative participant reservations or explicit unsupported
behavior. Future optimistic writes cannot substitute for that repair. Preserve
valid earlier evidence and bind each new acceptance result to the actual
integrated candidate; preserved development work alone is not a service pass.

A new evaluator must be able to install a supported distribution, boot it,
create/read data and restart within the advertised correction-release scope.
Check the installed authoring package through its documented build and basic
deployment path, reusing applicable evidence.

Verify immutable published artifact identities, consumer startup and Docker Hub
documentation readback, including honest pending or failed publication outcomes.
Correct current capability and operating declarations, and adopt the standing
major-feature user-journey requirement. Reuse valid evidence and shared setup;
the retrospective inventory does not make every historical feature a new gate.

Independently proved corrections to current SQL or feature guarantees may ship
here. This release does not close all Queryable Core axes, the full distributed
service journey, standard HTTP authoring or the remaining stable-core acceptance.
Those obligations remain visible in 0.5 with their original owners and evidence.

## Released - 0.4.3 Chunked artifact publication, Scenario B fan-out and release verification

[0.4.3](https://github.com/psvensson/lagrange/releases/tag/v0.4.3) is the
latest published experimental alpha. It delivered bounded chunked
`PUBLISH SERVICE ARTIFACT $1` with canonical server-derived tenant and package
identity, descendant-origin parallel `callFanOut` with disjoint sibling budget
carving and composite-key organic partition splits, zero-I/O
`GET /api/admin/diagnostics/call-cells` telemetry, reader-first comparative
benchmark views computed from admitted raw observations only, and pre-mutation
npm/Docker/SEA release qualification. Partition stores created with the 0.4.2
committed-statement outcome table cannot be opened in place by 0.4.3 and
require a fresh data directory.

## In preparation - 0.4.4 Placement, transport backpressure and bulk-load stability

0.4.4 is the current release in preparation on main (not yet tagged or
published). It adds deterministic SHA-256 Rendezvous (HRW) initial and
split-child partition placement, 240 s wall-clock formation acceleration,
O(1)-heap Raft log metadata checks and SQLite affinity fast-path write-key
extraction under sustained bulk ingestion, post-abort fresh split/merge child
partition IDs, Raft-ordered authoritative absence fencing in
`SystemTableCache`, router-owned `ServiceResponseWriter` transport HOL
backpressure, composite-PK keyset pruning and range-ordered `ORDER BY ... LIMIT`
short-circuiting, and 7-node Scenario B v3 matched-budget crossover harness
support. Broader Queryable Core, multi-host service, comparison, and pilot
acceptance obligations remain assigned to 0.5 below.

## Planned - 0.5 Standard HTTP services and pilot-ready operation

Complete the remaining query and service promises through their existing owners
and qualify them together within the pilot operating envelope. This allocation
supersedes the unfinished 0.3.1/0.3.2/0.4 version assignments; it does not erase
their evidence or count publication as acceptance.
This moves unfinished acceptance, not delivered implementation. Existing index,
locking-read and live-query components and accepted proof remain credited; the
HTTP-authoring change adds no new Queryable Core feature scope.

### Queryable Core completion

Ordinary SQL should reach the right data efficiently without physical-partition
knowledge. Remaining Queryable Core obligations include routing, indexes,
locking reads and live queries. First define the supported key/row-identity and
read-visibility contracts shared by routing, indexes, locking reads and
live-query startup.
Consume what stabilization actually delivered rather than repeat completed
ordering or transaction repairs. Changing an access path must preserve the
query's promised result semantics; this does not imply global snapshot isolation
or serializability.

The milestone has four outcomes:

1. **Correct keys and routing:** one type-aware persisted key/tuple order, exact
   supported value representation, a boundary revalidation/upgrade policy, and
   declared/compound primary-key narrowing beyond an implicit `id` convention.
2. **Usable indexes:** ordinary and compound local B-tree `CREATE INDEX` /
   `DROP INDEX`; non-unique global indexes as partitioned, Raft-replicated
   datasets; resumable backfill, readable activation, failure, restart and drop;
   correct left-prefix/equality-prefix-plus-range matching; and selection or
   rejection explained by `EXPLAIN DISTRIBUTED`.
3. **Real locking transactions:** preserve `SELECT ... FOR UPDATE` through the
   canonical SQL path and enforce reservations through the transaction owners,
   with the supported fail-fast contention, cancellation, release and recovery
   contract. Broader waiting and locking modes require their own scope decision.
4. **Live application results:** ordinary SQL owns query identity and future
   dependencies, including changes entering an initially empty result; relevant
   partition CDC drives updates and equivalent local interests are coalesced.
   Startup, reconnect and topology changes preserve a proven result/frontier
   boundary or produce an explicit reset.

0.5 owns completion of the global-index maintenance decision and its proof.
Current research favors synchronous TX1 maintenance for ordinary non-unique
indexes, conditional on read completeness and measured contention, fanout and
write-availability cost.
Reconcile the existing implementation with one explicitly sealed maintenance
decision through its current owner; a recommendation or component implementation
alone does not establish full acceptance. Incomplete read paths fall back safely.
Required transactional maintenance can refuse a write when unavailable; it cannot silently omit index
updates. Global uniqueness belongs to 1.0.

Live queries discover changes without polling. Safe plans emit incremental row
deltas; more complex plans may re-execute/reset in response to committed events.
Idle observation performs no repeated data reads to discover change. Consumer
cleanup, pressure and split/merge/leader transitions are part of the contract.

Completion is demonstrated through declared-key lifecycle, indexed query and
build recovery, public locking-transaction, and remote live-view journeys on one
identified candidate. The existing stabilization owners also complete remaining
SQL/retry/unknown-outcome, internal-ingress, retained-history, diagnostic and
queue-bound obligations. The existing bounded public distributed WASI service
journey remains a distinct acceptance obligation within the expanded service
scope below.

Use the merged Scenario A workload as a current-candidate semantic regression
with honest performance observations. Full comparative qualification is also
assigned to 0.5 through its existing owner and can advance independently of
HTTP-framework work. Defects in current promised SQL/transaction behavior belong
to the bounded 0.4.1 repair scope rather than waiting for that comparison.
Relevant restart, concurrency, topology and pressure cases
must preserve useful progress and cleanup through the actual public owners. See
[PostgreSQL Locking Reads](architecture/postgres-locking-reads.md),
[Live Query Data Plane](architecture/live-query-data-plane.md), and
[Execution Semantics](docs/execution-semantics.md).

### Standard HTTP authoring and practical services

Use the established Hono framework through a standard Fetch
`Request -> Promise<Response>` entrypoint. Hono owns routing, middleware and
HTTP responses. A request-scoped Lagrange SDK makes distributed calls explicit;
service identity, registered operation authority, deadlines, cancellation and
resource bounds remain enforced by the runtime. Replace the custom HTTP handler
DSL in the canonical scaffold and documentation; do not retain two executable
authoring paths.

Prove the adapter with the pinned WASM toolchain before expanding framework
compatibility claims. This is a source-level Hono integration, not a claim that
arbitrary WASI HTTP components or Node middleware already run. Preserve full
admitted URLs, request bytes and headers, awaited responses and typed failures
through a bounded HTTP envelope. Initial buffering and concurrency limits must
be explicit.

Complete the practical service work carried from 0.4 through its existing
execution owners, then measure the supported configuration reproducibly.

- Narrow selectors safely from call arguments.
- Page or stream inputs beyond one bounded shard batch through an explicit
  contract with bounded memory, cancellation and pressure behavior.
- Support bounded structured partials and multi-operation service dispatch.
- Complete a fresh-developer build, publish, deploy, invoke and update journey
  through a stable public endpoint. Deployment consumes a registered immutable
  artifact identity; nodes do not load local source or local artifact files.
- Publish multi-machine public HTTP-to-distributed-service measurements and a
  controlled conventional-baseline comparison for the supported workload.
- Complete the common Scenario A semantic proof and publish the first qualified
  TiDB/TiKV ordinary-SQL comparison with an independent oracle, equivalent
  durability, full resource accounting and repeated paired measurements.

A valid slower Lagrange result still completes the comparative measurement.
Use actual GCP or registered physical-lab runs; modeled results cannot establish
comparative performance. The service comparison depends on the accepted HTTP
and execution paths; the ordinary-SQL Scenario A comparison retains its separate
owner and does not depend on Hono. Claims name their source, workload, topology
and limitations. These measurements and the secure pilot/failure certification
remain distinct obligations within 0.5. Input paging within one operation
belongs here; multi-stage exchange and the complete dynamic
Scenario B comparison belong to 2.0. See
[Execution Semantics](docs/execution-semantics.md) and the
[comparative workload contract](https://github.com/psvensson/lagrange/blob/a43ce6a9fe3c2ffd17fcb084e596a0c709ba88c9/docs/benchmarks/tidb-reference-scenarios.md).

### Pilot-ready operation

A developer can install, load data, deploy a service, connect supported SQL
clients, diagnose failure and rehearse recovery within a measured pilot profile.

The pilot milestone completes execution and client qualification. Reuse existing
worker-hosted guests, per-shard retained
read views, the atomic partition statement-outcome ledger and TX1. First measure
the actual synchronous SQL/control-loop interaction and prove a bounded worker
path, including engine interrupt feasibility and exact-generation cleanup.
Cancellation must distinguish execution stop, resource release and durable
outcome; a shared-memory flag alone supplies none of those guarantees remotely.

Within 0.5, decide and prove any stronger consistency or conditional mutation
needed by the admitted service journey. Independently pinned WAL views are not a
global consistent cut, routing epochs are not read versions, and a result digest
is not replayable result storage. Reuse existing transaction owners for complete
read-dependency validation and durable outcomes. An unavailable quorum can retain
an unknown result; expired operation identities must not become new writes.
Unrequired stronger modes remain explicitly unsupported, with the decision and
its evidence owned here rather than an unversioned feature programme.

Keep PostgreSQL framing and the bounded catalog shim behind the existing adapter.
0.4.1 repairs descriptions of admitted behavior; 0.5 qualifies native cancellation
and any table-valued call alias through the same authorized operation and a stable
result schema. Named driver/pooler journeys establish compatibility. The existing
WIP retention proposals remain owned by stabilization and must be reconciled
before implementation; they supply no main integration or bounded-growth credit.

- Cryptographically authenticate and encrypt node communication on the supported
  transport; this requirement does not wait for NATS or Veilid.
- Complete cluster/CLI onboarding, service development and debugging workflows.
- Document and exercise data load, shadowing, cutover, rollback and exit tooling.
- Certify named PostgreSQL-driver/SQL profiles, supported release-pair upgrade
  and downgrade procedures, and a topology/capacity/failure-domain envelope.
- Complete the inherited bounded retained-log obligations and qualify the
  delivered message-group mechanisms under the declared pilot topology, load,
  soak and recovery profile.
- Provide one operational view of requests, shard runs, placement, retries and
  failures, plus index build/state and live-query dependency/frontier diagnostics.

Completion includes a fresh-install journey and failure, recovery, upgrade and
exit rehearsals. The supported AGPL backup/restore/PITR mechanisms are assigned to 1.0;
commercial verification and operating services may consume them. Pilot
recovery limitations and independent export/reload procedures must already
be explicit here. See
[Operations Readiness](docs/operations-readiness.md),
[Migration and Adoption](docs/migration.md), and [Security](docs/security.md).

At this milestone, choose the first intended production workload and review
whether OCI and every alternative transport must precede 1.0. The current
0.6-0.9 allocations remain chronological predecessors. Accelerating 1.0 requires
an explicit coordinated version reallocation; this review alone moves no work.

## Planned - 0.6 Native OCI Call Cells

Run code with genuine native dependencies at the selected data through the
existing Artifact / Binding / Cell model. This release owns both minimum safe
managed OCI activation and the native invocation path.

- Verify signed immutable package/revision identity, compatibility, dependencies
  and required configuration before activation.
- Pull, start, inspect, health-check, restart, replace, stop and remove the exact
  revision through one lifecycle, with diagnostics and desired-state reconciliation.
- Provide a code-first native SDK and authenticated application-initiated broker
  channel; handler-originated and direct calls converge on the existing
  distributed invocation owner.
- Preserve bounded context, identity, deadlines, emit/reduce, nested calls and
  typed failures across WASM and OCI, including necessary request continuity
  and duplicate-effect protection.
- Read each shard's local partition replica before native execution. Keep loaded
  models, process globals and native heaps disposable warm cache.
- Prove worker-loss/retry ambiguity honestly: managed result visibility does not
  make arbitrary external side effects exactly-once.

Completion requires a multi-node genuine-native-library workload and a second
materially different language/runtime. The OCI host agent remains lifecycle-only;
it does not own partition routing, scheduling or retries. 0.9 extends this
working substrate into the complete customer service-product lifecycle. See
[Native OCI Call Cells](architecture/native-oci-call-cells.md).

## Planned - 0.7 Transport independence and NATS

Complete the networking work in dependency order within this release:

1. Finish N0's physical baseline, including traffic attribution, per-peer timing,
   pressure and desired-versus-effective Raft timing observations.
2. Establish N1's narrow peer-link boundary while preserving WebSocket semantics
   and one routing/delivery owner.
3. Prove NATS-only formation, SQL/service calls, replication, CDC, snapshot/bulk
   transfer, split/merge, restart, broker loss and seed-loss recovery.
4. Prove effective configurable static Raft timing profiles for the supported
   workload and latency envelope.

The selected transport carries the complete workload with no hidden inter-node
fallback. Completion includes inherited security, bounded pressure/bulk behavior
and physical failure/recovery evidence. Existing component measurements are
inputs, not full baseline certification. The preserved
[networking preparation](https://github.com/psvensson/lagrange/pull/145) must be
reconciled with consumed owner contracts during integration and with the
accepted predecessor baseline for milestone acceptance.

## Planned - 0.8 Veilid-only networking

Consume 0.7's transport and timing contracts to deliver standalone Veilid
operation: bounded small-frame and bulk transfer, private-route lifecycle,
identity, cancellation, pressure and complete cluster workload support.

Completion requires formation, SQL/services, replication, CDC, snapshot catch-up,
topology change, restart and route-loss recovery over Veilid alone, plus measured
resource, latency and failure bounds. NATS or WebSocket is not a required
inter-node fallback. Backend availability does not establish the cross-region
support profiles assigned to 1.2.

## Planned - 0.9 Customer-installable service products

A signed separately released service can be installed and operated without a
repository checkout or a second service manager. Consume the working lifecycle
and native execution delivered in 0.6 and complete:

- one idempotent install/status/remove/upgrade surface, with health-gated rollout
  and rollback to a known-good immutable revision;
- stable configuration, diagnostics and metrics contribution contracts;
- customer-inspectable support bundles with bounded content and redaction;
- customer-controlled telemetry/export plumbing, independent of licensing;
- mirrored and air-gapped artifact acquisition; and
- commercial entitlement and secret-reference integration contracts with typed
  unavailable/refusal behavior where the selected edition lacks a provider.

Completion uses a real separately released service: install, become ready,
survive restart, diagnose failure, upgrade, roll back and remove without unmanaged
state. Shared substrate remains Community; paid implementations retain their
assigned homes. Broader enterprise providers belong to 1.2. Service choice does
not silently classify Lagrange AI or another unclassified product.

## Planned - 1.0 Production-supported release

Support named configurations with explicit, evidenced guarantees:

- durability, availability, consistency, recovery, balance and capacity contracts;
- stable service, SQL, upgrade and support policies;
- security appropriate to the declared network and tenancy model;
- supported AGPL backup/restore/PITR and measured disaster-recovery procedures;
  replica snapshots are not user backups; paid assurance orchestrates the same
  recovery API and adds recurring isolated restore/application checks;
- unique global secondary indexes with transactional uniqueness enforcement;
- supported index rebuild/backfill, restart/failover and write-amplification
  envelopes; and
- stable tuple-order, NULL, type and collation semantics exposed through SQL
  metadata and constraints.

Completion requires representative certification on named hardware/workloads and
measured recovery objectives. Support names the qualified transport profiles and
distinguishes availability from certification. 0.5 may already supply synchronous
non-unique maintenance; 1.0 adds uniqueness and production guarantees. Installed
services consume the 0.6/0.9 lifecycle and gain production compatibility,
diagnostics, support and operating guarantees.

## Planned - 1.1 Broader SQL compatibility

Expand the established contracts with partial and expression indexes,
`INCLUDE`/covering indexes and index-only scans, richer collation/operator
semantics, and broader PostgreSQL catalog/DDL compatibility, including supported
concurrent build behavior, window functions and sequences. Each admitted feature
needs public SQL and lifecycle evidence; the enumerated compatibility profile is
the completion boundary.

## Planned - 1.2 AGPL cross-region qualification and enterprise operations

Qualify named AGPL cross-region replication, durability, failover, locality and
recovery profiles through the existing cluster, placement and latency-group
owners. The Community implementation must identify real regions/failure domains
separately from measured latency groups, preserve safety under infeasible
constraints, and demonstrate useful regional efficiency and recovery on
physical machines. This does not assert that 0.4.0 supports cross-region use.

The external commercial offering separately supplies organization-wide policy
templates, approvals, drift/exception management, delegated identity and audit,
secrets/KMS integrations, fleet maintenance and service-release governance.
Measured traffic/cost attribution can be combined with provider rates, billing
reconciliation and approved change recommendations. Core retains ordinary
placement-policy enforcement, traffic visibility, efficient algorithms,
authentication, authorization, and the supported tenancy/isolation guarantees.

Completion names the distinct AGPL regional operating profiles and evidence,
and the commercial integration/management contracts. Enterprise services
consume the same public core operations; loss or expiry of a commercial
controller cannot disable replication, safety, ordinary recovery or current
policy enforcement. Lagrange Images remains an optional consumer, not a
dependency. The [Edition Matrix](edition-matrix.md) governs ownership.

## Planned - 2.0 Deeper distributed execution and planning

Extend the same service model with multi-stage plans, streaming exchange and
backpressure, deeper dynamic call composition, concurrent Cell invocations,
planner-initiated pushdown, richer typed SDKs, and provider-aware placement/cost
modeling. This release also owns keyed invocation and non-request source
extensions, richer external service/registry APIs and the native artifact-store
substrate beyond the earlier installation requirements.

Optional mixed-backend selection and adaptive network/timing policies belong to
this release, extending the independently qualified single-backend contracts.

Planning adds statistics/cardinality estimates, cost-based index selection,
index intersection/union and bitmap-style access, query hints and advisor tooling.

The complete Scenario B comparison is part of acceptance: data-dependent
sequential and fan-out graphs, strong valid TiDB/TiKV comparators, controlled
topology cost, movement, equivalent resource accounting and repeated paired
measurements. Implement the required composition first, then publish the result
even if it does not demonstrate the hoped-for advantage. Earlier bounded
demonstrations do not satisfy this full contract. See the
[Scenario B workload](https://github.com/psvensson/lagrange/blob/3b737ce7e1c818194f8188297dd175f6135e271e/docs/benchmarks/tidb-reference-scenarios.md#scenario-b-tidb-distributed-risk-decision).

## Planned - 2.1 Specialized search services

Deliver vector, full-text, spatial, embedding and related search capabilities as
explicitly classified services or access-path families. They retain their own
query, storage, update and recovery semantics rather than stretching the ordinary
ordered B-tree contract.

Completion requires public query behavior, installation/build/update/drop
lifecycle, restart/failure and representative performance evidence for each
admitted family. Edition and implementation-home classification must precede
implementation of any unclassified data-local AI service.

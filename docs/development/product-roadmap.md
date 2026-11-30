---
audience: development
documentClass: planning
---

# Lagrange Product Roadmap

This is the cross-edition view of one ordered release sequence. Every future
capability below has a numbered release home. Lagrange AGPL is a complete
self-managed runtime: locality and regional replication, safe recovery,
security, ordinary policy enforcement and standard telemetry remain open.
Commercial products govern, integrate and verify those mechanisms across
organizations without introducing a parallel core authority. Optional
Lagrange Images/Object Environment development tools are not required for
any enterprise feature; their own releases and licensing live in their
repositories. Publication and milestone acceptance
follow the preceding release. Independent bounded implementation may proceed
concurrently when consumed contracts are defined, with one writer per changing
interaction and ordered integration. A section assigns intended scope, not a
delivery date or a claim that its work is complete.

This file is visibility-only. The [AGPL feature map](agpl-feature-map.md) owns
allowed implementation scope and sequence in this repository. The
[edition matrix](../../edition-matrix.md) owns edition and implementation-home
boundaries. Pro and Enterprise implementation remains in the external commercial
repository; listing it here does not authorize implementation in the AGPL tree.

[Current capabilities and limitations](../current-capabilities-and-limitations.md)
is the checked-in support authority; [CHANGELOG.md](../../CHANGELOG.md) records
released changes. Existing components, an unmerged candidate, a passing focused
proof, a qualified release and a supported operating guarantee are distinct
states. The active epic and its original evidence establish detailed progress.
No status in this roadmap substitutes for that evidence.

## Release Sequence

| Version | Product outcome | Edition scope |
| --- | --- | --- |
| 0.4.0 | Original experimental-alpha programme baseline | Community |
| 0.4.1 | Original allocation for bounded correctness, byte-bound, assertion and claim repairs | Community |
| 0.5 | Standard HTTP/Hono authoring, remaining Queryable Core and practical-service journeys, measured comparisons and pilot-ready operation | Community |
| 0.6 | Safe managed OCI activation and native Call Cells | Community |
| 0.7 | Transport independence, NATS-only operation and effective static timing | Community |
| 0.8 | Veilid-only cluster operation | Community |
| 0.9 | Complete installable-service lifecycle, standard telemetry exports, diagnostics and support | Community core; Pro/Enterprise managed operations integrations |
| 1.0 | Production guarantees, global uniqueness, open backup/restore/PITR and paid recovery assurance | Community mechanisms; Pro recurring verification |
| 1.1 | Broader SQL and PostgreSQL compatibility | Community |
| 1.2 | Qualified AGPL regional operation and enterprise governance | Community regional/tenancy contracts; Enterprise organizational services |
| 2.0 | Deeper execution, optimizer, advanced artifact storage and full Scenario B | Community |
| 2.1 | Specialized search and data-local processing services | Community search substrate; AI edition remains unclassified |

The checked-in package version is **0.4.2** (`package.json`, reviewed against
main on 2026-11-30). This is a source observation, not evidence of current npm
publication or release qualification. The table preserves the approved
programme's original 0.4.0 baseline and 0.4.1 repair allocation without claiming
that 0.4.1 is the next package to publish. Those labels do not complete former
0.4 milestone obligations. Version 0.5 carries remaining 0.3.1/0.3.2/0.4 feature,
developer-journey and comparison acceptance alongside standard HTTP authoring
and existing pilot qualification. Original owners and applicable evidence remain in force. The
standing major-feature
[user-journey rule](../../test/guidelines/release-gate.md#major-feature-user-journeys)
governs useful public outcomes; this visibility document does not certify them.

## Baseline Through 0.3.0

The earlier roadmap's completed-component inventory is retained here as the
foundation for the numbered releases. It is not blanket certification of every
listed behavior under the current backend, topology or failure schedule. Read
the current capability page before relying on a specific operation.

Credit the published 0.3.0 implementation and the Scenario A framework/runtime
corrections merged in [PR #151](https://github.com/psvensson/lagrange/pull/151).
That implementation carries into later baselines. Historical branch receipts
and implemented proof-ID coverage are distinct from execution and qualification
on a current candidate.

| Foundation | Existing work carried forward |
| --- | --- |
| Topology workflow ownership | Single-writer `replica_operations`, managed split ownership, internal/load readiness separation, owner-required atomic transitions, committed cache-observation boundaries and removal of owner-dependency fallbacks |
| Transaction machinery | Coordinator and participant state, enlistment, prepare/decision durability, commit/rollback, recovery, read-your-writes, conflict detection, deadlines and cleanup; bounded current defects belong to 0.4.1 and remaining composed public acceptance to 0.5 |
| Schema migrations | System schema definitions and versions, bootstrap migrations, internal ALTER TABLE, user migration workflow, dual-write compatibility, backfill, cutover, rollback, restart recovery and migration diagnostics |
| Operational visibility | Metrics, admin CLI, health probes, diagnostics APIs, `EXPLAIN DISTRIBUTED`, cluster/partition/CDC views, correlation IDs and diagnostic sampling; generic application live-query completion remains assigned to 0.5 |
| Failure and regression apparatus | Deterministic regression ladder, scenario SQL ownership guard, distributed harness, node/seed restart, join and failure cases, network partition, disk-full and slow-follower cases, chaos, sustained load, visibility, WASM failover, seven-node scenarios, baseline comparisons and invariant checks |
| Deployment and development substrate | Docker and Helm scaffolding, bootstrap/join/admin surfaces, programmatic runtime, iterator/stage/plan modes and manifest-based WASM deployment |
| Debugging substrate | Debug sessions, breakpoints, snapshots, DAP, DWARF mapping, replay, plan diagnostics and playback |
| Service substrate | Unified lifecycle, built-in runtime services, kernel-internal and WASM providers, immutable Artifact/Binding/Cell records and existing service SQL; managed OCI execution remains a 0.6 deliverable |
| Query execution substrate | Distributed planner, parallel coordinator, merge engine and strategy selection; SQL support is limited to the tested subset in the capability page |
| Replica-recovery substrate | raft-rs cutover, partition snapshots/catch-up, progress-proven learner promotion and existing failure detection/reintegration; snapshots are not the 1.0 backup product |

## Published 0.4.0 Baseline

Credit published 0.4.0 implementation and its JSON-object HTTP-body correction.
This is a release baseline, not blanket closure of the former practical-service
and comparison milestone. The allocations below preserve unfinished acceptance
and its existing owners rather than relabeling publication as completion.

## Phase 0.4.1 - Bounded Correctness And Claim Repairs

The existing stabilization and bounded feature owners complete the selected
correction slice on the published baseline. Shared setup and valid existing
evidence are reused. This release does not discharge the whole Queryable Core epic,
stabilization Q17 or the full distributed service milestone.

| Requirement | Edition | Release outcome |
| --- | --- | --- |
| Installed consumer usability | Community | Supported artifacts boot in a clean consumer environment and complete their declared SQL/restart or authoring/build/basic-deployment use, using actual artifact bytes |
| Release integrity | Community | Selected binary/npm/container corrections, current Docker Hub overview and immutable post-publication identity/content/consumer confirmation |
| Complete admitted generic results | Community | Include every admitted contribution or return an explicit bound error; an internal result limit cannot silently discard contributions |
| Early partial byte bounds | Community | Enforce the declared byte limit before oversized partials consume the protected resource |
| Capability truth | Community | Current operational and compatibility guidance matches the measured correction scope and names unfinished behavior explicitly |
| Honest comparison and checks | Community | Correct unsupported performance claims and stale assertions without presenting repair checks as completed physical comparative qualification |
| Major-feature journey rule | Community | Existing specifications and Quest evidence show useful public outcomes; the bounded historical inventory does not turn every old capability into a new release gate |
| Operation integrity and reliable formation | Community | Preserve distinct read/decision/effect outcomes across ownership boundaries, causally read-only observation, revision-fresh role publication, exact continuation/cleanup custody, CDC contender fairness and bounded delivery cost, and three consecutive fresh three-node formation and user-table routability runs |
| Selected bounded repairs | Community | Independently verified corrections may ship without claiming that their wider feature or service acceptance passed |

The 12 November correction plan extends the existing operation-integrity owner
with exact candidate/proof binding, CDC source-image occurrence completion,
replica generation fencing, physical retained-read custody and truthful PG
descriptions. Current locking-read promises require authoritative reservations
or explicit unsupported behavior. Canonical census/checkpoint recovery retains
its existing owners. Preserve completed seals; new bounded successors and WIP
composition require their own applicable proof before the unchanged formation
journey can establish integrated acceptance.

Missing feature journeys retain their existing owner and assigned version.
Completion claims still require the existing proof and release authorities.
Full URL/raw-byte preservation, awaited application handlers and the new Hono
authoring contract belong to 0.5; the published JSON-object body repair is not
reopened here.

## Phase 0.5 - Standard HTTP Services And Pilot-Ready Operation

This milestone carries unfinished Queryable Core, practical-service,
developer-journey and comparison obligations into one release with standard
HTTP authoring and the existing pilot operating envelope. The scope map retains
the original row IDs and acceptance owners. Independent implementation does not
create parallel release tracks or weaken the composed acceptance.
Only unfinished acceptance moves: existing index, locking-read and live-query
implementations and accepted evidence remain credited. The HTTP-authoring
change authorizes no additional Queryable Core feature scope.

### Queryable Core Completion

The existing Queryable Core epic owns its feature acceptance
and consumes stabilization, service and comparison evidence through their existing
owners. Credit delivered components; prove the claimed combination on one candidate.

| Requirement | Edition | Release outcome |
| --- | --- | --- |
| Inherited public SQL and transaction correctness | Community | Stabilization owners complete expression/constraint/routing/session repairs and prove admitted visibility, contention, commit/abort, restart and follower behavior; global uniqueness remains 1.0 |
| Transaction uncertainty and retry contract | Community | Preserve durable decisions, distinguish acknowledged, known-abort, outcome-unknown and recovered states, and retain the correct public retry boundary |
| Current-candidate Scenario A regression | Community | Use PR151's merged ordinary-SQL workload and runtime corrections; exercise current-core guarantees with actual semantic receipts and honest performance observations |
| Representative public WASI service | Community | Existing service owners and stabilization Q17 retain the bounded public distributed business/failure journey as distinct acceptance within the expanded 0.5 service milestone |
| Inherited operating acceptance | Community | Stabilization owners complete remaining internal ingress, diagnostic, queue, durable retention/replay and recovery obligations with useful progress and cleanup |
| Typed persisted keys and tuples | Community | One type-aware order, exact boundary representation, declared primary-key metadata and compound-key narrowing beyond an implicit `id` convention |
| Local ordered index DDL | Community | Ordinary and compound `CREATE INDEX` / `DROP INDEX`, with a defined B-tree family and typed refusal for unsupported kinds |
| Compound access-path semantics | Community | Correct left-prefix and equality-prefix-plus-range behavior, with explicit NULL/type/collation rules |
| Non-unique global secondary indexes | Community | Partitioned and replicated index datasets, one selected maintenance contract, resumable backfill, restart-safe lifecycle and failure state |
| Safe index reads and fallback | Community | An unavailable or insufficiently current index cannot omit valid base-table results; use the owned safe fallback when eligibility is not proven |
| Planner and catalog visibility | Community | Explain selected/rejected indexes; inspect definitions, build/backfill progress and failures through ordinary SQL/catalog surfaces |
| PostgreSQL locking reads | Community | Preserve `SELECT ... FOR UPDATE` in the canonical AST and enforce the supported fail-fast distributed reservation, cancellation, timeout, release and recovery contract; broader modes require a scope decision |
| Generic push-backed live queries | Community | Ordinary application queries, partition-scoped CDC dependencies, equivalent-interest coalescing, gap-free snapshot/frontier handoff and topology changes |
| Live-query maintenance | Community | Incremental deltas for supported plans and event-triggered re-execution/reset for other plans; idle change discovery performs no repeated data reads |

Global unique secondary indexes belong to 1.0. An optional access path may
change performance but may not weaken base-table correctness. The owner contracts
remain [PostgreSQL Locking Reads](../../architecture/postgres-locking-reads.md)
and [Live Query Data Plane](../../architecture/live-query-data-plane.md).

User journeys establish actual index engagement and complete results in the same
execution, distributed locking authority, and the real SQL/CDC snapshot and
occurrence handoff. Empty live results retain future dependencies; bounded
pressure or reset/reconnect handling must restore useful results. Existing
certification and release owners accept the integrated candidate and published
consumers. Full qualified comparison also belongs to 0.5 through its existing
owner; current promised SQL or transaction defects belong to bounded 0.4.1
repairs and cannot wait for comparative qualification.

### Standard HTTP Authoring And Practical Services

Hono owns routing, middleware and HTTP responses through a standard Fetch
entrypoint. A request-scoped Lagrange SDK makes distributed operations explicit
while runtime owners enforce capability authority and invocation limits. This
becomes the single canonical authoring path and consumes the existing operation,
artifact and lifecycle contracts.

| Requirement | Edition | Release outcome |
| --- | --- | --- |
| Standard HTTP service API | Community | Hono/Fetch `Request -> Promise<Response>`, complete admitted URL/header/body preservation, awaited responses, explicit request-scoped calls and host-enforced service authority; pinned-toolchain proof precedes compatibility claims |
| Typed per-call selector narrowing | Community | Call arguments bind declared parameter slots without arbitrary caller SQL or selector concatenation |
| Paging or streaming beyond one shard batch | Community | Explicit page identity, backpressure, budgets, cancellation/deadlines and deterministic reduction |
| Bounded structured partials | Community | Versioned canonical encoding, size limits and defined duplicate-key/merge behavior |
| Multi-operation service dispatch | Community | Standard module-bundled output and examples expose multiple operations through the existing execution owners and canonical HTTP adapter |
| Complete developer journey | Community | Build, publish, deploy by registered immutable artifact identity, invoke and update through a stable public endpoint; deployment never loads local source or local artifact files |
| Public-path physical evidence | Community | Multi-machine Hono/WASM-over-HTTP behavior, local-data execution and reproducible resource/performance evidence against a strong conventional baseline |
| Complete Scenario A SQL comparison | Community | Both products satisfy the independent semantic contract; matched-budget and architecture-native accounting, open-loop latency, repeated paired runs and honest statistical results |

Scenario A measures the ordinary database cost without substituting WASM or a
custom service for SQL work. Its existing owner can advance independently of
Hono within the same 0.5 release; service comparisons depend on the accepted
HTTP/execution path. Both comparisons require actual GCP or registered
physical-lab measurements, not modeled results. A result favoring the baseline
is valid. Full dynamic-graph Scenario B remains assigned to 2.0 with its
deeper-composition prerequisites. Hono source compatibility does not imply
arbitrary WASI HTTP component or Node middleware support.

### Pilot Operations

| Requirement | Edition | Release outcome |
| --- | --- | --- |
| Core cluster security | Community | Cryptographic peer authentication and encrypted node transport, plus ingress/PG authentication, SCRAM and TLS for the selected pilot driver/network profile |
| Usable deployment | Community | Cluster init/start/join, compose and Helm paths with persistent state, readiness admission, cleanup and reproducible fresh-clone onboarding |
| Practical authoring and debugging | Community | Coherent programmatic/CLI publish, deploy and scale workflow; artifact-backed development install, Hono scaffold/defaults and WASM rebuild/publish/activation loop; getting-started and indexed-query examples, query execution tracing and `EXPLAIN EXECUTION` |
| Recovery and log lifecycle | Community | Complete inherited retention obligations through the stabilization owner and qualify delivered bounded-log and message-group compaction mechanisms under the declared pilot topology, load, multi-machine soak, node-loss, replica-rebuild and recovery profiles |
| Data adoption | Community | Resumable load, shadowing, parity, cutover, rollback and exit tooling |
| Driver and SQL compatibility | Community | Named, tested PostgreSQL-driver/SQL matrix; unsupported authentication and SQL modes are explicit |
| Upgrade and operating envelope | Community | Supported topology/capacity bounds and executable upgrade/downgrade rehearsals for named release pairs |
| Operator view | Community | Correlated request, shard, partial, placement, retry and failure diagnostics; inspect index and live-query dependency/frontier state |
| Working pilot latency groups | Community | Automatic group formation and membership changes, group-aware routing/placement, representative traffic propagation and explainable locality diagnostics under the declared pilot topology and failures; geographically qualified cross-region profiles remain AGPL 1.2 |

The pilot's execution/cancellation work reuses worker-hosted guests and proves
the actual synchronous SQL/control-loop boundary, native hook feasibility and
generation-safe cleanup. Execution stop, resource release and durable outcome
remain distinct. Replay and retention extend the existing atomic statement
outcomes and TX1 owners, with safe retirement horizons and explicit refusal of
expired identities; the WIP retention plan must first be reconciled with main.

0.5 owns the decision and proof for stronger consistency or conditional writes
only when the admitted journey needs them. Independent WAL pins do not create a
global read cut, and a partition epoch cannot substitute for a read version.
Unrequired modes remain unsupported. PG cancellation and any table-valued call
alias use canonical authorization and a stable result contract, with actual
driver/pooler qualification; current description repairs remain in 0.4.1.

Security is required on the supported transport in 0.5. It does not wait for
NATS or Veilid. Standard telemetry exporters are AGPL work in 0.9;
enterprise-managed retention, fleet analysis and integrations are separate.
Core authorization and necessary tenant isolation remain AGPL; enterprise
identity federation and organization policy administration are 1.2 services.
Query, standard HTTP/service, comparison and operating acceptance remain
separate obligations within the same milestone; completing one does not waive
the others.

At 0.5, choose the first production workload and review whether OCI and all
alternative transports must precede 1.0. Until an explicit coordinated version
reallocation changes the scope map, 0.6-0.9 retain their current homes and remain
chronological predecessors. This review alone does not accelerate 1.0.

## Phase 0.6 - Safe Managed OCI And Native Call Cells

This release establishes the minimum complete, safe runtime lifecycle consumed
by native calls. Its package, compatibility, identity and health prerequisites
are included here; 0.9 expands the customer product surface around that runtime.

| Requirement | Edition | Release outcome |
| --- | --- | --- |
| Verified managed activation | Community | Signature/digest-verified acquisition of a pinned revision, runtime/media-type discrimination, compatibility/dependency and configuration preflight, pull/create/start/inspect/stop/remove and exact-instance replacement |
| Identity and health | Community | Authenticated service/revision/Cell identity, activation leases, endpoint/log integration and readiness evidence through ordinary lifecycle owners |
| Required request continuity | Community | Provider-neutral route recovery, receiver revalidation and idempotent managed-result visibility required by native invocation; no second OCI routing/retry owner |
| Native invocation seam | Community | `ServiceRuntimeLifecycle.invoke()` dispatches to `OciContainerDriver.invoke()` through a node-local authenticated application-initiated broker stream |
| Code-first native SDK | Community | Source-level operation handles generate immutable Artifact/Binding/export identity and outbound-call authority; no closure shipping |
| Shared execution semantics | Community | Handler-originated and direct calls converge on `CallCellInvoker`, destination-local replica reads, emit/reduce, deadlines, budgets and typed outcomes |
| Native workload qualification | Community | A genuine native dependency runs across partition hosts, survives named worker loss honestly and conforms from a second materially different language/runtime |
| Fresh-clone acceptance | Community | Identity, authorization, locality, result visibility, failure negatives, teardown and documented replay/ambiguity semantics are exercised end to end |

Native process globals and loaded models are disposable cache. Exactly-once
managed-result visibility does not make arbitrary external side effects exactly
once. The contract is [Native OCI Call Cells](../../architecture/native-oci-call-cells.md).

## Phase 0.7 - Transport Independence And NATS

Complete these steps in order on an accepted stable-core baseline:

1. **N0:** finish the physical multi-host baseline, per-peer/message-class and
   pressure attribution, and desired-versus-effective timing observations.
2. **N1:** isolate the narrow peer-link interaction while preserving WebSocket
   identity, delivery, ACK/correlation, cancellation, pressure and retry semantics.
3. **NATS-only:** prove formation, SQL/services, replication, CDC, snapshot/bulk
   transfer, split/merge, restart, broker loss and seed loss with direct inter-node
   WebSocket paths disabled.
4. **Effective static timing:** prove that declared Raft profiles control actual
   behavior and remain correct within their measured latency/pressure envelopes.

All four are Community scope. `MessageRouter` retains semantic authority; a
transport adapter owns physical framing and link behavior. Component tests on
two workers do not certify a three-host network. Dynamic timing adaptation and
optional mixed-transport policy are assigned to 2.0.

## Phase 0.8 - Veilid-Only Cluster Operation

Community scope: the complete cluster workload operates over Veilid alone,
including bounded frame/bulk transfer, private-route establishment and renewal,
backpressure, effective timing, formation, recovery and snapshot catch-up.
Acceptance disables alternate inter-node WebSocket and NATS paths. Mixed
transports are not required for correctness or availability of this mode.

This release consumes 0.7's transport and timing contracts and publishes its
measured capacity and latency envelope. It does not claim general cross-region
support; named regional profiles are assigned to AGPL qualification in 1.2.

## Phase 0.9 - Installable Service Product Platform

A separately released service must install, become ready, survive restart,
expose useful diagnostics, upgrade, roll back and remove through the common
lifecycle. This is one versioned product milestone, building on 0.6.

| Requirement | Edition / implementation | Release outcome |
| --- | --- | --- |
| Stable manifest and validation contract | Community / AGPL | Versioned identity/runtime/capability/configuration, dependency and compatibility declarations, including startup/readiness/liveness probes |
| Catalog and reconciliation | Community / AGPL | Desired/actual state, immutable revisions, durable typed failures, installation reconciliation and inspectable progress |
| Complete lifecycle and rollout API | Community / AGPL | Install/start/stop/upgrade/uninstall hooks, idempotent install/status/remove, health-gated rolling/canary/all-at-once rollout and rollback |
| Stable service APIs | Community / AGPL | Replicated service state, supported CDC subscriptions, admin surface registration, capability enforcement, topology introspection and structured event emission |
| Registry and acquisition UX | Community / AGPL | Complete OCI registry add/list/remove with priority/auth, digest/signature trust, mirrored and air-gapped operation, consuming the 0.5 development-install path and 0.6 verified acquisition |
| SQL and CLI operations | Community / AGPL | Service install/upgrade/remove/list/status, service revision/instance views and registry management through the normal public surfaces |
| Diagnostics and support | Community / AGPL | Health/metrics contributions, bounded customer-inspectable support bundles and explicit secret/payload redaction |
| Telemetry contributions | Community / AGPL | Customer-controlled export plumbing, separate from licensing and entitlement validity |
| Standard observability and export | Community / AGPL | Prometheus/OpenTelemetry-compatible metrics/traces, placement explanations, traffic/resource counters and locally controlled export |
| Managed observability | Pro / External commercial | Managed retention, fleet-wide correlation, reporting and supported operations across deployments |
| Entitlement and edition controls | Pro/Enterprise / External commercial | Offline-capable signed entitlement assertions, edition requirements, activation checks and safe typed grace/expiry behavior |
| Commercial provider integration contracts | Community seams; external commercial providers | Defined capability discovery and secret-reference/policy integration; unavailable paid providers fail explicitly rather than being presumed implemented |

The complete enterprise identity/policy/secrets providers remain 1.2 work.
0.9 mirroring and air-gapped use can consume ordinary registries; the advanced
in-cluster native artifact store is assigned to 2.0. A real separately released
service is the acceptance consumer; Lagrange AI is a possible consumer only
within its eventual edition classification.

## Phase 1.0 - Production Guarantees

| Requirement | Edition / implementation | Release outcome |
| --- | --- | --- |
| Supported operational guarantees | Community / AGPL | Named durability, availability, consistency, failover, recovery and topology-convergence contracts on measured hardware/workloads |
| Capacity and placement guarantees | Community / AGPL | Supported data-plane scale, bounded queues/resources, feasibility-qualified placement balance and large-scale certification |
| Recovery and log guarantees | Community / AGPL | Qualified checkpoint, snapshot transfer/install, compaction/retention and restart/rebuild behavior, including acknowledged-write reconciliation |
| Stable compatibility policies | Community / AGPL | SQL/service/driver, upgrade/downgrade and supported transport-profile contracts |
| Global unique indexes | Community / AGPL | Synchronous transactional index maintenance participates in commit correctness and enforces global uniqueness |
| Production index guarantees | Community / AGPL | Supported NULL/type/collation contract, rebuild/backfill under failure, write amplification and recovery/pressure bounds |
| Consistent snapshot service API | Community / AGPL | Cluster-consistent barriers and snapshot contracts consumed by supported recovery mechanisms and optional managed verification |
| Backup, restore and PITR mechanisms | Community / AGPL | External storage, backup integrity, restore into fresh/compatible clusters, point-in-time recovery and measured recovery guarantees through the public operating path |
| Verified recovery operations | Pro / External commercial | Scheduled isolated application restores, declared-check execution, retained measured recovery evidence and fleet orchestration |
| Supported installed services | Community core; commercial products externally | Production security, compatibility, diagnostics, upgrade/rollback and operating guarantees over the 0.9 lifecycle |

Replica snapshots remain distinct from customer backups. A support statement
names its edition, tested configuration, failure envelope and original evidence.

## Phase 1.1 - SQL Breadth And PostgreSQL Compatibility

Community scope follows the Queryable Core access-path foundation completed in
0.5 and the 1.0 invariants:

- partial and expression indexes;
- `INCLUDE` / covering-index syntax and index-only scans;
- richer collation and operator semantics;
- broader PostgreSQL index catalog and DDL compatibility, including concurrent
  builds where the guarantees can be preserved;
- broader `information_schema` and `pg_catalog` compatibility;
- window functions, sequences and other explicitly tested relational conveniences.

## Phase 1.2 - Regional Qualification and Enterprise Governance

Regional correctness is an AGPL outcome; organization governance is a
distinct external commercial outcome in the same numbered release. Neither
is supported on the published alpha merely by being planned.

| Requirement | Edition / implementation | Release outcome |
| --- | --- | --- |
| Regional operating profiles | Community / AGPL | Named physical cross-region latency, placement, replication, availability and recovery contracts with measured fault and traffic behavior; observed latency groups are not geographic or sovereignty labels |
| Core supported tenancy | Community / AGPL | Basic roles, authorization, tenant isolation and resource limits wherever claimed by the supported multi-tenant profile |
| Identity and policy governance | Enterprise / External commercial | SSO/SCIM/group synchronization, organization-wide policy inheritance, delegation, approval, drift/exception tracking and audit retention |
| Secrets and compliance integrations | Enterprise / External commercial | KMS/secrets providers, organization-specific evidentiary controls and supported enterprise identity workflows; base security remains open |
| Fleet and release governance | Enterprise / External commercial | Supported multi-deployment upgrades, publisher/dependency policies, promotion approval and revision inventory over the ordinary 0.9 lifecycle |
| Cost and regional policy administration | Enterprise / External commercial | Provider price/billing integration, attribution/chargeback, budget owner policy, approved changes and measured financial outcomes; core owns locality and placement |
| Optional Images integration | External open development companion; public AGPL integration | Images/Object Environment may contribute app-specific recovery or Project metadata but cannot be required to install or operate Lagrange Enterprise |

## Phase 2.0 - Deeper Distributed Execution

| Requirement | Edition | Release outcome |
| --- | --- | --- |
| Multi-stage execution | Community | Deeper data-dependent call composition, streaming exchange/backpressure, concurrent Cell invocation and planner-initiated pushdown |
| Expanded SDK and runtime placement | Community | Richer typed handles across WASM/native providers, additional host providers and activation/image/warm-cache/locality cost modeling without new scheduling authority |
| Advanced invocation sources | Community | Keyed actor routing and the remaining change/time/once/boot/pushdown sources through existing Cell owners; basic named calls remain established by earlier releases |
| Optimizer | Community | Statistics, cardinality estimates, cost-based index choice, intersection/union/bitmap access plans, hints and index recommendation tools |
| Full Scenario B architecture comparison | Community | Local-only, one-remote, sequential and fan-out graphs, controlled topology cost and movement, strong valid TiDB/TiKV implementations, independent oracle and repeated paired evidence |
| Advanced network policy | Community | Optional mixed transports and dynamic per-group timing adaptation, each preserving the standalone transport contracts and measured authority boundaries |
| Native artifact store | Community | Artifact metadata/version/object tables, immutable blob chunks, replicated `sys-artifact-store`, bounded streaming, node-local cache, internal acquisition preference and reference-counted GC |
| Native registry interoperability | Community | Optional OCI Distribution API over the native artifact store, with ordinary OCI identity and trust semantics |

Scenario B's full graph ladder depends on this release's deeper composition.
The initial comparison uses immutable preloaded histories and a single region
before controlled latency experiments. Earlier limited demonstrations do not
complete this milestone. The artifact store extends distribution of immutable
bytes; it does not create a second service lifecycle.

## Phase 2.1 - Specialized Search And Data-Local Processing

| Requirement | Edition / implementation | Release outcome |
| --- | --- | --- |
| Vector, full-text and spatial search | Community substrate / AGPL | Separate specialized access paths or services with their own semantics and storage contracts |
| Embedding service | Community substrate / AGPL | A specialized service workload consuming the ordinary installation and runtime contracts |
| Local summarization | TBD / not yet classified | Version home is 2.1; implementation waits for an explicit edition and implementation-home decision |
| Local anomaly detection | TBD / not yet classified | Version home is 2.1; implementation waits for an explicit edition and implementation-home decision |
| Local semantic filtering | TBD / not yet classified | Version home is 2.1; implementation waits for an explicit edition and implementation-home decision |

Specialized search is separate from the ordered B-tree family. Assigning an AI
feature to 2.1 does not classify its edition or authorize it in the AGPL repo.

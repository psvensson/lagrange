# Minimal Deployment Surface

This document owns the selected architecture for collapsing Lagrange's
mechanism-first deployment surfaces into three nouns: **Artifact**, **Binding**,
and **Cell**. It describes the implemented public deployment contract rather
than the development history that produced it. It is the sealed contract for
the call surface — the `run`/`reduce`/`emit` WIT interface, the reduce-lease
coordination model, and the binding-declared statement selector — that the
service execution model in [`architecture.md`](../architecture.md) and the
developer-facing [execution semantics](../docs/execution-semantics.md) build
on.

## Scope and edition boundary

The artifact, binding, reconciliation, placement, and runtime substrate are
Community/AGPL work. Paid services, entitlement, tenant isolation, secrets/KMS,
and commercial policy implementations remain external consumers, not work
defined by this contract.

## Selected model

### Artifact

An Artifact separates immutable deployment declaration identity from OCI payload
identity. The bindable declaration is the installed `package_id` plus the
SHA-256 digest of its exact canonical normalized manifest; the manifest pins the
OCI object by its own digest. Runtime kind selects an execution strategy; it does
not select a packaging or catalog path. An artifact exposes stateless handlers.
The external manifest declares, for every export:

- one unique export name;
- one stable interface identifier.

The interface identifier types the artifact boundary without prescribing which
Binding source may call it; source-to-interface compatibility belongs to the
Binding contract. Replication, placement, and table authorization are not
Artifact properties. The sole Artifact contract is schema v3. Ingress,
normalization, durable catalog replay, scaffolding, and runtime binding all use
that same contract; other schema versions are not decoded.

Manifest fields are the runtime-neutral canonical vehicle for executable
identity and interfaces. Schema v3 carries only executable identity and
interfaces; no second declaration authority is active.

### Runtime access policy

Table authorization is durable control-plane configuration managed separately
from Artifacts and Bindings. It may be changed without rebuilding an Artifact,
rewriting a Binding, generating a lock file, or running an ingestion pipeline.
The policy owner resolves the authenticated tenant, principal/service identity,
operation, and canonical table identity at the point of access and fails closed
when no rule authorizes it.

Observed reads and writes are not authority. The existing runtime access metrics
path publishes direct, time-bounded observations that the existing
runtime-service policy converts into data-affinity weights. Those observations
may decay, move placement, and improve locality, but they never generate or
promote manifests, Bindings, or access-policy rows.

### Binding

A Binding is the durable user declaration of execution intent. Both supported
schemas bind an installed `package_id` and the digest of its exact normalized
manifest. Schema v2 also stores an authored `export_name`, corresponding to:

```text
on <source> run <package-id>@<manifest-digest>#<export>
```

Schema v3 instead stores `interface` and `handler_id`; the runtime derives the
fixed component export from the interface. OCI-digest shorthand is not part of
either Binding contract.

Each generation is immutable, versioned, replicated, and carries source-typed invocation
configuration, budgets, and owner-derived capabilities. It carries neither
table authorization nor Cell replica shape. The closed source vocabulary is
`request`, `change`, `call`, `pushdown`, `time`, `once`, and `boot`; each source
has one fixed execution semantic. `call` and `pushdown` Bindings are durable
registrations, while individual statement calls and query plans are transient
invocations rather than Bindings.

`DeploymentBindingOwner` currently accepts schema v2 and schema v3. Both have
the exact root `schema_version`, `name`, `target`, `source`, and `budgets`;
unknown fields are invalid at ingress and durable replay. Schema v2 accepts
these closed source variants and interfaces:

| Source | Exact source fields | Artifact interface |
| --- | --- | --- |
| `request` | `kind` plus either `method` in `DELETE|GET|PATCH|POST|PUT` and exact static `path`, or a mount `path_prefix`, optional `host`, and optional `method` | `request_v1` |
| `change` | `kind`, lexical unique `operations`, lexical unique `tables` | `change_v1` |
| `call` | `kind`, registration `name`, optional declared partition-local `statement`, optional typed selector `parameters` | `call_v1` |
| `pushdown` | `kind`, registration `name`, optional declared partition-local `statement`, optional typed selector `parameters` | `pushdown_v1` |
| `time` | `kind`, `interval_ms` in `1..86400000` | `time_v1` |
| `once` | `kind` | `once_v1` |
| `boot` | `kind` | `boot_v1` |

Schema v3 supports `request` and `call` with the same source shapes, mapping
them to `request_v2` and `call_v2`. Its target is exactly `package_id`,
`manifest_digest`, `interface`, and `handler_id`; `export_name` is forbidden.
The handler identifier selects the generated dispatch-table entry. The fixed
exports are `handle-request` for requests and `run`/`reduce` for calls, with the
handler identifier as their leading argument (`wit/world.wit`,
`world service-cell-v2`). The default source DSL still emits schema v2 and the
Hono/code-first path emits schema v3. The optional `requireSuccessorArtifact`
guard is not enabled by the current production lifecycle or CLI composition;
it must not be read as a blanket rejection of schema v2.

Request mounts normalize an omitted host to `*`, match a path prefix at segment
boundaries, and allow an omitted method or `ANY` to cover all methods. Mount and
exact-path fields cannot be mixed. The Binding owner rejects overlapping
request mounts across other Binding names in the same tenant.

Change-source `tables` select which change events invoke the handler; they do
not authorize handler reads or writes. Artifact capabilities are derived and
stored lexically by the owner, never accepted as caller authority. Budgets are a
closed set of safe-integer limits: CPU `1..60000` ms, wall time `1..300000` ms
and not below CPU, memory `1..1073741824` bytes, input/output `0..16777216`
bytes each, and context `0..67108864` bytes. The per-invocation batch bound for
`call` and `pushdown` Cells is likewise a Binding-declared limit; an invocation
whose declared statement exceeds it fails closed with the typed
`budget-exhausted` refusal.

`call` and `pushdown` sources may declare an optional partition-local
`statement`: one SQL string selecting and grouping the rows each shard's `run`
export receives as its bounded batch. A `pushdown` invocation is the declared
statement itself; it carries no arguments channel, and the shared `call-cell`
`arguments` parameter is the empty JSON object. A `call` invocation pairs the
declared statement with a transient arguments JSON payload. A `call` or
`pushdown` Binding without a declared statement is a valid durable registration
but is not invocable. Statement validity is not the Binding owner's domain;
compilation neither parses nor executes it.

The call-context host interface for `call` and `pushdown` Cells is
`lagrange:cell/call-context`: bounded `emit` of partials under a key,
`call-bounded` nested invocation of a declared export, and the `run`/`reduce`
export pair, with guardrail failures returned as typed `deny-code` results.
`reduce` executes on any replica of the reducing service that holds the reduce
lease; replica replacement re-leases and recomputes without a visible
intermediate. The contract requires exactly-once visibility of the final
reduced result — one atomically published snapshot per complete partial set, as
in the coordination-table lease plus atomic result-snapshot exchange
(`src/runtime/sql-query-loop-parallel-reduce.js`) — not exactly-once reduce
execution. `call-context` v1 carries no `capability: func(u32) -> s32` import;
the request world's `lagrange:cell/context` keeps its own probe unchanged. A
typed capability enum derived from the `CONFIGURE SERVICE ACCESS` grammar
replaces the untyped u32 probe when the catalog exists; until then undeclared
operations fail closed with typed `deny-code`, and Binding-declared budgets and
owner-derived Artifact capabilities remain the only authorization inputs.

`DeploymentBindingOwner` derives one tenant-scoped logical identity, begins at
generation 1, and stores a digest of each canonical Binding. Repeating the
latest identical declaration replays that generation. A changed declaration
under the same source identity appends generation N+1; request route/mount
identity and call registration name remain stable. Changing the source identity
under an existing Binding name returns `binding_conflict`. Existing generations
are not overwritten, and there is no mutable `active` flag or Binding deletion
path. Authenticated `CREATE BINDING $1` is the Binding ingress. The
`service_bindings` table is internally CDC-propagated declaration state that
wakes reconciliation. Binding compilation derives desired state; it does not
directly execute a runtime service.

### Cell

A Cell is a derived running actual: a placed, disposable instance of a stateless
handler plus a local materialization of its table-backed context. Users never
declare Cells. A Binding-derived `service_definitions` row is desired state, not
a Cell; its placed `services` rows are replica actuals, and the name Cell applies
only when the existing runtime lifecycle has made such an actual ready and
running. This distinction prevents planning or placement alone from being
reported as runtime activation.

The existing `service_definitions-p1` leader remains the single planning owner.
It reconciles immutable Binding lineage into desired state through
`ServiceDefinitionsOwner`; `RuntimeServiceRebalancerOwner` admits active desired
rows, instantiates one `UnifiedRebalancer` per admitted service, and that
rebalancer owns placement into `services`. `ServiceRuntimeLifecycle` and
`RuntimeDriverRegistry` remain the only runtime-start boundary. Cell vocabulary
does not add a table, scheduler, replica owner, or runtime lifecycle.

Cell activation admits request, change, time, once, boot, call, and pushdown
Binding lineage. The planning owner level-triggers each matching inactive
derived row to `status = active`, preserving its service identity, pinned
runtime descriptor, Binding lineage, and canonical projection. Its stored
`replica_count = 0` is a non-authoritative sentinel. The runtime-service policy
recognizes Binding lineage and derives target, minimum, maximum, topology,
capacity, and data affinity directly from system policy. One shared projection
exposes that effective target to the rebalancer, admin, CLI, and discovery
readers without writing a generated count back to desired state.

Service state is context-as-table. Cells do not introduce a per-Cell store or
claim local context materialization before a genuine runtime is ready. Cell
capacity is a policy output, not application intent. Changes to Cell capacity
do not alter partition/message-group quorum ownership; partition replication
remains governed by its kind-specific policy.

### Invocation Routing

`RequestBindingRouteResolver` filters the current ready actuals, sorts their
stable service identities, hashes `invocationId` with SHA-256, and selects by
modulo over that ordered set. This provides deterministic distribution for one
ready-actual snapshot. It does not provide actor-key affinity, minimal remapping,
or strict ownership across topology changes.

Bootstrap creates the system-table/message-group partition actuals and seeds
definitions for `sys-admin-meta`, `sys-wasm-meta`, and `sys-postgres-wire` with
zero replicas. The system partitions provide the replicated catalog,
Binding/desired-state tables, and planning leadership. The admin query/cache
adapter runs in-process; the two meta definitions have no startable runtime
module. PostgreSQL wire has a working runtime module but requires explicit
operator activation for authenticated ingress. The Cell contract adds no seed
registry, no new built-in, and no Binding-derived user Cell to that bootstrap
set. Partitions preserve their kind-specific data-plane path.

## Selected owner map

| Concern | Selected authority | Contract action |
| --- | --- | --- |
| External artifact shape | `external-service-manifest.js` | Carry executable identity and typed export interfaces in the sole schema-v3 contract; reject caller-owned Cell replication and table access declarations. |
| Artifact resolution | Installable OCI artifact resolver | Reuse unchanged. |
| Immutable bindable Artifact identity | `ServiceInstallCatalogOwner` / `service_packages` | Derive and verify `manifest_digest` from the exact immutable `normalized_manifest`; never select a declaration by OCI digest ordering. |
| Lifecycle ingress | Authenticated lifecycle SQL, consumed by the CLI | Extend with parameterized `CREATE BINDING $1`; no binding-specific side channel. |
| Immutable Binding declarations | `DeploymentBindingOwner` / `service_bindings` | Validate target, invocation trigger, and budgets; carry no table authorization or replica intent and expose no generic mutation path. |
| Runtime table authorization | One direct control-plane access-policy owner | Authorize exact runtime accesses from durable policy configured independently of Artifact and Binding lifecycles; do not generate declaration files from observations. |
| Observed service-to-data affinity | Existing service partition access metrics/publisher and runtime-service policy | Feed fresh, decaying read/write observations directly into placement weights; observations never become authorization. |
| Desired runtime service | `service_definitions` and its existing planning leader | Compile supported Bindings as lineage-bound inactive zero-replica desired rows; direct user declaration writes are not accepted, and the Cell desired-state activation owner controls activation. |
| Cell desired-state activation | `ServiceDefinitionsOwner` under the existing `service_definitions-p1` planning leader | Level-trigger only explicitly enabled source kinds to active desired state without writing a target count; preserve immutable Binding lineage and keep later sources inactive. |
| Placement and replica lifecycle | `RuntimeServiceRebalancerOwner`, `UnifiedRebalancer`, shared replica owners, and `ServiceRuntimeLifecycle` | Derive Binding Cell shape from the existing runtime-service policy and admit enabled Binding lineage through the existing `services` actual/runtime path; do not fork a scheduler. |
| Effective replica reporting | Shared runtime-service policy projection | Reuse the placement decision in admin, CLI, and discovery views; do not snapshot generated policy output into Binding desired state. |
| Handler context | Replicated tables and existing KV/timer primitives | Reuse; local materialization and handoff must engage the existing owners after genuine runtime execution exists, without a second state store. |
| Request data-plane ingress | One node HTTP adapter plus canonical security-context validation | Authenticate into a server-derived context and normalize a request; do not select a target, trust client-supplied owner identity, or dispatch directly. |
| Request Binding route resolution | `RequestBindingRouteResolver` | Resolve one tenant-scoped method/path or host/path-prefix declaration to the selected immutable Binding generation and a current ready actual; fail closed on ambiguity or stale state and do not repair owner state. |
| Request invocation delivery | `ServiceDispatcher`, `MessageRouter`, and the runtime invocation owner established by Cell readiness | Translate the resolved invocation into one canonical `Service_Message`, revalidate at the receiver, and require processed component-response evidence; do not add direct-local, endpoint-bypass, or acknowledged-only success paths. |

`code`, `module_manifests`, direct `service_definitions` writes, stored
functions, CDC subscriptions, and callback registrations are internal or
legacy surfaces, not peers of Artifact/Binding/Cell. They do not create
alternate Artifact or Binding contracts.

## Permanent invariants

- OCI payload bytes and normalized manifest declarations have distinct immutable
  digests. A Binding pins `package_id` plus `manifest_digest`; in-flight work
  remains pinned to its starting version.
- Code is stateless. Durable state and synchronization live in tables.
- Binding is intent, Cell is actual, and neither is reconstructed from the other
  by readers.
- One validator owns each normalized boundary. DDL and CLI syntax compile to
  that owner rather than re-validating locally.
- Runtime table authorization comes only from directly managed access policy.
  Observed access is affinity telemetry and never grants authority.
- Reconciliation wakes from canonical replicated change notification and is
  level-triggered, idempotent, and eventually stable.
- Cell capacity is a system-policy output and does not change
  partition/message-group consensus quorum.
- Exactly one existing runtime-service rebalancer owns placement for each active
  Binding-derived service; Cell activation cannot introduce a parallel planner.
- A Binding-derived actual is not called a Cell until the existing runtime
  lifecycle reports it ready and running.
- No feature flag or parallel fallback path survives a landing session.

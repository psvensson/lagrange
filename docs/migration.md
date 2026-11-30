# Migration And Adoption

Lagrange is easiest to adopt one operation at a time. The goal is not to move an
entire system before learning whether data-local execution pays. The goal is to
prove one useful path while preserving a clean rollback.

## Start with the product boundary

Lagrange owns the partitions on which its distributed functions run. It does
not install functions into an existing PostgreSQL cluster and it does not route
partition functions into an arbitrary external database.

PostgreSQL-wire compatibility can reduce application changes, but it does not
remove the data move. The relevant schema and rows must be present in Lagrange.

## Three adoption stages

### 1. Test SQL portability

Run one unchanged PostgreSQL client or small service against Lagrange's
PostgreSQL-wire listener.

This stage answers:

- Can the driver connect with password authentication and verified TLS?
- Which statements, parameter styles, transactions, and result types work?
- Do SQL `INSERT` and `UPDATE` statements evaluate expressions correctly, escape string literals, and preserve dollar-quoted strings? Unsupported AST nodes fail closed before mutation.
- Do `CREATE TABLE` constraints (`PRIMARY KEY`, composite `PRIMARY KEY`, `UNIQUE`, `CHECK`) enforce declared semantics per partition? Distributed `FOREIGN KEY` and `REFERENCES` declarations are explicitly refused before creation.
- Does partition routing match table keys? Split placement and routing compare numeric keys numerically, text by UTF-8 byte order, and binary/composite keys structurally; unsupported mixed-type comparisons fail closed.
- Which ORM or driver behavior is unsupported?
- How does the application handle Lagrange's readiness and typed failures?

The shipped
[service-portability example](../examples/service-portability/README.md) exercises
a Node.js `pg` protocol slice with an injected in-memory SQLite query executor.
That fixture does not prove distributed Lagrange SQL/transaction portability.

This stage does not prove the Lagrange service model or reduce data movement.

### 2. Test service deployment and request routing

Use the explicit Hono scaffold in the [first-hour tutorial](tutorials/first-hour.md),
then call its `GET /health` service route after deployment. The older
[account-summary component](../examples/call-binding-account-summary/README.md)
uses the older handler-descriptor artifact path, still accepted by production. The health handler makes no distributed call,
so you can inspect installation, authentication, and request routing separately
from the expensive operation.

The `service-cell-v2` component contract admits zero, one or multiple declared
operations. Keep the example's summary operation declared while testing its
health route; a health response exercises neither that operation nor its data path.

At this stage, verify the build and deployment records, immutable component
installation, Basic-authenticated HTTP ingress, and ready service instances
(Cells). Internal cluster HTTP ingress endpoints (`/cluster/state`, `/bootstrap`,
and `/register-service`) enforce authentication when credentials are configured,
while `/livez`, `/startupz`, and `/readyz` remain probe-accessible without credentials.
One successful health request does not prove replacement, recovery, or
authorization denial; those need their own checks.

This is a deployment step, not the data-local optimization. A WASI component
also does not automatically provide the Node.js APIs of an existing service.

### 3. Extract one data-heavy operation

Move the part that scans, filters, scores, aggregates, validates, or transforms
data into a `distributed()` descriptor with `run()` and `reduce()`.

Keep unrelated work outside:

```text
existing API service
  |- authentication and external API policy
  |- third-party calls
  |- caching and response policy
  `- call one Lagrange endpoint for the extracted operation
```

The extraction is valuable when each shard can produce a bounded partial and
the caller needs only the reduced answer.

## Choose a viable first operation

A current operation must fit all of these constraints:

- one declared single-table selector with typed positional parameters;
- bounded shard batches, or an explicit bounded paged accumulator;
- bounded canonical finite-JSON partials;
- semantic group keys distinct from transport delivery identities;
- no global cross-partition snapshot requirement;
- invocation-owned cancellation and explicit waiter detachment; and
- bounded sequential nested calls within the request's budget.

Reject the candidate early when it requires streaming, joins in the selector,
per-call SQL interpolation or unbounded scans. Structured partials must fit the
declared schema and codec bounds; their availability does not admit an unbounded
sketch or aggregation. Verify the complete chosen journey on the target topology.

## Data loading

There is no supported PostgreSQL-to-Lagrange migration or change data capture
(CDC) ingestion product surface today. The retired `subscribeTable` / `subscribeTables` CDC consumer methods and
`CDC_EVENT_STREAM_DISABLED` error are not current public APIs. Admin WebSocket
live-query subscriptions are a separate implemented surface; they do not provide
a general external CDC ingestion or export connector.
Internal replicated projection and message-group CDC obligations operate through
the internal durable occurrence ledger and metadata caches; they are not an
external database connector or subscription stream for client applications.
Plan data movement explicitly.

A controlled pilot normally needs:

1. a schema compatibility review;
2. an initial export from the current source of truth;
3. a deterministic load into Lagrange;
4. row counts, checksums, and domain-level parity checks;
5. a method for covering changes that occur during the load; and
6. a final cutover window.

The change-capture method is currently external to Lagrange. Depending on the
workload, use a maintenance window, an application-owned dual write, or an
existing source-database CDC pipeline. Do not describe any of these as a
built-in Lagrange feature.

## Cutover workflow

A safe cutover keeps the old path available until the new one has proved
correctness under representative load.

### Before shadowing

- Freeze the exact input and output contract.
- Record a baseline of latency, bytes, CPU, retries, and error behavior.
- Define an independent result oracle.
- Define which side effects are allowed during comparison.
- Define an explicit rollback trigger.

### Shadow phase

Invoke Lagrange beside the current path without making it authoritative.
Compare:

- full result equality or a documented tolerance;
- missing and duplicate records;
- timeout and retry behavior;
- load on both systems;
- partition fan-out and selected batch size; and
- partial volume.

For mutating operations, do not shadow by performing the same side effect
blindly in both systems. Use a dry-run contract, an idempotent test tenant, or a
separate reconciliation design.

### Limited traffic

Route a small, named cohort to Lagrange. Keep the current implementation as the
fallback, but do not hide ambiguous outcomes by automatically retrying both
systems. Record which path produced every response.

### Authority switch

Switch only when:

- parity holds for the agreed window;
- the data-load lag is bounded and visible;
- a node-loss drill has succeeded;
- all listeners meet the security assumptions;
- operators can diagnose a failed invocation; and
- rollback has been rehearsed.

## Rollback

Rollback must be possible without interpreting partial Lagrange results as
committed business state.

For a read-only extracted operation, rollback is normally routing the endpoint
back to the previous implementation.

For writes, define which system is authoritative before the pilot begins. The
current distributed call path does not write user tables, but request handlers
can use declared write capabilities. A dual-write design therefore needs an
application-owned reconciliation and idempotency contract.

The request invocation owner supports cancellation and waiter detachment. One
disconnected waiter does not cancel a shared invocation while other waiters
remain; cancellation does not prove that an already submitted mutation rolled
back. Qualify the selected ingress and resource cleanup in the
[pilot operations gate](operations-readiness.md#pilot-operations-gate).

The version pair and rollback cutoff in
[`support-envelope.json`](support-envelope.json) declare policy. Physical
execution evidence establishing `0.5.0 -> 0.4.1` rollback or a certified
snapshot is unavailable. The
[upgrade and recovery contract](operations-readiness.md#support-envelope-policy-and-evidence)
must qualify actual artifacts and retain original drill outputs before a pair
is advertised. Cluster-format refusal remains in force; see
[operations readiness](operations-readiness.md#cluster-format-revision-no-in-place-upgrade-no-downgrade).

## Exit planning

An early infrastructure product should be evaluated with an exit path.

Keep:

- the authored service source;
- the schema and data export procedure;
- the baseline implementation or a reproducible replacement;
- independent tests for the result contract; and
- a record of generated deployment inputs.

Because no supported backup/restore/PITR surface exists today, do not make
Lagrange the sole copy of valuable data during an evaluation. Verify that the
chosen tables can be exported through the SQL surface within the required time
and that the export can be loaded elsewhere.

## Pilot completion gate

A migration pilot is complete only when it has produced:

- a compatibility inventory;
- a measured before/after result;
- a data-load and change-capture procedure;
- a successful cutover and rollback rehearsal;
- a security review;
- a one-node failure drill;
- a list of product gaps with owners; and
- a decision to stop, extend the pilot, or make the path authoritative.

Continue with [Evaluating Lagrange](evaluate.md),
[Security](security.md), and
[Operations readiness](operations-readiness.md).

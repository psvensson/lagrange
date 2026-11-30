---
audience: human
---

# Admin API Reference

How admin commands are structured and routed. The WebSocket endpoint is an
adapter ingress. In the current node composition, its query/cache service
envelopes run through the default in-process dispatcher in
`src/admin/admin-websocket-api-base.js` and the SQL engine. A custom dispatcher
may be injected by an embedder.

Bootstrap seeds `sys-admin-meta` and `sys-wasm-meta` definitions with zero
replicas; neither has a startable lifecycle module in the current runtime. Their
command builders and route-resolution helpers are internal substrate. The
normal admin WebSocket path does not depend on a placed meta-service leader.

Ingress defaults to `ws://<host>:8081/api/admin/stream` (REST port + 1) and can
be overridden with `ADMIN_WS_PORT`. Dispatchable admin messages
(`query`, `refresh`) are translated into
canonical `Service_Message` envelopes (`messageId`, `serviceId`,
`serviceType`, `operation`, `payload`, `traceId`) by
`adaptAdminMessageToServiceMessage(...)` before execution, so one envelope
contract holds across ingress protocols. Every metadata write flows through
SQL/CDC.

Admin ingress supports the current `observe` and `enforce` enforcement modes
from `ADMIN_ENFORCEMENT_MODE`; the configured default is `enforce`. Observe mode
logs deprecated-path use without permitting a second mutation owner. Enforce
mode rejects deprecated direct mutations with `BYPASS_REJECTED`. These modes
do not activate meta-service replicas or change the SQL/CDC mutation owners.

OCI runtime descriptors are recognized only when
`oci_container_enabled` is enabled. The default is disabled, and the current
OCI implementation is a descriptor and in-memory lifecycle scaffold rather
than real container activation.

## Internal admin action builders (ADMIN_META_ACTION)

Defined in `src/admin/admin-meta-command-handlers.js`. These helpers validate
intent and return SQL or table descriptors for their caller; the names are not
additional WebSocket message types:

| Action | Handler | Purpose |
|--------|---------|---------|
| `executeQuery` | `handleExecuteQuery` | Run arbitrary SQL |
| `getCacheDump` | `handleGetCacheDump` | Dump system tables |
| `getNodeStatus` | `handleGetNodeStatus` | Query nodes table |
| `listServices` | `handleListServices` | Query services |
| `listNodes` | `handleListNodes` | List all nodes |
| `listPartitions` | `handleListPartitions` | List partitions |
| `listLatencyGroups` | `handleListLatencyGroups` | List latency groups |
| `listInterGroupLatencies` | `handleListInterGroupLatencies` | List inter-group latencies |

The internal `delegateToWasmMeta` helper
(`src/admin/admin-meta-delegator.js`) recognizes `publishModule`, `getModule`,
`listModules`, `getOperation`, and `streamOperations`. It uses
`routeToMetaService` to resolve leader routing metadata; it does not send or
execute the command. A missing routable leader returns
`META_SERVICE_UNAVAILABLE`. Module/operation builders are described in
`docs/wasm-services-user-guide.md`.

Services are deployed and operated
through the public lifecycle SQL statements (`INSTALL SERVICE`,
`UPGRADE SERVICE`, `REMOVE SERVICE`, `SHOW SERVICE`, `SHOW SERVICES`,
`CONFIGURE SERVICE ACCESS`, `CREATE BINDING`, `CALL BINDING`) documented in
[`docs/service-deployment-guide.md`](service-deployment-guide.md) and specified
in [`architecture/minimal-deployment-surface.md`](../architecture/minimal-deployment-surface.md).

## Operational Diagnostics Endpoints

`PUT /api/admin/config/:configKey` and
`PATCH /api/admin/tables/:tableId/policy` report applied success only after
their semantic owner confirms one affected row through the mutation gateway.
An observed zero-row effect returns HTTP 409 with
`CONFIG_MUTATION_OBSERVATION_CHANGED` or
`TABLE_POLICY_MUTATION_OBSERVATION_CHANGED`. An uncertain count or pending
visibility returns HTTP 503 with the corresponding
`*_MUTATION_OUTCOME_UNCONFIRMED` code; this does not establish that the write
failed to commit. Gateway refusals retain their original error and mutation
outcome. Unconfirmed writes do not publish successful-write statistics,
invalidate the policy cache, or emit a policy-updated event.

The operator-only built-in PostgreSQL wire scale operation is
`POST /api/admin/services/sys-postgres-wire/scale`, with JSON
`{"replicaCount": 1, "runtimeConfig": {"host": "127.0.0.1", "authMode": "password", "tlsMode": "disable"}}`.
It delegates to `ServiceDefinitionsOwner` and reports
`scaleState: "desired_state_persisted"`. Placement, running listeners, and their
current configuration must be observed separately. Configuration applies when
a replica next starts; this operation does not restart existing listeners.
See [PostgreSQL wire scale operations](../architecture/postgres-wire.md#postgresql-wire-scale-operations)
for outcomes and the existing ingress trust requirements.

`POST /api/admin/logs/markers` records a fixed diagnostic marker through
`LogsOwner`. Its body is exactly `{"markerId":"operator-probe-1","message":"probe"}`.
The server supplies its node identity, timestamps, level and metadata. A confirmed
answer includes `markerState: "recorded"`, `logId`, `nodeId` and the original
`timestamp`. Repeating the same marker on the same ingress preserves the first
row. Different content or ingress node returns `LOG_MARKER_IDENTITY_CONFLICT`
(409); malformed intent returns `LOG_MARKER_REQUEST_INVALID` (400). An uncertain
write or unavailable authoritative observation returns
`LOG_MARKER_OUTCOME_UNCONFIRMED` (503), which does not prove that no write occurred.
A disconnected or timed-out client also has an unknown outcome. The operation
inherits the admin ingress bind/trust configuration; it adds no authentication
layer and accepts no arbitrary log fields or SQL.

Admin ingress exposes unified operational diagnostics:

- `GET /api/admin/diagnostics/services`
- `GET /api/admin/diagnostics/cdc`
- `GET /api/admin/diagnostics/partitions`
- `GET /api/admin/diagnostics/sql`
- `GET /api/admin/diagnostics/transactions`

Payloads and interpretation are covered in
`docs/runtime-resource-diagnostics.md`; the transactions route is described
below.

### Transaction-path telemetry

`GET /api/admin/diagnostics/transactions` answers this node's transaction-path
telemetry from memory, with no I/O and no system-cache read
(`src/admin/admin-transaction-telemetry-answer.js`). It is node-local: each node
answers for itself and nothing fans out. A caller that wants several nodes asks
each one; `collectTransactionTelemetry` in
`src/diagnostics/transaction-telemetry-collection.js` does that within a deadline
and returns one typed entry per node. The answer names `nodeId`,
`bootIncarnation` and capture times, and has two sections:

- `coordinator`: histograms of session-lane operations by kind
  (`queuedToStartMs.<kind>`, from an operation's call to its start, and
  `runMs.<kind>`), COMMIT and ROLLBACK sub-phases, participant retry backoff,
  metadata persistence by purpose and metadata readbacks; the last 512
  completed transactions, each with its operations (`waitBehindOtherWorkMs`,
  the wait behind work other than its own previous operation, `runMs` and
  sub-phases), statement counts, metadata writes by purpose, participant
  requests and an accounting of its total time; and the last 128 transactions
  completed without a sample (restored from rows on this node, reason
  `RECOVERED_FROM_ROWS`), all of which `completedWithoutSampleCount` counts.
- `delivery`: histograms of coordinator-to-participant requests by operation,
  and the occupancy summary (`capacity: 16384`, `retainedCount`, `droppedCount`)
  of the executor's request ring that the coordinator entries'
  `participantRequests` are joined from (the delivery section does not carry
  the ring's records themselves).

A section the node cannot measure (no SQL engine) reads
`{"availability":{"state":"unavailable","reason":"NOT_COMPOSED"}}`. The answer
carries no SQL text and no row values.

Cursor rules:

- The whole serialized answer never exceeds 8 MiB
  (`TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES`). It always carries the node-level
  histograms and the without-sample ring; identifiers (`sessionId`,
  `transactionId`, `partitionId`) longer than 256 UTF-8 bytes
  (`TRANSACTION_TELEMETRY_IDENTIFIER_MAX_BYTES`) are truncated with
  `truncated: true` and `truncatedBytes`, joined `participantRequests` on
  without-sample entries and on the first sample of a page are truncated with
  `state: "truncated"` and `droppedCount` when they would cross the 8 MiB bound,
  and further samples follow in completion order while their full entries fit,
  at least one sample per answer.
- `samples.moreFollows` says whether the read is complete. A reader continues
  from `samples.nextSinceSequence` (the last sample returned) while
  `moreFollows` is true, never from `samples.lastCompletionSequence` (the ring's
  last completion, given for information). `collectTransactionTelemetry` does
  this and returns the pages of each node merged into one answer.
- `sinceSequence` absent or `0` starts at the oldest retained sample. A later
  read passes `sinceSequence` with the previous answer's `bootIncarnation` and
  the coordinator section's `telemetryEpoch`, and gets exactly the samples
  completed after it. Samples the ring evicted in between, also between two
  pages of one read, are counted in `samples.droppedCount`.
- 400: `sinceSequence` is not a non-negative integer, or is above `0` without
  both `bootIncarnation` and `telemetryEpoch`.
- 409: the cursor was not issued by this window; `reason` is
  `OTHER_BOOT_INCARNATION` (the node restarted), `OTHER_TELEMETRY_EPOCH` (its
  telemetry store was created again) or `AHEAD_OF_RING` (beyond the last
  completion), and the body names the current window.
- 503: no answer builder is bound, or building the answer failed.
- Two answers give a delta only within one window;
  `deriveTransactionTelemetryWindow` answers `INCOMPARABLE_RESTARTED` otherwise.

Cost and size: building and serializing an answer runs synchronously on the
node's main thread, which serves nothing else meanwhile. A full answer (every
ring at its worst case, 8 MiB) took 25 to 42 ms warm and 57 ms cold to build and
serialize, plus a few milliseconds to send (2026-11-28); a read of the whole
worst-case ring takes two answers. Poll with a cursor so an answer carries only
the new samples.

What it does not count:

- Open or in-doubt transactions: a transaction appears only when it ends.
- A transaction restored from rows has no sample; it has an entry in the
  without-sample ring from the moment recovery restored it.
- Node-level `metadataPersistMs.*` and `metadataReadbackCount` count only the
  writes and readbacks of transactions this node's coordinator holds.
- `participantRequestMs.QUERY_READ` and `participantRequestMs.QUERY_WRITE`
  include statements outside transactions.
- Participants, Raft and the PostgreSQL wire are not measured here.

## Admin WebSocket Message Contract

`AdminWebSocketAPI` (`src/admin/admin-websocket-api.js`) owns the admin
WebSocket stream (`/api/admin/stream`) and validates incoming JSON envelopes
before dispatching commands through `serviceDispatcher` and SQL/CDC:

**Incoming** (client -> server):

- `query` (`MessageType.QUERY`) - requires `type`, `queryId`, `sql`; optional
  `params`, `tenantId`, `principal`, `traceId`
- `refresh` (`MessageType.REFRESH`) - requires `type`
- `live_query_subscribe` (`MessageType.LIVE_QUERY_SUBSCRIBE`) - requires
  `type`, `subscriptionId`, `sql`
- `live_query_unsubscribe` (`MessageType.LIVE_QUERY_UNSUBSCRIBE`) - requires
  `type`, `subscriptionId`

**Outgoing** (server -> client):

- `query_result` (`MessageType.QUERY_RESULT`) - includes `type`, `queryId`,
  `timestamp`, plus query rows/write metadata or `error` and `errorCode`
- `cache_dump` (`MessageType.CACHE_DUMP`) - includes `type`, `timestamp`,
  `nodeId`, `data`
- `cdc_event` (`MessageType.CDC_EVENT`) - includes `type`, `timestamp`,
  `table`, `operation`, `record`
- `live_query_event` (`MessageType.LIVE_QUERY_EVENT`) - includes `type`,
  `subscriptionId`, `queryId`, `partitions`, plus `eventType`, `data`,
  `oldData`, or `expiresAt`
- `error` (`MessageType.ERROR`) - includes `type`, `timestamp`, `error`,
  `errorCode`, and optional `hint` / `details`

Dispatchable messages (`query`, `refresh`) are converted into canonical
`Service_Message` envelopes by `adaptAdminMessageToServiceMessage(...)`
(`src/admin/admin-service-message-adapter.js`) before execution.

## Related Docs

1. `docs/wasm-services-user-guide.md`
2. `docs/runtime-resource-diagnostics.md`

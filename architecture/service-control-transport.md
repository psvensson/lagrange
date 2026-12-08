# Service Control Transport

## Current Transport

The external service lifecycle control transport is first-class lifecycle SQL
over authenticated PostgreSQL wire. The CLI is a client of that SQL surface; it
does not own mutation semantics and does not use the node-local admin WebSocket
as a production control plane.

This is an ingress decision, not a mutation-owner decision. Lifecycle statements
submit authenticated intent to the cluster service catalog and lifecycle owners.
Those owners decide and persist desired state; SQL, PG wire, and the CLI only
normalize, authorize, submit, and project owner outcomes.

## Security boundary

The supported external path has one ordered boundary:

1. the PG wire listener applies its declared TLS policy before credentials;
2. the PG wire credential verifier derives the principal and tenant context;
3. the SQL ingress classifies lifecycle statements before execution;
4. lifecycle reads and mutations require distinct, action-specific authorization
   rather than the generic `pgwire.execute_query` permission alone;
5. the canonical request carries the server-derived security context to the
   lifecycle command owner; and
6. the command owner returns a typed durable operation or failure outcome.

External lifecycle control may not use PG wire trust mode. Trust mode remains a
loopback-only database-development policy. A client-supplied tenant, principal,
role, service identity, or owner outcome is never authoritative.

The executable grammar is parameterized and closed:

```sql
PUBLISH SERVICE ARTIFACT $1;
INSTALL SERVICE $1;
UPGRADE SERVICE $1;
REMOVE SERVICE $1;
SHOW SERVICE $1;
SHOW SERVICES;
CONFIGURE SERVICE ACCESS $1;
CREATE BINDING $1;
CALL BINDING $1;
```

Every statement except `SHOW SERVICES;` accepts exactly one JSON object bind
parameter (bounded by `MAX_LIFECYCLE_PAYLOAD_BYTES`, 2 MiB):

- `PUBLISH SERVICE ARTIFACT $1` uploads and seals immutable artifact bytes in
  bounded chunks using `action` in `begin`, `chunk`, `seal`, `check`, or
  `reclaim` (single-blob `bytes` and inline `chunks` fields are refused).
- `INSTALL SERVICE $1` and `UPGRADE SERVICE $1` require `manifest` and
  `idempotency_key`, with optional `config`, and consume registered immutable
  identities and sealed payloads only (`artifact_source` is retired and refused
  with `service_lifecycle_artifact_source_retired`).
- `REMOVE SERVICE $1` requires `service_name` and `idempotency_key`.
- `SHOW SERVICE $1` requires `service_name`; `SHOW SERVICES;` takes no
  parameters.
- `CONFIGURE SERVICE ACCESS $1` requires `schema_version`, `binding_name`, and
  `tables` (with optional `calls`).
- `CREATE BINDING $1` requires `schema_version`, `name`, `target`, `source`,
  and `budgets`.
- `CALL BINDING $1` requires `schema_version` and `name`, with optional
  `arguments`, `invocation_key`, `idempotency_key`, `binding_version_id`, and
  `generation`.

Tenant, principal, roles, signature policy, durable identifiers, and owner
outcomes are never payload fields. This narrow envelope keeps JSON and
configuration out of SQL text while allowing the SQL ingress to classify the
action before parsing the payload.

## Owner route

```text
CLI or PostgreSQL client
  -> PG wire TLS and credential owners
  -> action-specific lifecycle authorization
  -> canonical SQL request / lifecycle command normalization
  -> cluster service catalog owner
  -> installation reconciler and existing runtime lifecycle owner
  -> typed operation/status projection
```

The route preserves these boundaries:

| Concern | Owner |
| --- | --- |
| Connection authentication and TLS | PG wire authentication and TLS owners |
| Lifecycle statement grammar and command normalization | SQL ingress owner |
| Package/revision/install/rollout intent | Cluster service catalog owner |
| Convergence from desired to actual | Installation reconciler |
| Running instances and endpoints | Existing service lifecycle, `services`, and `service_endpoints` owners |
| User experience | CLI as a stateless SQL client |

Retries use the caller's opaque idempotency key only as input to an
owner-derived operation identity bound to action, tenant, and principal. The
CLI must not infer success from a disconnected session, and the SQL layer must
not mutate catalog tables directly to bypass the command owner. Artifact
signature policy is server-configured and explicit; a command payload cannot
weaken it.

## Current Boundary

The control surface implements lifecycle SQL ingress, action authorization,
server-context propagation, and command composition over the manifest,
artifact, Binding, access-policy, and desired-state catalog owners. It does not
own reconciliation or runtime activation. The CLI is a stateless client of this
surface.

The admin WebSocket remains a bounded loopback compatibility and diagnostics
adapter and requires an explicit insecure-bind opt-in for external exposure. It
is not a fallback when lifecycle SQL is unavailable.

---
audience: human
---

# Bootstrap Readiness Probes

This document defines the runtime probe contract for seed nodes and deployment
guidance for Kubernetes and NGINX. The bootstrap phases these probes report on
are described in [../architecture/bootstrap.md](../architecture/bootstrap.md).

## Endpoint Contract

### `GET /livez`

- Meaning: process liveness only.
- Success: `200`.
- Failure: unrecoverable process failure.
- Notes: does not evaluate bootstrap or join dependencies.

### `GET /startupz`

- Meaning: one-time startup handoff completion.
- Success: `200` when seed or join startup has completed cache hydration,
  established required subscriptions, and handed steady-state ownership to the
  canonical lifecycle/reconciliation paths.
- Failure: `503` before startup handoff completes.
- Notes: should be monotonic within one process lifetime.

### `GET /readyz`

- Meaning: this node's current traffic-readiness dependencies are satisfied.
  They include startup handoff, SQL/transport/runtime wiring, leader metadata,
  control-plane write health, and priority control-plane recovery.
- Success: `200` when the node's readiness dimensions are healthy enough to
  serve traffic. Operationally this means the node's own membership READY lease
  is published from local readiness, the startup-authority owner accepts
  published priority control-plane spread, and no blocking readiness reason
  remains active. Priority-recovery failure is a hard dependency and demotes
  readiness immediately. The owner permits the specific in-flight recovery
  case where durable priority spread is already satisfied and the only
  remaining serve-lane reason is `priority_recovery_active`.
- Failure: `503` with `reasons` and optional `retryAfterMs`.

Readiness is a projection over canonical owner rows, cache state, and bounded
health evidence. It is not an alternate ownership path or proof that every
system/application partition has reached its desired replica count. The
node's membership READY publication uses local readiness and does not wait for
cluster-wide priority spread; that publication and `/readyz` answer different
questions. The probe dependency is owned by
`src/bootstrap/owners/bootstrap-readiness-lifecycle-source.js`; the recovery
exception is owned by `src/control-plane/startup-authority-snapshot-owner.js`.

### `GET /bootstrap/ready`

- Meaning: seed is ready to accept `POST /bootstrap`.
- Success: `200` when the seed can safely process join/bootstrap traffic using
  the current canonical readiness state.
- Failure: `503` with readiness reason codes and retry guidance.
- Notes: lightweight and side-effect free.

Join intake can be ready while `/readyz` still returns `503`: the bootstrap
join projection admits the owner-authorized local startup/repair path before
general traffic readiness. This allows peers to join and complete formation
without treating an incomplete cluster as ready for application traffic.

### `GET /health` (compatibility endpoint)

- Meaning: legacy process/SQL-engine availability endpoint.
- Behavior: always returns `200`; the body reports `initializing` with
  `ready: false` until the SQL engine exists, then `healthy` with
  `ready: true`.
- Notes: non-authoritative for join readiness; use `/readyz` for readiness.

## Kubernetes Baseline Profile

```yaml
startupProbe:
  httpGet:
    path: /startupz
    port: 8080
  periodSeconds: 2
  timeoutSeconds: 1
  failureThreshold: 60
readinessProbe:
  httpGet:
    path: /readyz
    port: 8080
  periodSeconds: 2
  timeoutSeconds: 1
  failureThreshold: 3
livenessProbe:
  httpGet:
    path: /livez
    port: 8080
  periodSeconds: 5
  timeoutSeconds: 1
  failureThreshold: 5
```

Tune these values with observed startup latency in each environment.

## NGINX and Ingress Guidance

- Configure active upstream health checks against `GET /readyz`.
- Do not automatically replay `POST /bootstrap` unless idempotency by `nodeId`
  is guaranteed end-to-end.
- Prefer retries against readiness probes instead of bootstrap operations.
- Preserve upstream `503` responses for visibility instead of masking failures.

## Compatibility Use Of `/health`

Existing tooling may use `/health` only for compatibility and must inspect its
body if SQL-engine availability matters. Orchestrators and load balancers use
`/readyz`; startup probes use `/startupz`; pure process-liveness checks use
`/livez`. Do not infer join or traffic readiness from the `/health` status code.

## Operator Interpretation Rules

1. Treat `/startupz` as a monotonic startup-complete signal, not as proof that
  every steady-state dependency is still healthy.
2. Treat `/readyz` as the authoritative probe for ongoing admission and load
  balancing decisions.
3. Treat `/bootstrap/ready` as a seed-specific readiness view for join intake,
  not as a substitute for general readiness.
4. When `/readyz` disagrees with cached topology expectations, prefer the
  readiness reason codes and diagnostics endpoints over ad-hoc cache
  interpretation.

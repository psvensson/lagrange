# Scenario B: Distributed Risk Decision

Code-first Hono + WASI multi-operation service implementing the Scenario B
(`tidb-distributed-risk-decision`) dynamic investigation workload. Earlier
stage results solely determine which downstream distributed operations run
next; the HTTP handler never reads an expected graph shape from the input.

## What this example demonstrates

[`lagrange.service.js`](lagrange.service.js) compiles to a `service-cell-v2`
WebAssembly component exposing `GET /risk/health` and `POST /risk/decision`,
plus four distributed entity-evaluation operations (`account`, `merchant`,
`device`, `related-account`) over typed `$1` selectors:

1. **`local-only`** - evaluates `account_events` only.
2. **`one-remote-stage`** - evaluates `account`, then invokes `merchant`.
3. **`sequential`** - evaluates `account`, then `merchant`, then `device`.
4. **`fan-out`** - evaluates `account`, then invokes `{merchant, device, related-account}`
   concurrently via `lagrange.fanOut(...)` (and supports descendant-origin
   parallel `callFanOut` / `callBounded` with carved sibling budgets when
   cross-entity links trigger deeper stages).

Each stage reads bounded pages through an explicit paged accumulator
(`init`/`step`/`finish`) over a retained local shard read view, verifies live
`payload_checksum` integrity on scanned event rows, and emits bounded canonical
finite-JSON partials (`lagrange.partial.v1`) matching `STAGE_PARTIAL_SCHEMA`.

## Files

- [`lagrange.service.js`](lagrange.service.js) - Hono HTTP routes and
  distributed stage definitions (`defineService`, `distributed`, `sql`).
- [`run-scenario-b-risk-decision.js`](run-scenario-b-risk-decision.js) -
  standalone runnable proof harness that compiles the service, seeds
  partitioned SQLite shards, executes all four graph shapes through the HTTP
  request Cell and concurrent child fan-out bridge, and checks every decision
  against the independent Scenario B oracle.
- [`scenario-b-service-compiler.js`](scenario-b-service-compiler.js) -
  compilation, deployment record generation, DDL/batch loaders, and shard
  seeding.
- [`scenario-b-service-deployment.js`](scenario-b-service-deployment.js) -
  chunked `PUBLISH SERVICE ARTIFACT $1`, `INSTALL SERVICE $1`,
  `CREATE BINDING $1`, and `CONFIGURE SERVICE ACCESS $1` lifecycle deployment.
- [`scenario-b-service-harness.js`](scenario-b-service-harness.js) - local
  compiled-service execution harness with warm `request-cell` and `call-cell`
  WASI worker pools.
- [`scenario-b-service-ingress.js`](scenario-b-service-ingress.js) - HTTP and
  Call Binding ingress verification helpers.
- [`scenario-b-service-placement.js`](scenario-b-service-placement.js) -
  per-Binding Cell placement readiness diagnostics.
- [`scenario-b-stage-executor.js`](scenario-b-stage-executor.js) - multi-shard
  retained read-view paging and partial validation.

## Prerequisites

- Node.js 22.12 or newer; and
- repository dependencies installed with `npm ci` (or `npm install`).

## Run it

From the repository root:

```sh
node examples/scenario-b-risk-decision/run-scenario-b-risk-decision.js
```

The command prints a JSON report (including `datasetSha256`, `shapesObserved`,
`deployment`, and per-request verified decisions) and exits non-zero if any
graph shape is missed or disagrees with the independent oracle
(`test/distributed/harness/scenario-b-risk-oracle.js`).

## Scope

Running `run-scenario-b-risk-decision.js` directly exercises the compiled WASI
service and all four dynamic graph shapes against local partitioned SQLite
shards in-process. Multi-host cluster execution and comparative measurements
against external databases are driven separately by the comparative benchmark
runner (`docs/benchmarks/cloud/run-comparative-benchmarks.mjs`, profiles
`scenario-b-research` and `scenario-b-v3-research`); see the
[cloud reproduction guide](../../docs/benchmarks/cloud-reproduction-guide.md)
and [benchmark evidence](../../docs/benchmarks/README.md).

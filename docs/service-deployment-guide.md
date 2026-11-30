# Building And Deploying A Service

The recommended Fetch deployment artifact is a `service-cell-v2` WASI component with a
Fetch/Hono request entry and zero or more distributed operations. The compiler
generates the manifest, Bindings, access policy, and deployment records.

## Prepare the server and client

A running node does not automatically start PostgreSQL wire. Configure the server
with `PGWIRE_AUTH_USER`, `PGWIRE_AUTH_PASSWORD`, and `PGWIRE_AUTH_DATABASE`, then
activate `sys-postgres-wire` through the documented admin scale operation.
Client variables `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, and `PGDATABASE` select
that listener; they do not configure it. See the
[first-hour tutorial](tutorials/first-hour.md).

## Scaffold and author

```bash
lagrange service init account-summary --framework hono
cd account-summary
npm install
```

Use `--framework hono` explicitly. The default scaffold still creates the older
handler descriptor contract, still accepted by the production lifecycle owner.
The Hono application's routes live in `lagrange.service.js`.
Its generated `account-summary/src/handler.js` and host test still describe the earlier scaffold;
a passing `npm test` does not exercise the Fetch application.

See the complete current declaration in the
[programming model](native-programming-model.md). Request code awaits
`context.lagrange.call(operation, args)` and returns a Fetch `Response`; Hono
exposes the same client through `c.env.lagrange`.

## Generate and build

```bash
lagrange service generate .
lagrange service build "$PWD"
```

Use an absolute project path for `build`. The current CLI forwards `.` as a
relative bundler working directory, which esbuild rejects. The generated
`npm run build` script contains that relative command and needs the same
correction; a source checkout also needs the CLI on PATH to use that script.

Generation validates the source and writes:

- `generated-entry.js` at the project root;
- `runtime-types.d.ts` at the project root; and
- `.lagrange/deployment/manifest.json`, `bindings.json`, `access-policy.json`,
  and `deployment-plan.json`.

Build componentizes the entry into `.lagrange/component.wasm` (also copied to
`dist/component.wasm`), creates the OCI artifact layout, and stamps its immutable
descriptor into the manifest. Build output's `digest` and `sizeBytes` describe
that artifact descriptor; they are not the component payload's byte length.

## Publish

```bash
lagrange service publish .
```

The CLI submits `PUBLISH SERVICE ARTIFACT $1` with the component bytes, manifest,
and digests. It prints JSON containing `artifactDigest`, `manifestDigest`,
`packageId`, `receipt`, and `service`, and writes
`.lagrange/publish-receipt.json`. It does not print a `Published artifact package:`
line. The cluster artifact store owns sealing and replicated payload storage.

## Deploy

From the build project:

```bash
lagrange service deploy . --idempotency-key deploy-v1
```

Or copy the publication receipt to another client and run:

```bash
lagrange service deploy ./publish-receipt.json --idempotency-key deploy-v1
```

The latter needs the receipt and connection credentials, but no component bytecode
or shared filesystem with cluster nodes. The CLI does not support a
`--package-id` option. The receipt includes the manifest, Bindings, and policies
needed to replay installation intent.

The lifecycle sequence is:

```sql
INSTALL SERVICE $1;
CREATE BINDING $1;
CONFIGURE SERVICE ACCESS $1;
```

Each `$1` is the command's JSON payload supplied as a query parameter. A Fetch
application has one request Binding for its mount and one call Binding per
operation, rather than one request Binding per Hono route.

## Inspect and invoke

```bash
lagrange service inspect account-summary
lagrange service status account-summary
lagrange service list
```

`inspect` accepts a project directory or service name. Desired state is not
achieved readiness: the installation must converge, with current-generation
compiled Bindings and ready Cells. Query `SHOW SERVICE $1` with
`{"service_name":"account-summary"}` for the catalog view.

For the Hono scaffold:

```bash
curl -fsS -u "$PGUSER:$PGPASSWORD" \
  -H 'content-type: application/json' \
  -d '{"accountId":101}' \
  http://127.0.0.1:8080/amounts/summary
```

The CLI's direct call surface is:

```bash
lagrange service call account-summary--call--summarize-amounts \
  --arguments '{"accountId":101}' --idempotency-key call-101-v1
```

Its SQL equivalent is `CALL BINDING $1` with a JSON payload containing
`schema_version: 2`, `name`, `arguments`, and the optional `idempotency_key`.
A Binding call's idempotency contract does not apply to arbitrary SQL writes.

## Revision changes and removal

Rebuild, publish, and deploy a changed revision with a new deployment idempotency
key. Inspect achieved state and test the endpoint after the transition. Do not
infer zero downtime, in-flight completion, or a supported rolling-upgrade
contract merely because the route string is unchanged.

```bash
lagrange service remove account-summary --idempotency-key remove-v1
```

Lower-level lifecycle grammar includes `UPGRADE SERVICE $1`, `REMOVE SERVICE $1`,
`SHOW SERVICE $1`, and `SHOW SERVICES`. Use their JSON payload contracts; arbitrary
function-style SQL syntax or quoted service-name arguments are not equivalent.

## Bounds and security

Selectors are fixed single-table `SELECT` statements with optional declared typed
parameters. The ordinary batch limit is 4,096 rows. Larger scans need an explicit
bounded accumulator; arbitrary `run()` is not automatically paged. Partials use
bounded canonical finite JSON and may share semantic group keys. Default bounds
include 64 emits, 1,024 coordinated partial entries, and eight concurrent shard
runs, with per-component serialization. Sequential nested calls are bounded;
there is no global cross-partition snapshot.

HTTP uses Basic authentication and PostgreSQL wire supports explicit password/TLS
configuration. Admin ingress is unauthenticated and loopback by default; internal
node transport requires a trusted private network. See [security](security.md).

The [older account-summary example](../examples/call-binding-account-summary/README.md)
and several other retained demos use the older descriptor path. Their earlier
receipts do not establish that these instructions pass on a new source revision.

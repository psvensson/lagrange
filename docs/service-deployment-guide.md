# Building and deploying a service

This page describes the checked-in service CLI on `main` (requiring Node.js 22
LTS, `>=22.20.0 <23.0.0`). The [first-hour guide](tutorials/first-hour.md)
establishes the source-checkout layout and separates source-checkout evidence
from packed-consumer evidence. Use the CLI from the same revision as the target
server. A running SQL endpoint and an activated service are different
prerequisites.

## Scaffold and author

From the parent of the source checkout named `lagrange`, with its dependencies
installed as in the first-hour guide, select the Hono scaffold explicitly:

```sh
node lagrange/src/sea-entry.js service init account-summary --framework hono
cd account-summary
npm install
npm test
```

All following CLI commands assume this project directory and its sibling
source checkout.

Edit the route and distributed operation in `lagrange.service.js`. For the
shape of requests, partials and generated files, see the
[JavaScript service reference](reference/javascript-service-reference.md).
A host unit test can check application logic. To establish what clients
receive, invoke the compiled service at its public HTTP endpoint.

## Generate and build

Run the current compiler from the project directory. Main includes the
relative-path build repair, so the project argument `.` works:

```sh
node ../lagrange/src/sea-entry.js service generate .
node ../lagrange/src/sea-entry.js service build .
```

Generate validates the source and writes the component entry, runtime types,
Bindings and permissions. Build compiles the entry to a WASI component and
stamps its artifact descriptor into the deployment records. Keep the emitted
files with the build whose bytes they identify. An incompatible component
requires a rebuild for the selected target.

## Publish and deploy

These stages need a reachable Lagrange PostgreSQL-wire endpoint with credentials
authorized for service lifecycle SQL. Configure the client connection for that
endpoint with `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and `PGPASSWORD`,
and use the TLS settings required by the deployment. These client settings
do not start or configure a server listener.

Publish the built component with the source CLI:

```sh
node ../lagrange/src/sea-entry.js service publish .
```

**Chunked publication and sealed receipt.** `service publish` streams the
compiled WASI component over PostgreSQL-wire using chunked
`PUBLISH SERVICE ARTIFACT` (`begin`, 1 MiB `chunk` uploads, and `seal` - 13
chunks for the ~13.3 MB Hono scaffold), staying below the 16 MiB per-message
PostgreSQL-wire ceiling that blocked pre-chunking revisions (such as
[`cbbe002aa`](https://github.com/psvensson/lagrange/commit/cbbe002aa451408cf74dffacbc003c3b871dc515)
with SQLSTATE `08P01`). On seal, the server returns the canonical authenticated
`tenantId`, `packageId`, `manifestDigest`, and `payloadDigest`, and the CLI
writes `.lagrange/publish-receipt.json` containing that server-derived package
identity along with the manifest, bindings, and access policies.

Deploy and inspect using that receipt:

```sh
node ../lagrange/src/sea-entry.js service deploy .lagrange/publish-receipt.json --idempotency-key account-summary-v1
node ../lagrange/src/sea-entry.js service inspect account-summary
```

Pass the publish receipt as the positional deploy argument (the CLI does not
accept a bare package ID alone). `service deploy` installs the sealed package
under its canonical server-derived tenant/package identity and applies the
declared bindings and access policies. Reuse an idempotency key only for the
same intended operation.

## Observe readiness

Inspect by service name. Check achieved readiness and the status of the
current revision's publicly invocable Bindings. If rollout failed, inspect
the readiness reason and the latest failure. A successful install reply
acknowledges the request; an authenticated HTTP invocation with a known input
checks the service's response. Node readiness and a service health route
answer different questions.

## Invoke, update and remove

The HTTP route and request schema come from the deployed application. Supply
the HTTP Basic credentials configured for its PostgreSQL-wire verifier. Check
the actual output for two different valid inputs and for an input the route
should refuse. A direct SQL `CALL BINDING` can exercise a distributed operation
but does not pass through the application's HTTP validation.

An update produces a different build digest, an active new revision, and a
changed result for the same request at the original endpoint. On pinned
`origin/main` `897224897`, the full single-node v0.1.0 to v0.1.1 update journey
(chunked `publish`, `deploy`, `inspect` convergence, changed response
`"needsReview": true` and HTTP 400 `invalid_account_id` at
`POST /amounts/summary`, and `remove`) passed end-to-end on both a clean source
checkout and a locally packed tarball consumer (`lagrange-server-0.4.5.tgz`
packed from `897224897`, separate from the earlier registry `0.4.5` release cut
from `9e176795`). Because `service deploy` submits install, binding, and access
requests asynchronously, a new deployment key by itself does not establish that
the active revision changed: wait for `service inspect` to report `ready: true`
on the new version and verify the served HTTP result before claiming an update.
The [execution contract](execution-semantics.md) describes replay and revision
boundaries.

To request removal of this example installation:

```sh
node ../lagrange/src/sea-entry.js service remove account-summary --idempotency-key remove-account-summary-v1
```

Removal records lifecycle intent. Stop the disposable node separately.
See [security](security.md) for the private-network boundary and
[operations readiness](operations-readiness.md) for version and recovery limits.

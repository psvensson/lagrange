# Building and deploying a service

This page describes the checked-in service CLI on main. The
[first-hour guide](tutorials/first-hour.md) establishes the source-checkout
layout and explains the scope of original proof. Use the CLI from the same
revision as the target server. A running SQL endpoint and an activated service
are different prerequisites.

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

**Chunked publication and wire bounds.** `service publish` uploads the built
`.lagrange/component.wasm` payload in bounded 1 MiB raw chunks through
`PUBLISH SERVICE ARTIFACT $1` (`begin`, `chunk`, `seal`). Each JSON frame
encodes one chunk (~1.34 MiB base64 JSON), staying beneath the 2 MiB lifecycle
SQL payload cap (`MAX_LIFECYCLE_PAYLOAD_BYTES`) and well below the 16 MiB
PostgreSQL-wire message limit. Single-blob payloads and `artifact_source`
fields are retired and refused. (Historical note: before chunked publication
landed in `0.4.3`, commit
[cbbe002aa](https://github.com/psvensson/lagrange/commit/cbbe002aa451408cf74dffacbc003c3b871dc515)
sent a 13,290,666-byte component as 17,720,888 bytes of base64 in one message,
exceeding the 16,777,216-byte wire limit with SQLSTATE `08P01`.)

When publication seals the artifact, the server returns the canonical
server-derived `tenantId`, `packageId`, `manifestDigest`, and `payloadDigest`,
and the CLI writes `.lagrange/publish-receipt.json` containing that package
identity together with the manifest, bindings, and access policies. Re-running
`service publish` for an already sealed artifact is idempotent and reports
`alreadySealed: true`.

Deploy and inspect using the publish receipt (or the project directory):

```sh
node ../lagrange/src/sea-entry.js service deploy .lagrange/publish-receipt.json --idempotency-key account-summary-v1
node ../lagrange/src/sea-entry.js service inspect account-summary
```

Pass `.lagrange/publish-receipt.json` or the project directory as the
positional deploy argument (the CLI does not accept a bare package ID without
a manifest and bindings). `service deploy` submits `INSTALL SERVICE $1`,
verifies that the installed `package_id` matches the receipt's server-derived
`packageId` (failing closed with `PACKAGE_ID_MISMATCH` otherwise), and then
applies `CREATE BINDING $1` and `CONFIGURE SERVICE ACCESS $1`. Reuse an
idempotency key only for the same intended operation.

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

An update should produce a different build digest, an active new revision and
a changed result for the same request at the original endpoint. The single-node
source journey (build, chunked publish, receipt-only deploy, authenticated HTTP
invocation, live `0.1.0` to `0.1.1` update, and removal) is exercised
end-to-end by
`test/integration/first-hour-hono-onboarding-replay.integration.test.js`;
multi-host traffic, throughput, and fault-tolerance qualification remain
separate claims. The source CLI's `deploy`
submits install, binding and access requests; a new deployment key by itself
does not establish that the active revision changed. Verify the served result
and current installation (`service inspect`) before claiming an update. The
[execution contract](execution-semantics.md) describes replay and revision
boundaries.

To request removal of this example installation:

```sh
node ../lagrange/src/sea-entry.js service remove account-summary --idempotency-key remove-account-summary-v1
```

Removal records lifecycle intent. Stop the disposable node separately.
See [security](security.md) for the private-network boundary and
[operations readiness](operations-readiness.md) for version and recovery limits.

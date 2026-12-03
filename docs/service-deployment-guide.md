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

Attempt publication with the source CLI:

```sh
node ../lagrange/src/sea-entry.js service publish .
```

**Current source boundary.** At main commit
[cbbe002aa](https://github.com/psvensson/lagrange/commit/cbbe002aa451408cf74dffacbc003c3b871dc515)
the CLI still encodes the whole WASM component into one SQL parameter, and
the PostgreSQL-wire single-message limit is 16 MiB. The independently packed
candidate produced a component of about 13.29 MB before encoding; its base64
representation alone exceeds that message limit. The earlier released
composition refused publication with SQLSTATE `08P01`. The larger-limit
server used in the subsequent source invocation proof is not part of this
main revision. This is a source-identified blocker, not a newly executed
main failure. Do not bypass the limit or create a synthetic receipt. See
the [first-hour evidence](tutorials/first-hour.md#evidence-and-released-artifacts).

On a deployment where publication succeeds, the CLI writes a receipt
containing the package identity, manifest, bindings and access policies. These
are the subsequent CLI stages, conditional on that receipt:

```sh
node ../lagrange/src/sea-entry.js service deploy .lagrange/publish-receipt.json --idempotency-key account-summary-v1
node ../lagrange/src/sea-entry.js service inspect account-summary
```

Pass the publish receipt as the positional deploy argument. The current CLI
does not accept a package ID alone. Deploy requests installation and applies
the bindings and access policies. Publication currently derives its receipt
package ID using the default tenant, while installation can return a different
authenticated tenant identity. Do not treat a receipt as proof of clean remote,
identity-only deployment. Reuse an idempotency key only for the same intended
operation.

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
a changed result for the same request at the original endpoint. The full
current-main journey remains unqualified at the publication boundary. The source CLI's `deploy`
submits install, binding and access requests; a new deployment key by itself
does not establish that the active revision changed. Verify the served result
and current installation before claiming an update. The
[execution contract](execution-semantics.md) describes replay and revision
boundaries.

To request removal of this example installation:

```sh
node ../lagrange/src/sea-entry.js service remove account-summary --idempotency-key remove-account-summary-v1
```

Removal records lifecycle intent. Stop the disposable node separately.
See [security](security.md) for the private-network boundary and
[operations readiness](operations-readiness.md) for version and recovery limits.

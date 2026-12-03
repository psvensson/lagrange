# Building and deploying a service

Use this page to interpret the service CLI stages and diagnose a failure. The
[first-hour guide](tutorials/first-hour.md) covers the developer exercise and
its qualification status. A running SQL endpoint and an activated service are
different prerequisites.

## Scaffold and author

With the Lagrange CLI installed, select the Hono scaffold explicitly:

```sh
lagrange service init account-summary --framework hono
cd account-summary
npm install
```

Edit the route and distributed operation in `lagrange.service.js`. For the
shape of requests, partials and generated files, see the
[JavaScript service reference](reference/javascript-service-reference.md).
A host unit test can check application logic. To establish what clients
receive, invoke the compiled service at its public HTTP endpoint.

## Generate and build

Run these commands from the generated project directory with the compiler
toolchain installed. The published 0.4.2 builder needs the absolute
project path to resolve the generated entry.

```sh
lagrange service generate .
lagrange service build "$PWD"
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

The first-hour exercise verified compilation with the 0.4.2 npm CLI. On
Linux the installed node stopped during startup. With a node started from
the matching source tag, the CLI reached `lagrange service publish .` and
the server refused the generated component with SQLSTATE `08P01`. The client
encodes the whole component in one SQL parameter; for this build the encoded
request exceeds the server's 16 MiB PostgreSQL-wire message limit. The refusal
precedes storage and produces no publish receipt. See the [first-hour
guide](tutorials/first-hour.md) for what you can run before that boundary.

On a deployment where publication succeeds, the CLI writes a receipt
containing the package identity, manifest, bindings and access policies. These
are the subsequent CLI stages, conditional on that receipt:

```sh
lagrange service deploy .lagrange/publish-receipt.json --idempotency-key account-summary-v1
lagrange service inspect account-summary
```

Pass the publish receipt as the positional deploy argument. A package ID
alone lacks the registration data consumed by this CLI. Deploy requests
installation and applies the bindings and access policies. Reuse an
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
a changed result for the same request at the original endpoint. The 0.4.2
exercise stops before publishing either revision. The source CLI's `deploy`
submits install, binding and access requests; a new deployment key by itself
does not establish that the active revision changed. Verify the served result
and current installation before claiming an update. The
[execution contract](execution-semantics.md) describes replay and revision
boundaries.

To request removal of this example installation:

```sh
lagrange service remove account-summary --idempotency-key remove-account-summary-v1
```

Removal records lifecycle intent. Stop the disposable node separately.
See [security](security.md) for the private-network boundary and
[operations readiness](operations-readiness.md) for version and recovery limits.

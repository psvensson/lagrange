---
audience: developer
documentClass: current
---

# JavaScript service reference

This reference describes the Fetch service source and component interface in
the checked-in compiler. Use the [first-hour guide](../tutorials/first-hour.md)
for the current onboarding path and its execution status.

## Define the service

The guest-safe ESM package entry is `lagrange-server/authoring`. The Hono
scaffold vendors the same authoring helpers in its project. Import
`defineService`, `distributed` and `sql` from the generated project's
`./authoring/index.js`. Keep the server package root and Node built-ins out of
guest code. Dependencies must run in the component's supported environment.

The Hono scaffold exports `defineService({name, version, operations, fetch: app.fetch})`. Its `operations` object gives each operation an explicit name.
The Fetch component target is `service-cell-v2` and supports zero, one or
multiple operations. `legacy_artifact_rebuild_required` identifies an older
component rejected by the successor artifact validator.

## Handle an HTTP request

The Fetch entry receives a `Request` and a request-scoped environment. It
returns a `Response` or a promise of one. In Hono, read the admitted URL,
query, headers and body through the request API. Parse JSON in the application
and validate the required fields before dispatching a call. Returning 400 for
an invalid account prevents an accidental unfiltered request. Public ingress registers GET, POST, PUT, PATCH and DELETE for service dispatch.
The app routes the admitted requests within its configured mount.

From the generated account-summary route, after validation:

```js
const summary = await c.env.lagrange.call(summarizeAmounts, {accountId});
return c.json(summary, 200);
```

Pass the operation descriptor declared on this service. The environment
carries the authenticated principal, tenant, deadline and cancellation signal.
The host checks the allowed operation. Await each individual call before issuing another on the same request.
The [execution semantics](../execution-semantics.md) also explain the grouped
child-call interface present in source after 0.4.2. The client is scoped to the invocation and must never be
retained for a later request. The component collects a bounded response.
A HEAD response or a body-forbidden status has no response body.

The Fetch interface handles inbound HTTP. It grants no ambient outbound
network, filesystem, clocks, randomness or general-purpose SQL client. Put third-party HTTP calls in the calling application. Server logs and inspection can diagnose admission
and activation. Check a particular middleware's dependencies before using it
inside a compiled service.

## Declare a distributed operation

| Field | Role |
| --- | --- |
| `statement` | A single-table `SELECT` in the `sql` template tag. JavaScript interpolation is rejected. |
| `parameters` | Ordered typed parameter declarations corresponding to SQL placeholders `$1` through `$N`. Bind the named arguments as integers, finite numbers, booleans or text, subject to declared nullability and bounds. |
| `run(rows, args, {emit})` | Processes one bounded local batch. Emit each contribution with `emit(groupKey, value)`. The return value of `run` is bookkeeping. |
| `partialSchema` | Describes the values this operation emits. Values are checked against the bounded finite-JSON contract. |
| `reduce(partials, args)` | Receives ordered `[groupKey, value]` pairs after all expected shards complete. Returns the application result. |

Each selected partition reads its local replica. For inputs spanning multiple
pages, declare the accumulator functions `init(args)`, `step(state, rows,
args)` and `finish(state, args, context)`, with a bounded `stateSchema` for
structured state. Each page advances the state over the shard's pinned read
view. A plain batch `run` cannot handle excess input by dropping rows.
Partition reads do not share a global snapshot.

Group keys may repeat across partitions. A separate delivery identity lets
the coordinator preserve both contributions to the same account or category.
Finite JSON includes null, booleans, finite numbers, strings, arrays and
plain records within the declared schema and byte, depth and entry limits.
Make conversions explicit when translating SQL values to application units.
Non-finite numbers, cycles, excess data or schema violations cause refusal.
A missing or failed shard prevents publication of a complete result.

See the [worked example](../native-programming-model.md#worked-example) for
the shape of the partials and the [execution contract](../execution-semantics.md)
for the actual budgets, retries, direct-call invocation keys and cancellation
semantics.

## Project files

Edit the Hono routes, operation definitions and version in `lagrange.service.js`.
Manage dependencies in `package.json` and keep application source and tests
in version control. The compiler writes `generated-entry.js` and
`runtime-types.d.ts` at the project root and the lifecycle records under
`.lagrange/deployment/`. Build produces the component at
`.lagrange/component.wasm`; publishing writes `.lagrange/publish-receipt.json`.
Regenerate these outputs from the authored service. A host test alone cannot
show that the compiled component was installed or invoked.

See [building and deploying](../service-deployment-guide.md) for the CLI stages
and [execution semantics](../execution-semantics.md) for failure diagnosis.

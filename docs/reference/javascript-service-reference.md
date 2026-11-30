---
audience: developer
documentClass: current
---

# JavaScript Service Reference

The supported service artifact uses a standard Fetch entry, optionally implemented
with Hono, and the `service-cell-v2` component contract. The guest-safe descriptors
are exported from `lagrange-server/authoring` and vendored by the explicit Hono
scaffold:

```bash
lagrange service init my-service --framework hono
cd my-service
npm install
```

The default scaffold emits the older `handlers` / `http.get` / `http.post`
descriptor contract, still accepted by production. Its handler receives a
normalized body object and synchronous `call` / `json` helpers. That request shape
differs from the Fetch API documented below. The successor-only rejection guard
is optional and is not enabled by current production startup. An embedding that
enables `requireSuccessorArtifact` gets the error code `legacy_artifact_abi_unsupported` from
`assertSuccessorServiceArtifact`; the lifecycle owner reports
`LEGACY_ARTIFACT_ABI_UNSUPPORTED`. That opt-in refusal is not the default.

## `defineService(definition)`

```js
import {Hono} from 'hono';
import {defineService} from './authoring/index.js';

const app = new Hono();
app.get('/health', (c) => c.json({ok: true}));

export default defineService({
  name: 'my-service',
  version: '0.1.0',
  operations: {},
  fetch: app.fetch,
});
```

| Field | Meaning |
| --- | --- |
| `name` | Service name; deployment validates the kebab-case name grammar |
| `version` | Version string validated by the manifest contract |
| `operations` | Object keyed by explicit operation IDs; zero, one, or multiple operations |
| `fetch(request, context)` | Fetch entry returning `Response` or `Promise<Response>` |
| `mount` | Optional host/path-prefix declaration; defaults to `*` and `/` |
| `dependencies` | Optional list of canonical outbound call Binding names |

A Fetch definition cannot also declare `handlers`. Explicit operation keys own
identity, never `Function.name`. The compiler emits one request Binding for the
Fetch mount and call Bindings for declared operations.

## Request-scoped client

A Fetch application's environment exposes `context.lagrange.call(operation, args)`;
in Hono use `c.env.lagrange.call`. Await its result:

```js
const summary = await c.env.lagrange.call(summarizeAmounts, {accountId: 101});
return c.json(summary);
```

`Request`, `Response`, `Headers`, and promise-based Fetch application code are part
of this boundary. It is incorrect to require every promise to resolve synchronously.
The application receives server-derived principal/tenant context, its deadline,
and cancellation signal. Declared operations/dependencies and durable access policy
restrict outbound calls. A caller cannot supply platform identity in arguments.

The request owner permits bounded sequential child calls, with one outstanding
child at a time. Concurrent child calls and grandchildren are refused. Invocation
cancellation and waiter detachment do not prove rollback of committed effects.

## `distributed(options)`

```js
import {distributed, sql} from './authoring/index.js';

const summarizeAmounts = distributed({
  statement: sql`SELECT id, amount_cents FROM account_activity WHERE account_id = $1`,
  parameters: [{name: 'accountId', type: 'integer'}],
  partialSchema: {type: 'number'},
  run(rows, _args, {emit}) {
    emit('total', rows.reduce((sum, row) => sum + Number(row.amount_cents), 0));
    return {scanned: rows.length};
  },
  reduce(partials) {
    return {totalCents: partials.reduce((sum, [, value]) => sum + value, 0)};
  },
});
```

- `statement` is a literal single-table `SELECT` descriptor.
- `parameters` declares typed selector slots corresponding to `$1..$N`; canonical
  types include `integer`, `number`, `text`, and `boolean`, with declared nullability
  and bounds. Use `parameters`, not the rejected `params` option.
- `partialSchema` declares the partial-value shape. Use `partialSchema`, not
  the rejected `partial` option.
- `run(rows, args, {emit})` receives a bounded local batch on the partition leader's
  host. Its return value is local bookkeeping; reduction consumes emitted values.
- `reduce(partials, args)` receives complete, deterministically ordered pairs of
  semantic group key and value, then returns the final result.

Repeated group keys are admitted. For example, `total` emitted by two shards
produces two contributions; the reducer sums them explicitly. Delivery identity
separately handles transport duplicate detection.

## Literal SQL and typed parameters

The `sql` tag freezes literal statement text. JavaScript interpolation throws
`AuthoringError`. Typed invocation parameters bind values in that fixed SQL; they
never substitute identifiers or arbitrary SQL. Joins and multiple statements are
outside the distributed selector contract. A usable predicate on the declared
partition key may narrow routing; an unrelated filter can still scatter.

## Bounded paging

Ordinary `run()` receives one bounded batch, 4,096 rows by default. It is not
silently invoked once for every page. An oversized ordinary batch is refused.

For larger inputs declare an accumulator using `init(args)`,
`step(state, rows, args)`, `finish(state, args, context)`, `stateSchema`, `pageKey`,
and the paging bounds supported by its generated Binding. Use `stateSchema`, not
`state`. The runtime retains bounded accumulator progress over a pinned shard read
view. `finish` produces final shard contributions; it must not assume unlimited
state or input. See [execution semantics](../execution-semantics.md).

## Finite JSON and limits

The codec owner is `src/service/call-canonical-partial-codec.js`. Values may be
finite numbers, strings, booleans, null, dense arrays, and plain records conforming
to the declared schema. Non-finite numbers, cycles, accessors, functions, proxies,
and unsupported object shapes are rejected.

| Codec bound | Default |
| --- | ---: |
| Array length | 1,024 |
| Encoded contribution bytes | 65,536 |
| Nesting depth | 16 |
| Group-key bytes | 1,024 |
| Record fields | 128 |
| String bytes | 16,384 |

The ordinary emit bound is 64 per shard invocation and the coordinator's default
partial-entry cap is 1,024. Paging, input, output, memory, deadline, and cumulative
byte bounds remain separate. Use the owner's typed error code, not invented
`CALL_*_BUDGET_EXCEEDED` names; codec refusals include `partial_byte_overflow`,
`partial_depth_overflow`, and `invalid_partial_value`.

## Guest boundary

The build owner disables ambient randomness, stdio, clocks, host HTTP, and the
fetch-event engine feature. A standard Fetch application entry does not grant
outbound networking or Node.js APIs. Bundling rejects `node:*` imports and the
server root package `lagrange-server`; import the guest-safe authoring subpath.

A component instance serializes execution. Shards on different instances may
execute concurrently within the invocation's bounded pool. This is not a promise
of one global snapshot or exactly-once guest side effects.

## Generated files and deployment

`generate` writes `generated-entry.js` and `runtime-types.d.ts` at the project root,
plus deployment records under `.lagrange/deployment/`. `build` produces
`.lagrange/component.wasm` and `dist/component.wasm`. `publish` prints JSON and
writes `.lagrange/publish-receipt.json`.

```bash
lagrange service generate .
lagrange service build "$PWD"
lagrange service publish .
lagrange service deploy .lagrange/publish-receipt.json --idempotency-key deploy-v1
lagrange service inspect my-service
```

The CLI accepts a project or receipt file, not `--package-id`. Generation, build,
installation intent, achieved readiness, and a successful public invocation are
separate checks. The generated Hono scaffold's host test still exercises an unused
legacy handler; test the authored Fetch entry and the deployed endpoint explicitly.

See the [first-hour tutorial](../tutorials/first-hour.md),
[complete programming example](../native-programming-model.md), and
[deployment guide](../service-deployment-guide.md).

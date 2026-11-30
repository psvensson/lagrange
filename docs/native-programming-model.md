# The Lagrange Programming Model

A service combines an HTTP application with declared data-local operations.
The compiler builds a WASI component and generates its Artifact / Binding / Cell
records. An operation's `run()` executes beside each selected partition leader;
its `reduce()` combines bounded contributions.

## Start with the current component contract

Use the explicit Fetch/Hono scaffold:

```bash
lagrange service init account-summary --framework hono
cd account-summary
npm install
lagrange service generate .
lagrange service build "$PWD"
lagrange service publish .
lagrange service deploy .lagrange/publish-receipt.json --idempotency-key deploy-v1
```

The Fetch scaffold emits a `service-cell-v2` artifact. The CLI's default scaffold
and several checked-in examples use the older `handlers` / `http.post` descriptor
path, which production still accepts. A stricter successor-only guard exists but
is not enabled by the production composition. Use `--framework hono` explicitly
for the Fetch API and verify achieved service state after deployment. See the
[first-hour walkthrough](tutorials/first-hour.md) for server setup and current
execution limits.

WASM is the supported execution provider. OCI descriptors and lifecycle scaffolding
do not establish managed container execution.

## A complete source-level example

This service uses typed SQL parameters and structured partials. It requires an
`account_activity(id, account_id, amount_cents)` table in Lagrange.

```js
import {Hono} from 'hono';
import {defineService, distributed, sql} from './authoring/index.js';

const summarizeAmounts = distributed({
  statement: sql`SELECT id, account_id, amount_cents FROM account_activity WHERE account_id = $1`,
  parameters: [{name: 'accountId', type: 'integer'}],
  partialSchema: {
    type: 'record',
    fields: {
      count: {type: 'integer'},
      totalCents: {type: 'integer'},
    },
  },
  run(rows, _args, {emit}) {
    if (rows.length > 0) {
      emit('amounts', {
        count: rows.length,
        totalCents: rows.reduce((sum, row) => sum + Number(row.amount_cents), 0),
      });
    }
    return {scanned: rows.length};
  },
  reduce(partials, {accountId}) {
    return partials.reduce((result, [, partial]) => ({
      accountId,
      transactions: result.transactions + partial.count,
      totalCents: result.totalCents + partial.totalCents,
    }), {accountId, transactions: 0, totalCents: 0});
  },
});

const app = new Hono();
app.post('/amounts/summary', async (c) => {
  const {accountId} = await c.req.json();
  if (!Number.isSafeInteger(accountId)) {
    return c.json({error: 'invalid_account_id'}, 400);
  }
  const result = await c.env.lagrange.call(summarizeAmounts, {accountId});
  return c.json(result);
});

export default defineService({
  name: 'account-summary',
  version: '1.0.0',
  operations: {summarizeAmounts},
  fetch: app.fetch,
});
```

Object keys identify operations. The compiler derives call Binding names and
outbound-call policy. A Fetch service has one request Binding for its mount;
Hono routes are handled within that application. The default mount is host `*`,
path prefix `/`; use an explicit mount when several applications share ingress.
A component may declare zero, one, or multiple operations.

## Selectors and input

A distributed selector is literal, single-table `SELECT` text fixed at deployment.
The `sql` tag rejects JavaScript interpolation. Declare `parameters` to bind typed
invocation arguments to `$1..$N`; ordinary arguments do not rewrite SQL.

Typed predicates can reduce the local input and may narrow partitions when the
predicate matches the table's partition key. A filter on an unrelated column can
still scatter. Do not equate parameterization with guaranteed single-partition
routing.

The ordinary `run(rows, args, {emit})` path receives a bounded local batch, with
4,096 rows by default. An oversized batch is refused. Larger scans need an
explicit bounded accumulator declared with `init`, `step`, `finish`, `stateSchema`,
and its paging contract. The runtime advances that accumulator over a pinned
shard read view; it does not repeatedly invoke an arbitrary `run()` and assume
its results are mergeable. This is bounded paging, not an unbounded cursor.

## Partials and reduction

Partial values use canonical finite JSON: numbers, strings, booleans, null,
arrays, and plain records within codec and declared schema bounds. Cycles,
non-finite numbers, functions, and unsupported object shapes are refused.
The default emit bound is 64 and the coordinated partial-entry cap is 1,024.

Semantic group keys may repeat across shards. In the example above every shard
emits `amounts`; the reducer receives every distinct contribution. Transport
delivery identity is separate from that semantic key. Contributions arrive at
reduction in deterministic order, but the application must implement its own
sum, grouping, ranking, or merge logic.

`run()`'s return value is local bookkeeping; coordinated output leaves through
`emit()`. A valid empty shard still completes its slot. Missing or failed work
is not an empty contribution.

The coordinator requires complete, fresh shard slots before reduction and
publishes one atomic result snapshot. This is exactly-once result visibility,
not exactly-once guest execution or a global cross-partition snapshot.

## HTTP and calls

The Fetch entry receives a standard `Request` and returns a `Response` or a
promise of one. Hono exposes the request-scoped client as `c.env.lagrange`.
Await `lagrange.call(operation, arguments)`; bounded sequential child calls are
supported, with one outstanding child at a time. Concurrent child calls and
grandchildren are not admitted by that contract.

The ingress authenticates HTTP Basic credentials through the configured
PostgreSQL-wire credential verifier. Tenant and principal authority come from
the server, not request payload fields. Declared dependencies and generated
access policy restrict outbound calls.

Cancellation belongs to the invocation. Detaching one waiter does not cancel
shared work while other waiters remain. Cancellation cannot establish rollback
of an effect already committed. Direct `CALL BINDING` accepts a caller idempotency
key; ordinary SQL mutations do not gain that contract.

## Packaging and deployment

`generate` produces `generated-entry.js`, `runtime-types.d.ts`, and the records
under `.lagrange/deployment/`. `build` emits `.lagrange/component.wasm` and an
OCI artifact layout. OCI is packaging here, not container execution.

`publish` sends the component through the artifact-publication owner, prints JSON,
and writes `.lagrange/publish-receipt.json`. `deploy` consumes either the project
or that receipt through lifecycle SQL. A deployment client needs the receipt,
credentials, and an idempotency key; the CLI does not accept `--package-id`.

Desired installation is distinct from achieved readiness. Use
`lagrange service inspect <service-name>` and exercise the actual endpoint.
Deployment success alone does not guarantee zero downtime or successful data-local
execution.

## Choosing an operation

Good candidates examine much more data than they return and admit bounded
partition-local work plus a correct global merge. Simple indexed SQL or a SQL
top-N query may already return the smallest useful result. Compare those paths
before assuming a benefit.

A local top-K algorithm is valid only when its ownership and merge assumptions
hold. If one logical group spans partitions, merge its sufficient statistics
before ranking; discarding local candidates prematurely can lose a global winner.
The checked-in MovieLens harness has a documented counterexample and is not
current proof of a general exact top-N algorithm.

See [JavaScript service reference](reference/javascript-service-reference.md),
[execution semantics](execution-semantics.md), and
[deployment](service-deployment-guide.md).

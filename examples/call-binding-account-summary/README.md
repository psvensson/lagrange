# Account summary: one endpoint, distributed execution

This is a handler-based code-first public-path fixture. It normalizes to the
`service-cell` target and generates schema-v2 Bindings. Current main still
accepts this shape: the successor-only admission check is optional and is not
enabled by the production bootstrap or CLI router. The Fetch/Hono source shape
uses `service-cell-v2` instead; see the
[JavaScript service reference](../../docs/reference/javascript-service-reference.md).
The two source shapes must not be described as the same compiled ABI.

An application sends one authenticated HTTP request. The service handler calls
one declared distributed operation. Lagrange runs the operation beside each
selected partition, coordinates the emitted partials, runs the reducer, and
returns one JSON response.

```text
POST /accounts/summary
  -> handler
  -> run() on partition A
  -> run() on partition B
  -> bounded numeric partials
  -> reduce()
  -> HTTP response
```

The authored service is one file:
[`lagrange.service.js`](lagrange.service.js) (169 lines, including comments and
typed error mapping).

Keep that file separate from
[`run-call-binding-account-summary.js`](run-call-binding-account-summary.js):

| File | Role | Do you write this in your own service? |
| --- | --- | --- |
| [`lagrange.service.js`](lagrange.service.js) | The application service: HTTP handlers (`accountSummary`, `accountHealth`), distributed operation (`summarizeAccountActivity`), partition `run()`, and `reduce()`. | **Yes** - this is the entire service definition. |
| [`generated-entry.js`](generated-entry.js) | Checked-in WASI bridge fixture consumed directly by this runner. | **No** - normal projects obtain their entry from `lagrange service generate .`. |
| [`run-call-binding-account-summary.js`](run-call-binding-account-summary.js) | Self-contained proof harness: boots a disposable node, seeds 150 rows, splits the table into 2 partitions, installs the service, verifies HTTP + `CALL BINDING` + refusal + idempotent replay, and prints the JSON report. | **No** - in your own project, the CLI provides separate generate, build, publish, and deploy stages. Use an absolute project path for build, such as `lagrange service build "$PWD"`; the current bundler rejects `build .`. |

The checked-in bridge is not byte-identical to the current generator output:
it imports the authoring descriptor kinds, whereas the current emitter inlines
their sealed string values. The runner builds this file directly rather than
regenerating it. Its compilation therefore does not by itself verify fidelity
to the current generated entry.

## What to notice before reading the code

Four details prevent the most common misreadings:

- The SQL selector is fixed when the operation is deployed. `accountId` does
  **not** become a SQL parameter; `run()` filters the bounded local row batch.
- `run()` executes once per selected partition on that partition leader's host.
  The selected rows stay there.
- Only values sent through `emit(key, value)` participate in the coordinated
  result. The object returned by `run()` is per-shard bookkeeping.
- `reduce()` runs only after every expected shard has produced a valid,
  disjoint partial set. One failed shard means no partial answer.

A useful reading order in `lagrange.service.js` is `summarizeRun` ->
`summarizeReduce` -> `handleAccountSummary` -> the final `defineService`
declaration. That order follows the data from partition-local work back to the
HTTP response.

## What the developer writes

```js
import {defineService} from '../../src/authoring/define-service.js';
import {distributed} from '../../src/authoring/distributed-operation.js';
import {http} from '../../src/authoring/request-handler.js';
import {sql} from '../../src/authoring/sql-template.js';

const summarizeAccountActivity = distributed({
  statement: sql`SELECT id, account_id, amount_cents, flagged FROM account_activity`,
  run: summarizeRun,
  reduce: summarizeReduce,
});

export default defineService({
  name: 'account-summary',
  version: '1.0.0',
  operations: {summarizeAccountActivity},
  handlers: {
    accountSummary: http.post('/accounts/summary', {
      calls: [summarizeAccountActivity],
      handle: handleAccountSummary,
    }),
    accountHealth: http.get('/accounts/health', {
      handle: handleAccountHealth,
    }),
  },
});
```

Object keys provide the source identities. The compiler derives the component
entry, manifest, request Bindings, call Binding, and outbound-call policy.
There is no package ID, manifest digest, or durable Binding-name string in the
authored service.

The full file contains the partition function, reducer, HTTP handlers, typed
failure mapping, and the denial probe used by the runner.

## Run it

Requirements: Node.js 22.12 or newer and repository dependencies.

```bash
npm install
npm run demo:account-summary
```

The runner:

1. builds the service into a genuine WASI component;
2. generates the deployment records from `lagrange.service.js`;
3. starts one disposable Lagrange node;
4. creates and fills `account_activity`;
5. forces the table into two partitions;
6. deploys the generated Artifact, Bindings, and access policy;
7. invokes the HTTP summary and health routes;
8. invokes the direct `CALL BINDING` surface;
9. proves an undeclared call target is refused before dispatch;
10. proves an HTTP replay with the same idempotency key does not rerun the
    nested distributed call; and
11. prints a machine-readable report and shuts down.

## What the application sees

```text
POST /accounts/summary
Authorization: Basic ...
Content-Type: application/json

{"accountId":202}
```

Response:

```json
{
  "accountId": 202,
  "transactions": 50,
  "totalCents": 535775,
  "largestCents": 17991,
  "meanCents": 10716,
  "flagged": 12,
  "contributingShards": 2
}
```

The same component also serves `GET /accounts/health`. That route declares no
distributed calls, so the compiler emits no outbound-call policy for it.
The component still contains the summary operation; a no-call handler is not
a request-only component.

## What runs where

For the summary route:

```text
request Cell
  -> call(summarizeAccountActivity, {accountId})
  -> fixed SELECT resolves two partitions
  -> each partition host reads its local bounded row batch
  -> run() filters account 202 and emits four numeric partials
  -> reduce() combines the complete partial set
  -> handler returns JSON
```

Only emitted partials enter the distributed exchange. The selected rows are
read on their partition host. The runner's output report includes a `locality`
summary quantifying this reduction for the 150-row, 2-partition table:

```json
{
  "locality": {
    "contributingShards": 2,
    "matchingRowsForAccount": 50,
    "partialPairsSentToReducer": 8,
    "partitionsScannedLocally": 2,
    "rawRowsSentToReducer": 0,
    "totalRowsInTable": 150
  }
}
```

Instead of pulling 150 table rows (or 50 matching account rows) over the
network to a central application tier, each of the 2 partitions scans its local
rows in place and emits 4 scalar partial pairs (`count:<shardKey>`,
`total:<shardKey>`, `largest:<shardKey>`, `flagged:<shardKey>`), so only 8
numeric partial pairs reach `reduce()` and `0` raw rows cross the reducer
boundary.

The runner uses one physical node, so both partition runs serialize on that
node. Multi-node integration tests exercise host-local row reads and overlapping
runs when partitions live on different nodes, but this command is not itself a
multi-node proof.

## Why this is useful

The example makes the source model concrete:

- endpoint, distributed operation, and reducer are reviewed together;
- the handler calls an operation descriptor rather than deployment wiring;
- the compiler derives least-authority call policy;
- the runtime owns partition resolution, activation, fan-out, retries, and
  reduction; and
- the application receives one ordinary HTTP response.

It also proves the difference between code-first authoring and the lower-level
Artifact / Binding / Cell runtime contract. Most developers should use the
former and let the compiler produce the latter.

## Boundaries of the proof

This example is intentionally small. It proves the functional path, not an
unbounded scan or a production scale claim. Its sums and counts could also be
expressed in SQL. Use it to understand execution, not to claim that WASM beats
a grouped SQL query. The [worked partials example](../../docs/native-programming-model.md#a-complete-source-level-example)
shows exactly what leaves each partition.

The fixture shape and current runtime bounds are distinct:

- the selector is a literal single-table `SELECT` fixed at deployment;
- the `accountId` argument is applied inside `run()`, not pushed into the SQL
  selector;
- one shard batch is limited to 4,096 rows by default and also has byte and
  deadline bounds;
- this fixture uses one `run()` batch and declares no page accumulator; the
  runtime also implements bounded recoverable paging with `init`, `step`, and
  `finish` for operations that declare that contract;
- this workload emits finite numbers under shard-specific keys; the current
  runtime accepts bounded canonical finite JSON partials and tracks delivery
  identity separately from semantic grouping keys;
- this handler makes one nested distributed call; current request invocations
  allow up to 16 sequential host calls by default, with one outstanding at a
  time and no recursive child chain;
- this fixture uses the pre-v2 compiler target with one distributed operation;
  the separate `service-cell-v2` target supports multiple operations;
- up to eight shard runs are dispatched concurrently by default, but one
  component instance executes one invocation at a time; and
- independently read partitions do not form one global snapshot.

Do not extrapolate from 150 rows to millions of rows per partition. A workload
that exceeds this fixture's one-batch selector contract needs narrower selection
or an operation authored for the current bounded page-accumulator surface.

## The refusal and replay checks

The denial probe asks the handler to name an operation that its generated
access policy does not allow. The host rejects it before route resolution or
execution; the handler maps the typed failure to HTTP 403.

The replay probe sends the same POST twice with one `Idempotency-Key`. The
second outer response is served from the durable invocation journal, and the
nested distributed call keeps one coordination result. This is exactly-once
visibility for the request result, not a universal exactly-once side-effect
claim.

## Continue

- [Programming model](../../docs/native-programming-model.md)
- [Execution semantics](../../docs/execution-semantics.md)
- [Technical evaluation](../../docs/evaluate.md)
- [MovieLens comparison](../service-data-affinity/README.md), which runs the
  same code-first WASI `call`-Binding model across a three-node multi-process
  workload and measures affinity-driven Cell placement

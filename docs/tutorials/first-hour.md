---
audience: developer
documentClass: current
---

# Build an account-summary service

Suppose an account has payments in two partitions. An application wants one
total, and a reviewer wants to know which accounts cross a threshold. In this
exercise you generate a service, run its account policy against two small input
batches, then change the policy and compile it to a new WASI component.

The published `lagrange-server@0.4.2` CLI can do this in an empty directory.
Its installed node has a [startup limitation](#deploy-and-invoke). The local
tests below exercise your JavaScript. They need no server or database credentials.

## Generate the service

Use Node.js 22.12 or newer, npm and a POSIX shell. Start in an empty directory
that you can discard after the exercise.

```sh
npm init -y
npm install --save-exact lagrange-server@0.4.2
./node_modules/.bin/lagrange service init amounts --framework hono
cd amounts
npm install
npm run generate
```

Open `lagrange.service.js`. Its Hono route, `POST /amounts/summary`, reads the
account ID and calls `await c.env.lagrange.call(summarizeAmounts, {accountId})`.
The operation selects account activity, totals the cents in a local row batch
and emits a count and sum. Its reducer combines contributions for the account.
For a sum alone, a grouped SQL query is also a good fit.

Generation prints `"handlers":["fetch"]`, `"operations":["summarizeAmounts"]`
and two binding names, `amounts--request--fetch` and
`amounts--call--summarize-amounts`. These connect the HTTP entry and the
distributed operation to their deployment records. You edit
`lagrange.service.js`. The compiler writes `generated-entry.js` and
`runtime-types.d.ts` at the project root and records under
`.lagrange/deployment/`. The generated project's `./src/handler.js` and bundled test in this release
exercise a separate helper. Editing that file has no effect on the Hono route.

## See what the reducer returns

Run the generated reducer with the contributions from two example batches.

```sh
node --input-type=module <<'JS'
import {operations} from './lagrange.service.js';
const partials = [
  ['101', {count: 1, totalCents: 1500}],
  ['101', {count: 1, totalCents: 2500}],
];
console.log(JSON.stringify(operations.summarizeAmounts.reduce(partials, {accountId: 101})));
JS
```

```json
{"accountId":101,"contributingShards":2,"totalCents":4000,"transactions":2}
```

Here you supplied the two contributions yourself. In a deployed service the
runtime selects the partitions, runs the operation there and delivers the
complete contributions to the reducer.

## Test two accounts and an invalid request

Save the following as `./test/policy.test.js` in your generated project. The first test passes sample
payment rows to the same partition function and reducer you will compile.
The second sends a standard Fetch request to the actual Hono route. A negative
account ID must return HTTP 400 before the handler asks for a distributed call.
Neither test opens a network listener.

```js
import assert from 'node:assert/strict';
import test from 'node:test';
import service, {operations} from '../lagrange.service.js';

const batches = [
  [{id: 1, account_id: 101, amount_cents: 1500},
   {id: 2, account_id: 202, amount_cents: 4200}],
  [{id: 3, account_id: 101, amount_cents: 2500},
   {id: 4, account_id: 202, amount_cents: 1800}],
];

test('two accounts have different totals', () => {
  const operation = operations.summarizeAmounts;
  for (const [accountId, totalCents] of [[101, 4000], [202, 6000]]) {
    const args = {accountId};
    const partials = [];
    for (const rows of batches) {
      operation.run(rows, args, {emit: (key, value) => partials.push([key, value])});
    }
    const result = operation.reduce(partials, args);
    assert.equal(result.totalCents, totalCents);
    assert.equal(result.transactions, 2);
    assert.equal(result.contributingShards, 2);
  }
});

test('invalid input stops in the Hono route', async () => {
  const request = new Request('http://localhost/amounts/summary', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({accountId: -1}),
  });
  const response = await service.fetch(request);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {error: 'invalid_account_id'});
});
```

From inside `amounts`, run the tests and compile the component.

```sh
node --test test/policy.test.js
../node_modules/.bin/lagrange service build "$PWD"
```

Both tests should pass. The build prints a JSON object with the component
path and artifact digest. Use the absolute project directory with this
release. Its generated build script passes `.` and the bundler rejects that
relative working directory. Keep the first digest for the next step.

## Change the review policy and rebuild

In the reducer in `lagrange.service.js`, add the following property to the
object returned with `accountId` and `totalCents`:

```js
needsReview: totalCents >= 5000,
```

Add `assert.equal(result.needsReview, accountId === 202)` after the total
assertion in your test. Account 101 totals 4,000 cents. Account 202 totals
6,000 cents and now needs review.

The generated service also accepts a missing or null account ID for an
all-account query. To make this an account-only endpoint, replace the block
from `const rawAccountId` up to the call to `c.env.lagrange.call` with:

```js
const accountId = body.accountId;
if (!Number.isSafeInteger(accountId) || accountId < 0) {
  return c.json({error: 'invalid_account_id'}, 400);
}
```

Change the test request body to `JSON.stringify({})` to exercise this refusal.
Run the tests and rebuild from the edited source.

```sh
node --test test/policy.test.js
npm run generate
../node_modules/.bin/lagrange service build "$PWD"
```

Both tests should pass. The route and operation names stay the same. The assertions show which account now needs review. Keep the new component
and its artifact digest together for publication.

## Deploy and invoke

A clean installation of the published 0.4.2 npm package on Linux exits during
node startup with `ORIGINAL_ALLOCATION_HOLD`. The diagnostic names a missing
`package-lock.json` inside the installed package. The node exits before it can
serve SQL, publish the component or receive an HTTP request. A successful
compile therefore reaches the end of the verified installed exercise.

A separate one-node run from the v0.4.2 **source checkout** reached
`"ready":true`. PostgreSQL wire initially refused connections. After the
operator configured the `sys-postgres-wire` listener, a client created
`account_activity` and inserted and read back four payments. The installed
CLI then ran `lagrange service publish` and the server rejected the lifecycle
query with SQLSTATE `08P01`. No publish receipt was issued. Deployment and
HTTP invocation require that receipt.

For a service evaluation, configure the server's
`PGWIRE_AUTH_DATABASE`, `PGWIRE_AUTH_USER` and `PGWIRE_AUTH_PASSWORD` for the
disposable fixture. A client in a second terminal needs matching
`PGDATABASE`, `PGUSER` and `PGPASSWORD`, plus `PGHOST` and `PGPORT` for the
actual listener. Review the [security boundaries](../security.md) before
running a node.

The lifecycle after successful publication takes
`.lagrange/publish-receipt.json` as a positional argument to
`lagrange service deploy`, with a distinct idempotency key for each revision.
Inspect service readiness before sending an authenticated request to
`POST /amounts/summary`. To verify the changed policy on a running service,
invoke the same URL with each account and check the returned total and review
flag. That part of the installed walkthrough still needs execution evidence.

This exercise created files under the evaluation directory and started no
persistent process. After leaving the directory, you can discard it, including
the generated component, installed dependencies and test data. For more about
what the application can express, see the [JavaScript service
reference](../reference/javascript-service-reference.md) and the [account
summary source example](../../examples/call-binding-account-summary/README.md).

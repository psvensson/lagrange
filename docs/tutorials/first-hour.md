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

If you plan to [invoke both revisions on the pinned source node](#invoke-both-revisions-on-a-source-node),
save the original build before editing:

```sh
mkdir ../amounts-original
cp -R .lagrange ../amounts-original/
```

## Change the review policy and rebuild

In `lagrange.service.js`, change `const VERSION = '0.1.0'` to
`const VERSION = '0.1.1'`. In the reducer, add the following property to the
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

The [deployment guide](../service-deployment-guide.md) explains the receipt
and SQL connection requirements. You can finish the installed exercise here
and discard its evaluation directory, or use the following source node to
invoke your two components.

## Invoke both revisions on a source node

This optional Linux walkthrough uses your installed 0.4.2 author tools with
a server built from [source commit 8b338ade8](https://github.com/psvensson/lagrange/commit/8b338ade822e70a399b4033fca680cbe289c3494).
This unmerged revision accepts the larger publish message. The observed setup
used Linux x86-64, Node 22.23.2, one node and one fixture partition.

Start inside the edited `amounts` project, with the original build saved as
above. You need Git, npm, Bash, curl, jq, the PostgreSQL clients
`psql` and `pg_isready`, GNU `timeout`, and Linux `unshare` and `ip`. The host must allow
unprivileged user and network namespaces. The build and dependency download
happen on the host. The server will run in a private loopback network with
fresh storage and disposable credentials. See [security](../security.md).

```sh
export amounts_dir="$PWD"
run_dir="$(mktemp -d "$amounts_dir/../source-eval.XXXXXX")"
export run_dir
printf 'Disposable checkout and logs in %s\n' "$run_dir"
revision=8b338ade822e70a399b4033fca680cbe289c3494
git init -q "$run_dir/server"
git -C "$run_dir/server" fetch --depth 1 https://github.com/psvensson/lagrange.git "$revision"
git -C "$run_dir/server" checkout --detach FETCH_HEAD
(cd "$run_dir/server" && npm ci)
```

Run the following block in the same shell. It creates the four payments, then
publishes, deploys and waits for each specific version before sending requests.
An install acknowledgement or a ready node alone cannot tell you when the
account endpoint is usable.

```bash
unshare --user --map-root-user --net bash <<'SH'
set -eu -o pipefail
ip link set lo up
cd "$run_dir"
cli="$amounts_dir/../node_modules/.bin/lagrange"
export NODE_HOST_ID=onboarding-host PARTITION_DEFAULT_REPLICA_COUNT=1
export REST_API_PORT=8080 ADMIN_WS_PORT=8081 TRANSPORT_WS_PORT=8082
export ADMIN_WS_HOST=127.0.0.1 TRANSPORT_WS_HOST=127.0.0.1
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=evaluator PGDATABASE=postgres
export PGPASSWORD="$(node --input-type=module -e 'console.log(crypto.randomUUID())')"
export PGWIRE_AUTH_USER="$PGUSER" PGWIRE_AUTH_DATABASE="$PGDATABASE"
export PGWIRE_AUTH_PASSWORD="$PGPASSWORD" PGCONNECT_TIMEOUT=3
node server/src/sea-entry.js --data-dir "$run_dir/node-data" > node.log 2>&1 &
node_pid=$!
trap 'kill -INT "$node_pid" 2>/dev/null || true; wait "$node_pid" || true' EXIT

wait_for() {
  local deadline=$((SECONDS + 90))
  until "$@"; do
    kill -0 "$node_pid" && (( SECONDS < deadline )) || return 1
    sleep 1
  done
}
wait_for curl -fsS --max-time 2 -o ready.json http://127.0.0.1:8080/readyz
scale='{"replicaCount":1,"runtimeConfig":{"host":"127.0.0.1","authMode":"password","tlsMode":"disable","portRangeStart":5432,"portRangeEnd":5432}}'
curl -fsS --max-time 10 -H 'content-type: application/json' -d "$scale" \
  http://127.0.0.1:8081/api/admin/services/sys-postgres-wire/scale
wait_for pg_isready -q -t 2
psql -X --no-password -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE account_activity (id INTEGER PRIMARY KEY, account_id INTEGER, amount_cents INTEGER);
INSERT INTO account_activity (id,account_id,amount_cents) VALUES
  (1,101,1500),(2,101,2500),(3,202,4200),(4,202,1800);
SQL

ready_version() {
  timeout 5 "$cli" service inspect amounts > inspect.json &&
    jq -e --arg v "$1" '.ready and .row.version == $v' inspect.json >/dev/null
}
deploy() {
  "$cli" service publish "$1"
  "$cli" service deploy "$1/.lagrange/publish-receipt.json" --idempotency-key "amounts-$2"
  wait_for ready_version "$2"
}
summary() {
  local status
  status=$(curl -sS --max-time 10 -u "$PGUSER:$PGPASSWORD" \
    -H 'content-type: application/json' -d "$1" -o response.json -w '%{http_code}' \
    http://127.0.0.1:8080/amounts/summary)
  cat response.json
  printf '\nHTTP %s\n' "$status"
  test "$status" = "$2"
}
deploy "$amounts_dir/../amounts-original" 0.1.0
summary '{"accountId":101}' 200
summary '{"accountId":202}' 200
deploy "$amounts_dir" 0.1.1
summary '{"accountId":202}' 200
summary '{}' 400
"$cli" service remove amounts --idempotency-key amounts-remove
SH
```

| Request at `POST /amounts/summary` | Expected observation |
| --- | --- |
| 0.1.0, account 101 | HTTP 200, two transactions, 4,000 cents |
| 0.1.0, account 202 | HTTP 200, two transactions, 6,000 cents |
| 0.1.1, same account 202 | HTTP 200, the same count and total plus `"needsReview":true` |
| 0.1.1, empty object | HTTP 400, `{"error":"invalid_account_id"}` |

The successful responses each have `"contributingShards":1`. This was a real
service update on one fixture partition. It does not measure network savings
or qualify the released server. Removal records the service removal intent.
Exiting the block sends SIGINT to the node and waits for it to stop. If a
readiness check expires, examine `inspect.json` and `node.log` in the printed
evaluation directory. After reviewing them you can discard that directory
and your disposable service projects.

See the [JavaScript service reference](../reference/javascript-service-reference.md)
for more about the application interface.

---
audience: developer
documentClass: current
---

# Build an account-summary service

Suppose an account has payments in two partitions. An application wants one
total, and a reviewer wants to know which accounts cross a threshold. Generate
a service, run its account policy against two input batches, then change the
policy and compile a new WASI component.

This tutorial follows current main. Use the same source checkout for the
authoring CLI, compiler and any server you start. Record the Git revision:
the package version alone cannot identify unpublished changes. The first
exercise runs locally without a server or credentials.

## Generate and test the service

Use Git, Node.js 22.12 or newer, npm and a POSIX shell on Linux. Start in an
empty evaluation directory. If you already ran the README commands and are
inside the generated `amounts` directory, continue at the next section.

```sh
git clone --branch main https://github.com/psvensson/lagrange.git lagrange
(cd lagrange && npm ci && git rev-parse HEAD)
node lagrange/src/sea-entry.js service init amounts --framework hono
cd amounts
npm install
npm test
```

Open `lagrange.service.js`. Its Hono route, `POST /amounts/summary`, reads the
account ID and calls `await c.env.lagrange.call(summarizeAmounts, {accountId})`.
The operation selects account activity, totals the cents in a local row batch
and emits a count and sum. Its reducer combines contributions for the account.
For a sum alone, a grouped SQL query is also a good fit.

The generated project's `./test/amounts.test.js` sends Fetch requests through the actual
route and supplies fixture rows to the real partition and reducer functions.
It checks three accounts and rejects invalid input before a host call. The
test is not a distributed invocation; it supplies the host-call collaborator
locally.

| Account | Transactions | Total (cents) | Contributing fixture batches |
| --- | ---: | ---: | ---: |
| 101 | 3 | 4,000 | 2 |
| 202 | 1 | 4,200 | 1 |
| 303 | 0 | 0 | 0 |

## Build the component

From inside `amounts`, use the CLI from the sibling checkout:

```sh
node ../lagrange/src/sea-entry.js service generate .
node ../lagrange/src/sea-entry.js service build .
```

Generation prints `"handlers":["fetch"]`, `"operations":["summarizeAmounts"]`
and two binding names, `amounts--request--fetch` and
`amounts--call--summarize-amounts`. These connect the HTTP entry and the
distributed operation to their deployment records. You edit
`lagrange.service.js` and its tests. The compiler writes
`generated-entry.js` and `runtime-types.d.ts` at the project root and
records under `.lagrange/deployment/`. Build writes the compiled service to
`.lagrange/component.wasm`. The printed `digest` and `sizeBytes` describe
the OCI manifest. To measure the component sent during publication, run
`wc -c < .lagrange/component.wasm`.

If you plan to [try the source node](#try-publication-and-invocation-on-main),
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
needsReview: totalCents > 4000,
```

In `./test/amounts.test.js`, change the assertion comparing the JSON response
with `summary` to:

```js
assert.deepEqual(await response.json(), {
  ...summary,
  needsReview: summary.totalCents > 4000,
});
```

Account 101 totals 4,000 cents, so it does not need review. Account 202 totals
4,200 cents and now does. Account 303 has no matching payments.

The generated service also accepts a missing or null account ID for an
all-account query. To make this an account-only endpoint, replace the block
from `const rawAccountId` up to the call to `c.env.lagrange.call` with:

```js
const accountId = body.accountId;
if (!Number.isSafeInteger(accountId) || accountId < 0) {
  return c.json({error: 'invalid_account_id'}, 400);
}
```

Add `['{}', 'invalid_account_id']` to the invalid input cases in the generated
test. Run the tests and rebuild from the edited source.

```sh
npm test
node ../lagrange/src/sea-entry.js service generate .
node ../lagrange/src/sea-entry.js service build .
```

The route and operation names stay the same. The expected responses now
include the new review flag. Keep the two build digests and their corresponding
component bytes for publication.

## Try publication and invocation on main

On [`cbbe002aa`](https://github.com/psvensson/lagrange/commit/cbbe002aa451408cf74dffacbc003c3b871dc515),
the source node started and returned the expected totals through SQL.
Publishing the first component then failed with SQLSTATE `08P01`. The CLI
sends the entire base64-encoded component in one PostgreSQL-wire message.
The [deployment guide](../service-deployment-guide.md#publish-and-deploy)
gives the measured size and the server limit. The commands below reproduce
the attempt. The deploy, HTTP and update steps depend on publication succeeding.

This optional diagnostic and conditional continuation uses the source node
from the same checkout as the authoring tools. It requires Git, npm, Bash,
curl, jq, the PostgreSQL clients `psql` and `pg_isready`, GNU `timeout`,
and Linux `unshare` and `ip`. The host must allow unprivileged user and
network namespaces. The server runs in a private loopback network with fresh
storage and disposable credentials. See [security](../security.md).

Start inside the edited `amounts` project, with the original build saved
as above. Use the same checkout, without changing its revision.

```sh
export amounts_dir="$PWD"
export lagrange_dir="$(cd ../lagrange && pwd -P)"
run_dir="$(mktemp -d "$amounts_dir/../source-eval.XXXXXX")"
export run_dir
git -C "$lagrange_dir" rev-parse HEAD
printf 'Disposable storage and logs in %s\n' "$run_dir"
```

The block creates the fixture through SQL, attempts publication, and
continues to deploy and invoke each version only if the previous step succeeds.
An install acknowledgement or a ready node alone cannot tell you when the
account endpoint is usable.

```bash
unshare --user --map-root-user --net bash <<'SH'
set -eu -o pipefail
ip link set lo up
cd "$run_dir"
cli="$lagrange_dir/src/sea-entry.js"
export NODE_HOST_ID=onboarding-host PARTITION_DEFAULT_REPLICA_COUNT=1
export REST_API_PORT=8080 ADMIN_WS_PORT=8081 TRANSPORT_WS_PORT=8082
export ADMIN_WS_HOST=127.0.0.1 TRANSPORT_WS_HOST=127.0.0.1
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=evaluator PGDATABASE=postgres
export PGPASSWORD="$(node --input-type=module -e 'console.log(crypto.randomUUID())')"
export PGWIRE_AUTH_USER="$PGUSER" PGWIRE_AUTH_DATABASE="$PGDATABASE"
export PGWIRE_AUTH_PASSWORD="$PGPASSWORD" PGCONNECT_TIMEOUT=3
(cd "$lagrange_dir" && exec node src/sea-entry.js --data-dir "$run_dir/node-data") > node.log 2>&1 &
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
  (1,101,1500),(2,202,4200),(3,101,2000),(4,101,500);
SELECT account_id, COUNT(*), SUM(amount_cents) FROM account_activity GROUP BY account_id ORDER BY account_id;
SQL

ready_version() {
  timeout 5 node "$cli" service inspect amounts > inspect.json &&
    jq -e --arg v "$1" '.ready and .row.version == $v' inspect.json >/dev/null
}
deploy() {
  node "$cli" service publish "$1"
  node "$cli" service deploy "$1/.lagrange/publish-receipt.json" --idempotency-key "amounts-$2"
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
jq -e '.accountId == 101 and .transactions == 3 and .totalCents == 4000' response.json >/dev/null
summary '{"accountId":202}' 200
jq -e '.accountId == 202 and .transactions == 1 and .totalCents == 4200' response.json >/dev/null
deploy "$amounts_dir" 0.1.1
summary '{"accountId":202}' 200
jq -e '.accountId == 202 and .transactions == 1 and .totalCents == 4200 and .needsReview == true' response.json >/dev/null
summary '{}' 400
jq -e '.error == "invalid_account_id"' response.json >/dev/null
node "$cli" service remove amounts --idempotency-key amounts-remove
SH
```

If publication fails with SQLSTATE `08P01`, stop at that failure. No successful
deployment has been demonstrated. A readiness failure or a missing receipt
also stops the exercise. Check the printed directory's `node.log` and, if
present, `inspect.json`. The block sends SIGINT to the node on exit. Remove
only your disposable evaluation directory when finished.

When the entire block succeeds, the expected observations are:

| Request at `POST /amounts/summary` | Expected observation |
| --- | --- |
| 0.1.0, account 101 | HTTP 200, three transactions, 4,000 cents |
| 0.1.0, account 202 | HTTP 200, one transaction, 4,200 cents |
| 0.1.1, same account 202 | HTTP 200, same count and total plus `"needsReview":true` |
| 0.1.1, empty object | HTTP 400, `{"error":"invalid_account_id"}` |

This local exercise uses one node and one fixture partition, not a physical
multi-host deployment. Removal records lifecycle intent.

## Evidence and released artifacts

On Linux with Node.js 22.23.2, a clean checkout of
[`cbbe002aa`](https://github.com/psvensson/lagrange/commit/cbbe002aa451408cf74dffacbc003c3b871dc515)
generated the service, passed its route tests before and after the edit, and
built two distinct components. Both passed `wasm-tools validate`. The
one-node exercise reached SQL fixture readback and stopped at the first
publish. No receipt was written. The HTTP responses above remain expectations
for this revision. [PR #252](https://github.com/psvensson/lagrange/pull/252)
records the separate packed-consumer authoring check.

The earlier [two-revision HTTP walkthrough](https://github.com/psvensson/lagrange/pull/250)
used 0.4.2 author tools with a different, unmerged server revision and a
different fixture. It establishes real invocation on that composition,
not successful publication or deployment on current main.

For an installed release, use the [release notes and tagged sources](https://github.com/psvensson/lagrange/releases).
The historical [0.4.2 evaluation](https://github.com/psvensson/lagrange/pull/247)
records two separate attempts. The installed 0.4.2 server stopped during
startup because its package lock was missing. With a server started from the
`v0.4.2` source tag, the installed CLI reached publication and received
SQLSTATE `08P01`.

See the [JavaScript service reference](../reference/javascript-service-reference.md)
for more about the application interface.

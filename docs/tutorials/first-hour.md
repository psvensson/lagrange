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

`service publish` uploads the built WebAssembly component in bounded 1 MiB
chunks through `PUBLISH SERVICE ARTIFACT $1` (`begin`, `chunk`, `seal`),
keeping every PostgreSQL-wire JSON payload under the 2 MiB lifecycle payload
cap and well below the 16 MiB wire-message limit, and writes
`.lagrange/publish-receipt.json` with the server-derived `tenantId` and
`packageId`. See the
[deployment guide](../service-deployment-guide.md#publish-and-deploy) for the
chunked publication and receipt-verification contract. The commands below start
a single-node source server, load the SQL fixture, publish and deploy `0.1.0`,
invoke the authenticated HTTP endpoint, publish and deploy the `0.1.1` update,
verify the changed response and `400` validation refusal, and record service
removal.

This local walkthrough uses the source node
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

The block creates the fixture through SQL, publishes and deploys `0.1.0` from
its publish receipt, invokes `POST /amounts/summary`, updates to `0.1.1`,
re-invokes the endpoint, and requests removal.
An install acknowledgement or a ready node alone cannot tell you when the
account endpoint is usable; the script waits for `service inspect amounts` to
report ready on the target version before sending HTTP traffic.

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

If any publication, readiness, or HTTP verification step fails, the block stops
immediately. Check the printed directory's `node.log` and, if
present, `inspect.json` and `response.json`. (Single-message PostgreSQL-wire
uploads exceeding 16 MiB still fail closed with SQLSTATE `08P01`; chunked
`PUBLISH SERVICE ARTIFACT $1` keeps each frame bounded beneath that limit.) The
block sends SIGINT to the node on exit. Remove only your disposable evaluation
directory when finished.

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

The full single-node source journey above is replayed automatically by
`test/integration/first-hour-hono-onboarding-replay.integration.test.js`
from an empty directory through the real CLI (`src/sea-entry.js`), real
ComponentizeJS builds, bounded 1 MiB chunked `PUBLISH SERVICE ARTIFACT $1`
over live authenticated PostgreSQL wire, receipt-only `service deploy` with
canonical server-derived tenant (`postgres`) and package identity, readiness
observation via `service inspect`, authenticated HTTP Basic invocation on
`0.1.0` and `0.1.1`, negative wire controls, and `service remove`. That proof
is scoped to one local source node and one fixture partition, not multi-host
placement, throughput, or fault tolerance.

Historical pre-`0.4.3` context: before chunked `PUBLISH SERVICE ARTIFACT $1`
landed (shipped in `0.4.3`), a clean checkout of
[`cbbe002aa`](https://github.com/psvensson/lagrange/commit/cbbe002aa451408cf74dffacbc003c3b871dc515)
reached SQL fixture readback and stopped at the first single-message publish
with SQLSTATE `08P01` ([PR #252](https://github.com/psvensson/lagrange/pull/252)
records the separate packed-consumer authoring check, and the earlier
[two-revision HTTP walkthrough](https://github.com/psvensson/lagrange/pull/250)
exercised `0.4.2` authoring tools against an unmerged server revision).

For an installed release, use the [release notes and tagged sources](https://github.com/psvensson/lagrange/releases).
The historical [0.4.2 evaluation](https://github.com/psvensson/lagrange/pull/247)
records two separate `0.4.2` attempts before chunked publication and the
packaging repair shipped: the installed `0.4.2` server stopped during startup
because its package lock was missing, and against a `v0.4.2` source server the
installed CLI reached single-message publication and received SQLSTATE `08P01`.

See the [JavaScript service reference](../reference/javascript-service-reference.md)
for more about the application interface.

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

Use Git, Node.js 22 LTS (`>=22.20.0 <23.0.0`), npm and a POSIX shell on Linux.
Lagrange requires Node.js 22.20.0 or a newer 22.x LTS release because the
worker CPU enforcement APIs (`process.threadCpuUsage` and
`Worker.prototype.cpuUsage`) arrived in Node 22.19.0, `@napi-rs/lzma` requires
`^22.20`, and `better-sqlite3@11` targets Node 22 LTS. Start in an empty
evaluation directory. If you already ran the README commands and are inside the
generated `amounts` directory, continue at the next section.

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

On current `main` (verified end-to-end on pinned `origin/main` `897224897`),
the source node starts, serves the SQL baseline, publishes the ~13.3 MB Hono
WASI component over PostgreSQL-wire in 1 MiB chunks (`begin`, 13 `chunk`
uploads, and `seal`), deploys v0.1.0, serves authenticated HTTP Basic
`POST /amounts/summary`, upgrades to v0.1.1 at the same endpoint (adding
`"needsReview": true` and rejecting `{}` with HTTP 400 `invalid_account_id`),
and removes the service cleanly. See the
[deployment guide](../service-deployment-guide.md#publish-and-deploy) for
chunked publication and canonical server-derived tenant/package receipt
details.

This end-to-end local exercise uses the source node from the same checkout as
the authoring tools. It requires Git, npm, Bash, curl, jq, the PostgreSQL
clients `psql` and `pg_isready`, GNU `timeout`, and Linux `unshare` and `ip`.
The host must allow unprivileged user and network namespaces. The server runs
in a private loopback network with fresh storage and disposable credentials.
See [security](../security.md).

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

The block creates the fixture through SQL, publishes v0.1.0 in 1 MiB chunks,
deploys and waits for `service inspect amounts` to report `ready: true`, calls
`POST /amounts/summary` with HTTP Basic auth, repeats the lifecycle for v0.1.1
to verify the updated response and HTTP 400 validation, and removes the
service. An install acknowledgement or a ready node alone cannot tell you when
the account endpoint is usable; wait for `service inspect` readiness and verify
the live HTTP response.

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

If any step fails (readiness timeout, publication refusal, or missing receipt),
stop and inspect the printed directory's `node.log` and, if present,
`inspect.json`. Expect `pg_isready` to settle a few seconds after scaling
`sys-postgres-wire` (~6 s observed) and `service inspect` to converge after
each deploy (~12-14 s observed). The block sends `SIGINT` to the node on exit.
Remove only your disposable evaluation directory when finished.

Observed end-to-end results on pinned `origin/main` `897224897`:

| Request at `POST /amounts/summary` | Verified observation |
| --- | --- |
| 0.1.0, account 101 | HTTP 200, three transactions, 4,000 cents |
| 0.1.0, account 202 | HTTP 200, one transaction, 4,200 cents |
| 0.1.1, same account 202 | HTTP 200, same count and total plus `"needsReview":true` |
| 0.1.1, empty object | HTTP 400, `{"error":"invalid_account_id"}` |

This local exercise uses one node and one fixture partition, not a physical
multi-host deployment. Removal records lifecycle intent (`desired_state: "removed"`).

## Evidence and released artifacts

Keep source-checkout evidence, locally packed consumer tarball evidence, and
previously published npm registry releases strictly separate:

- **Current-main source checkout (`897224897`, Linux, Node.js 22.23.2):**
  a clean non-git `git archive` export passed the full tutorial end-to-end:
  `npm ci`, `service init amounts --framework hono`, `npm test`, `service generate .`,
  and `service build .` produced two distinct ~13.3 MB WASI components (both
  passing `wasm-tools validate`); the `unshare` single-node run reached
  `TRAFFIC_READY`, served the `psql` baseline, published both v0.1.0 and v0.1.1
  in 13 chunks (`chunkCount: 13`, `tenantId: "postgres"`), converged through
  `service deploy` and `service inspect`, served the verified v0.1.0 and v0.1.1
  authenticated HTTP responses (`needsReview: true` and HTTP 400
  `invalid_account_id`), and completed `service remove amounts` cleanly.
- **Locally packed npm tarball consumer (`lagrange-server-0.4.5.tgz` packed from `897224897`, separate from registry `0.4.5`):**
  a tarball built locally with `npm pack` from `897224897` (not the earlier npm
  registry `0.4.5` artifact published from `9e176795`) was installed into a
  clean consumer directory (`npm install ../lagrange-server-0.4.5.tgz`) and
  passed the identical end-to-end lifecycle (`lagrange service init pkg-amounts --framework hono`,
  `generate`, `build`, 13-chunk `publish`, `deploy`, `inspect`, v0.1.0 and
  v0.1.1 HTTP verification, and `remove`). A supplemental startup probe from an
  empty working directory with no `package-lock.json` present also reached
  `TRAFFIC_READY`, confirming the historical 0.4.2 missing-lockfile startup
  failure is resolved on current `main`.

**Historical baseline and released artifacts:**
On Linux with Node.js 22.23.2, an earlier clean checkout of
[`cbbe002aa`](https://github.com/psvensson/lagrange/commit/cbbe002aa451408cf74dffacbc003c3b871dc515)
generated the service, passed its route tests before and after the edit, and
built two distinct `wasm-tools validate`-verified components, then stopped at
the first publish with SQLSTATE `08P01` because single-message base64 upload
exceeded the 16 MiB PostgreSQL-wire limit prior to chunked publication.
[PR #252](https://github.com/psvensson/lagrange/pull/252) records that earlier
packed-consumer authoring check.

The earlier [two-revision HTTP walkthrough](https://github.com/psvensson/lagrange/pull/250)
used 0.4.2 author tools with a different, unmerged server revision and a
different fixture.

For an installed release, use the [release notes and tagged sources](https://github.com/psvensson/lagrange/releases).
The historical [0.4.2 evaluation](https://github.com/psvensson/lagrange/pull/247)
records two separate attempts: the installed 0.4.2 server stopped during
startup because its package lock was missing, and with a server started from
the `v0.4.2` source tag the installed CLI reached publication and received
SQLSTATE `08P01`.

See the [JavaScript service reference](../reference/javascript-service-reference.md)
for more about the application interface.

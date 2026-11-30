---
audience: developer
documentClass: current
---

# First Hour With Lagrange

This walkthrough uses the current source checkout, an explicitly enabled
PostgreSQL-wire listener, and the Fetch/Hono scaffold. It separates successful
construction from a successful live invocation. Lagrange remains experimental.

The source audit on 2026-11-30 generated and compiled the Hono scaffold, but the
full node could not start in the restricted audit environment: Fastify's
`os.networkInterfaces()` call failed with `ERR_SYSTEM_ERROR` /
`uv_interface_addresses`. The live steps below therefore still need execution
on a normal host at the same source revision. A failed startup is not readiness,
and a passing scaffold unit test is not end-to-end proof.

## Prerequisites

Use Node.js 22.12.0 or newer, npm, Git, and curl. The commands below run from a
source checkout so an unrelated published npm version cannot silently substitute
for the source being evaluated.

```bash
git clone https://github.com/psvensson/lagrange
cd lagrange
npm ci
export LAGRANGE_SOURCE="$PWD"
git rev-parse HEAD
```

The source CLI is `node "$LAGRANGE_SOURCE/src/sea-entry.js"`. A normally installed
package also exposes `lagrange`, but the generated project's npm build script
requires that binary on its PATH. This walkthrough calls the source CLI explicitly.

## 1. Start one disposable node

In terminal A, configure the server credentials and request one replica for newly
created user-table partitions. This single-node example has no redundant copy.

```bash
export PGWIRE_AUTH_USER=postgres
export PGWIRE_AUTH_PASSWORD=lagrange-dev-password
export PGWIRE_AUTH_DATABASE=postgres
export PARTITION_DEFAULT_REPLICA_COUNT=1
export NODE_HOST_ID="$(hostname)"
export REST_API_PORT=8080
export ADMIN_WS_PORT=8081
export TRANSPORT_WS_PORT=8082
export LAGRANGE_DATA_DIR="$(mktemp -d /tmp/lagrange-first-hour.XXXXXX)"
node "$LAGRANGE_SOURCE/src/sea-entry.js" --data-dir "$LAGRANGE_DATA_DIR"
```

Keep the process in the foreground. The REST, admin, and transport listeners are
separate. PostgreSQL wire is a placed service and is not automatically started by
setting `PGPORT`.

In terminal B, change to the same source checkout and define client settings:

```bash
export LAGRANGE_SOURCE="$PWD"
export PGHOST=127.0.0.1
export PGPORT=5432
export PGUSER=postgres
export PGPASSWORD=lagrange-dev-password
export PGDATABASE=postgres
```

The `PG*` variables configure clients. The server uses the `PGWIRE_AUTH_*` tuple
set before startup. For this local loopback exercise TLS is disabled explicitly;
use verified TLS for deployments beyond that boundary.

Check probes:

```bash
curl -fsS http://127.0.0.1:8080/livez
curl -fsS http://127.0.0.1:8080/startupz
curl -fsS http://127.0.0.1:8080/readyz
```

Wait for HTTP 200 and `"ready":true` from `/readyz`. A 503 is not a successful
sample; inspect its reasons and startup logs. Readiness does not prove that a
PostgreSQL listener exists or every partition has reached its desired replica count.

## 2. Enable PostgreSQL wire

After traffic readiness, submit the built-in service's desired configuration on
the loopback admin port:

```bash
curl -fsS -X POST \
  -H 'content-type: application/json' \
  -d '{"replicaCount":1,"runtimeConfig":{"host":"127.0.0.1","port":5432,"authMode":"password","tlsMode":"disable"}}' \
  http://127.0.0.1:8081/api/admin/services/sys-postgres-wire/scale
```

A successful response reports `scaleState: "desired_state_persisted"`. It does
not mean placement and listener startup have finished. Verify an actual SQL
connection before proceeding. Configuration applies when a replica starts;
changing this record does not restart an already running listener.

```bash
node --input-type=module <<'JS'
import pg from 'pg';
const client = new pg.Client({connectionTimeoutMillis: 5000});
try {
  await client.connect();
  console.log((await client.query('SELECT 1 AS ready')).rows);
} finally {
  await client.end();
}
JS
```

The expected result contains `{ ready: 1 }`. If the connection is refused,
inspect service placement and retry the read-only connection check after the
reported wait; do not treat a persisted scale request as a running listener.

## 3. Create and seed the fixture

Execute one statement per query. A query string containing both CREATE and INSERT
is rejected whole by the current SQL boundary.

```bash
node --input-type=module <<'JS'
import pg from 'pg';
const client = new pg.Client({connectionTimeoutMillis: 5000});
try {
  await client.connect();
  await client.query(`CREATE TABLE account_activity (
    id INTEGER PRIMARY KEY,
    account_id INTEGER,
    amount_cents INTEGER
  )`);
  await client.query(`INSERT INTO account_activity
    (id, account_id, amount_cents) VALUES
    (1, 101, 1500), (2, 101, 2500),
    (3, 202, 4200), (4, 202, 1800)`);
  console.log((await client.query(
    'SELECT id, account_id, amount_cents FROM account_activity ORDER BY id'
  )).rows);
} finally {
  await client.end();
}
JS
```

This creates four rows. Run it once against the disposable directory; rerunning
CREATE or INSERT is not an idempotent reset procedure.

## 4. Scaffold the Fetch application

```bash
node "$LAGRANGE_SOURCE/src/sea-entry.js" service init my-service --framework hono
cd my-service
npm install
```

The application's routes and `summarizeAmounts` operation are in
`lagrange.service.js`. It exposes `GET /health` and `POST /amounts/summary`, uses a
typed nullable account parameter, emits structured count/amount partials, and
awaits `c.env.lagrange.call`.

Without `--framework hono`, the current default scaffold generates the older
handler-descriptor API, which production still accepts. Do not mix that
normalized request/body and synchronous helper contract with the Fetch API.

The Hono scaffold currently also generates an unused `my-service/src/handler.js` and a test
for that older handler. `npm test` runs that test; it does not prove the Fetch
application. A host-side Fetch check can exercise the actual declared routes:

```bash
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import service from './lagrange.service.js';
const calls = [];
const environment = {lagrange: {async call(operation, args) {
  calls.push(args);
  assert.equal(operation, service.operations.summarizeAmounts);
  return {accountId: args.accountId, transactions: 2, totalCents: 4000};
}}};
const response = await service.fetch(new Request(
  'http://localhost/amounts/summary', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({accountId: 101}),
  }), environment);
assert.equal(response.status, 200);
assert.equal((await response.json()).totalCents, 4000);
assert.deepEqual(calls, [{accountId: 101}]);
console.log('Fetch route and operation wiring passed');
JS
```

That check deliberately substitutes the call client. The deployed test below must
exercise real storage, authorization, dispatch, and reduction.

## 5. Generate, build, publish, and deploy

```bash
node "$LAGRANGE_SOURCE/src/sea-entry.js" service generate .
node "$LAGRANGE_SOURCE/src/sea-entry.js" service build "$PWD"
node "$LAGRANGE_SOURCE/src/sea-entry.js" service publish .
node "$LAGRANGE_SOURCE/src/sea-entry.js" service deploy \
  .lagrange/publish-receipt.json --idempotency-key my-service-deploy-v1
node "$LAGRANGE_SOURCE/src/sea-entry.js" service inspect my-service
```

The absolute `"$PWD"` build argument is required by the current implementation.
`service build .` reaches esbuild with a relative working directory and fails;
the generated npm build script has the same relative-path issue.

Generation writes `generated-entry.js` and `runtime-types.d.ts` at the project
root, and records under `.lagrange/deployment/`. Build writes
`.lagrange/component.wasm` and `dist/component.wasm`.

Publication prints JSON with the service, package identity, digests, and receipt
path. The receipt contains the installation records; copy it to another client
if needed. The CLI accepts a project directory or receipt file for deployment,
not `--package-id`. The component bytes are supplied by the cluster artifact store.

Wait until inspection reports `ready: true`. Installation intent and achieved
readiness are separate. A failed or unready inspection must not be reported as a
successful service deployment.

## 6. Invoke the real endpoint

```bash
curl -fsS -u "$PGUSER:$PGPASSWORD" \
  -H 'content-type: application/json' \
  -d '{"accountId":101}' \
  http://127.0.0.1:8080/amounts/summary

curl -fsS -u "$PGUSER:$PGPASSWORD" \
  -H 'content-type: application/json' \
  -d '{"accountId":202}' \
  http://127.0.0.1:8080/amounts/summary
```

Account 101 should return two transactions totaling 4,000 cents; account 202 should
return two totaling 6,000 cents. `contributingShards` counts actual contributions
and depends on the table's partition layout. Check both accounts rather than
accepting any HTTP 200 as proof of correct filtering.

Also check denial with an incorrect password and validation with an invalid
account ID. A health-only response does not prove a successful distributed call.

## 7. Change a revision and clean up

For a Fetch service, edit the route in `lagrange.service.js`, not the unused legacy
handler file. Rebuild, publish, and deploy with a new idempotency key. Inspect the
new state and invoke the endpoint again. An unchanged URL does not itself
establish zero downtime or completion of in-flight requests during replacement.

Stop the foreground node with Ctrl-C and wait for its exit. In terminal A, the
exact disposable directory is printed by:

```bash
printf '%s\n' "$LAGRANGE_DATA_DIR"
```

Only after confirming the node has stopped and the directory is the disposable
one created above, remove it if desired. Restarting with the same directory
preserves state; a new directory starts a fresh node.

Continue with [JavaScript reference](../reference/javascript-service-reference.md),
[deployment details](../service-deployment-guide.md), and
[execution semantics](../execution-semantics.md).

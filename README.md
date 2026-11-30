# Lagrange

**Run the data-heavy parts of a service where its data already lives.**

Lagrange combines a distributed SQL database and a WebAssembly (WASI) service
runtime. Every Lagrange node can hold database partitions **and** run service
code near data.

```text
                 Lagrange cluster

        node A          node B          node C
      +--------+      +--------+      +--------+
      | data   |      | data   |      | data   |
      | P1*    |      | P1     |      | P1     |
      | P2     |      | P2*    |      | P2     |  <- replicas
      | P3     |      | P3     |      | P3*    |
      |        |      |        |      |        |
      | WASM   |      | WASM   |      | WASM   |
      +--------+      +--------+      +--------+

        * = that partition's leader replica
```

Instead of pulling large volumes of database rows across the network into
application servers, Lagrange runs partition-local functions (`run()`) on the
nodes holding the data, emits bounded numeric or structured intermediate partials, and combines
them in a global reducer (`reduce()`).

---

## Audience and Workload Fit

Lagrange is designed for **backend engineers, distributed systems teams, and data platform architects** building services where network transfer between database and application tiers is the primary bottleneck.

### Workload Fit

Lagrange is a strong fit when an application:
- Reads large volumes of data to return a compact result (`data examined >> result returned`).
- Applies scoring, Bayesian ranking, feature extraction, filtering, or validation across partitions.
- Manually shards database queries in application code and manages fan-out and merging.
- Needs to deploy and test business logic in versioned application code (with `npm test` and CI/CD) without installing database extensions or stored procedures.

### Non-Fit and When Plain SQL Is Better

Lagrange is **not** a good fit for:
- Pure API orchestration with negligible database queries.
- **Queries where standard SQL is already optimal:** When a query can be cleanly expressed as an indexed SQL query or a standard `SELECT ... GROUP BY ... ORDER BY ... LIMIT K`, the database engine already computes the result and top-N heap locally and returns only the final rows. Moving such queries into WASM functions adds complexity without benefit. Measure against plain SQL first.
- Complex multi-table transactions requiring distributed cross-partition locking snapshots.

---

## Bounded Evaluation Commitment and Version Truth

Lagrange is experimental alpha software under active development:

- Run `npm view lagrange-server version` to see the published npm version. Release notes and tagged sources are available on the [GitHub releases page](https://github.com/psvensson/lagrange/releases).
- **Comparison Integrity:** No comparative performance result is currently published. Every comparative result published before 2026-11-01 was withdrawn after an evidence audit (timeouts counted as successes, non-canonical workloads, constant phase/byte values, synthesised quantiles); the records are retained as forensic evidence behind an append-only invalidation ledger. The [comparative benchmark overview](docs/benchmarks/README.md) shows the admission status of every advertised claim.
- **Integrated Storage:** Lagrange provides its own partitioned SQLite and Raft consensus storage layer; it is not a compute proxy installed on top of existing external databases.

---

## Immediate Capabilities and Limits

The current public interface is intentionally focused and fails closed:

- **Supported Language:** JavaScript is the supported code-first language today (compiled to WASI via ComponentizeJS). Future execution provider policies (including OCI containers) are detailed in [Minimal Deployment Surface](architecture/minimal-deployment-surface.md).
- **SQL Selectors:** Distributed operations require a literal single-table `SELECT` statement fixed at deployment. No dynamic string interpolation is permitted.
- **Shard Input Bounds:** A local batch has a default limit of 4,096 rows. Larger scans require an explicit bounded paged accumulator; ordinary `run()` does not automatically stream every page.
- **Partials:** Values use bounded canonical finite JSON under the declared schema. Defaults are 64 emits per shard invocation and 1,024 coordinated partial entries. Repeated semantic group keys are preserved with distinct delivery identities.
- **PostgreSQL Compatibility:** Lagrange speaks a subset of the PostgreSQL wire protocol for client connectivity, not drop-in PostgreSQL. Partition-local SQLite B-tree secondary indexes are supported; global secondary indexes and multi-statement query strings are not. Admin WebSocket live queries are separate from a general external CDC connector.
- **Network and Resilience:** Inter-node transport assumes a trusted private network. Supported rolling upgrades and automated backup/PITR are not yet supported product contracts.

See [Current Capabilities and Limitations](docs/current-capabilities-and-limitations.md) for full details.

---

## Try it

### Install from npm

With Node.js 22.12 or newer, run these commands in an empty directory to install the published package and check the node configuration.

```bash
npm init -y
npm install lagrange-server
npx lagrange --version
NODE_HOST_ID=demo-host npx lagrange --dry-run --data-dir ./lagrange-data
```

The dry run prints `Dry run completed`. The installed package supplies both the `lagrange` and `lagrange-admin` commands.

To start one node in the foreground, use a fresh data directory and leave ports 8080 (REST), 8081 (admin WebSocket), and 8082 (transport WebSocket) available. For this single-node evaluation, explicitly request one replica for newly created table partitions. The default is three replicas. A table with one replica has no redundant copy. Run the installed binary from the same directory:

```bash
PARTITION_DEFAULT_REPLICA_COUNT=1 NODE_HOST_ID=demo-host ./node_modules/.bin/lagrange --data-dir ./single-node-data
```

In a second terminal, check readiness:

```bash
curl -fsS http://127.0.0.1:8080/readyz
```

After HTTP 200 with `"ready":true`, open a Node.js 22 REPL in the second terminal with `node`. Connect to the admin SQL stream and wait for the initial `cache_dump` before submitting statements:

```js
const socket = (() => {
  const ws = new WebSocket('ws://127.0.0.1:8081/api/admin/stream');
  ws.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.type === 'cache_dump') console.log('Connected to', message.nodeId);
    if (['query_result', 'error'].includes(message.type)) console.log(message);
  };
  return ws;
})();
const query = sql => socket.send(JSON.stringify({type: 'query', queryId: crypto.randomUUID(), sql}));
```

Run each line after the previous query succeeds:

```js
query('CREATE TABLE npm_smoke (id INTEGER PRIMARY KEY, value TEXT)');
query("INSERT INTO npm_smoke (id, value) VALUES (1, 'hello')");
query('SELECT id, value FROM npm_smoke WHERE id = 1');
```

The SELECT should return one row with `id: 1` and `value: 'hello'`. Close the client with `socket.close()`. The [admin API reference](docs/admin-api-reference.md#admin-websocket-message-contract) describes the request and result envelopes.

To shut down cleanly, press Ctrl-C once (SIGINT) in the foreground terminal and wait for the command to exit. The node keeps its data in `./single-node-data`.

### Check the account-summary demonstration from source

In a separate directory, clone the repository and run the demonstration.

```bash
git clone https://github.com/psvensson/lagrange
cd lagrange
npm install
npm run demo:account-summary
```

The checked-in demo uses the older handler-descriptor artifact path, which production still accepts. Its journey is:

1. Compiles [`examples/call-binding-account-summary/lagrange.service.js`](examples/call-binding-account-summary/lagrange.service.js) into a genuine WASI component;
2. Starts an ephemeral node, creates a table, and splits it into two partitions;
3. Deploys the service over PostgreSQL-wire lifecycle SQL;
4. Invokes the HTTP endpoint `POST /accounts/summary`;
5. Executes `run()` locally across partition leaders (emitting 8 numeric partials with 0 raw rows transferred across the network); and
6. Reduces the partials into a single JSON summary report.

### Scaffold Your Own Service

From the cloned source checkout, create a new service project using its CLI:

```bash
export LAGRANGE_SOURCE="$PWD"
node "$LAGRANGE_SOURCE/src/sea-entry.js" service init my-service --framework hono
cd my-service
npm install
npm test
node "$LAGRANGE_SOURCE/src/sea-entry.js" service generate .
node "$LAGRANGE_SOURCE/src/sea-entry.js" service build "$PWD"
```

Use `--framework hono` explicitly for the Fetch API: the default scaffold emits the older handler-descriptor contract. The Hono scaffold's generated host test exercises an unused handler; exercise the Fetch application and deployed endpoint separately.

Use an absolute project path for `service build`: the current relative-path
command in the generated npm build script fails the bundler working-directory
check. The commands above compile your source into `.lagrange/component.wasm` and generates deterministic deployment records under `.lagrange/deployment/`.

To deploy to a running cluster:

```bash
# 1. Publish into the replicated ArtifactPayloadStore (prints JSON and saves a receipt)
node "$LAGRANGE_SOURCE/src/sea-entry.js" service publish .

# 2. Deploy the registration receipt; component bytes are already stored in the cluster
node "$LAGRANGE_SOURCE/src/sea-entry.js" service deploy .lagrange/publish-receipt.json --idempotency-key deploy-key-v1
```

See [First Hour With Lagrange](docs/tutorials/first-hour.md) for the complete walkthrough.

### Deploy on Kubernetes and Run Cloud Benchmarks

If you have an existing Kubernetes cluster or cloud VMs:
- **Kubernetes (Helm)**: Deploy via `helm install lagrange charts/lagrange-node --set image.tag=<verified-image-tag> --set joiners.replicas=2` and deploy WASI services over SQL without pod volume mounts.
- **Cloud Benchmarks**: `npm run distributed:gcp` and `--gcp-template` select the canonical distributed correctness/baseline matrix. Scenario A/B/C comparative campaigns and MovieLens have separate owners and evidence requirements; the matrix does not run them all.

See [Kubernetes Deployment and Cloud Benchmarks](docs/kubernetes-and-cloud-benchmarks.md).

---

## Troubleshooting and Diagnostics

Lagrange exposes health probes and diagnostic streams on dedicated ports:

- **HTTP REST / Ingress (`REST_API_PORT=8080`):**
  - `curl -fsS http://127.0.0.1:8080/livez` - Node process liveness.
  - `curl -fsS http://127.0.0.1:8080/startupz` - Core service startup and schema initialization.
  - `curl -fsS http://127.0.0.1:8080/readyz` - Cluster quorum readiness and request acceptance.
- **Admin WebSocket (`ADMIN_WS_PORT=8081`):**
  - Diagnostic stream at `ws://127.0.0.1:8081/api/admin/stream` for real-time events, cluster status, and CDC logs.
- **Transport WebSocket (`TRANSPORT_WS_PORT=8082`):**
  - Inter-node Raft consensus and replica synchronization.
- **PostgreSQL Wire Protocol (explicitly activated listener):**
  - `PGPORT` configures clients; it does not start a server listener. Configure server credentials with `PGWIRE_AUTH_USER`, `PGWIRE_AUTH_PASSWORD`, and `PGWIRE_AUTH_DATABASE`, then activate `sys-postgres-wire` through the admin scale operation. See the [first-hour tutorial](docs/tutorials/first-hour.md).

For detailed authoring rules, see [JavaScript Service Reference](docs/reference/javascript-service-reference.md).

---

## Read Next

- [First Hour With Lagrange](docs/tutorials/first-hour.md) - Complete step-by-step developer walkthrough
- [Kubernetes and Cloud Benchmarks](docs/kubernetes-and-cloud-benchmarks.md) - Helm chart guide, credential config, and cloud benchmark matrix
- [JavaScript Service Reference](docs/reference/javascript-service-reference.md) - Authoring API, typings, and limits
- [Comparative benchmark overview](docs/benchmarks/README.md) - admission status of every advertised comparative claim; earlier results are withdrawn and kept as forensic history
- [Rewrite A Hot Path For Lagrange](docs/tutorials/rewrite-a-hot-path.md) - MovieLens top-N three-baseline tutorial
- [The Lagrange Native Programming Model](docs/native-programming-model.md) - Handlers, `run()`, and `reduce()`
- [Execution Semantics](docs/execution-semantics.md) - Placement, retries, and visibility guarantees
- [Evaluating Lagrange](docs/evaluate.md) - Workload evaluation checklist
- [Migration and Adoption](docs/migration.md) - Introducing Lagrange into an architecture
- [Security](docs/security.md) - Trust model and capability boundaries
- [Architecture Index](architecture/INDEX.md) - Cluster internals and system model

---

## Repository Layout

- [`examples/call-binding-account-summary/`](examples/call-binding-account-summary/README.md) - Flagship code-first service and demonstration
- [`examples/service-data-affinity/`](examples/service-data-affinity/README.md) - MovieLens affinity harness and its current validation limits
- [`docs/`](docs/README.md) - Tutorials, guides, and reference manuals
- `src/authoring/` and `src/service/` - Guest-safe authoring API and WASI compiler
- `src/runtime/`, `src/query/`, and `src/raft/` - Storage engine, distributed query planner, and consensus
- [`architecture/`](architecture/INDEX.md) - System model, contract definitions, and invariants

---

## License and Contributions

Lagrange is licensed under AGPL-3.0-only. See [LICENSE](LICENSE).

The repository source is public; external pull requests are currently closed. Bug reports and feedback are welcome at [CONTRIBUTING.md](CONTRIBUTING.md). Agents working on the repository begin at [AGENTS.md](AGENTS.md).

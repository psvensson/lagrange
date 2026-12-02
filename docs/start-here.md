# Start Here

Lagrange combines SQL data and application execution. A service can execute
the selected parts of an operation beside the data and combine their results
into one response. Start with a small local evaluation, not a migration or a
production deployment.

## Learn what is different

Read the [account-summary source](../examples/call-binding-account-summary/lagrange.service.js):
the partition function processes local rows, the reducer combines the partial
results, and an endpoint returns the answer. Sums and counts are not evidence
of a speedup over SQL; the example illustrates execution placement.

The example and older first-hour instructions are being reconciled with the
successor Fetch/Hono authoring interface. They are references, not currently
qualified clean-install walkthroughs for that interface. Check
[Current capabilities and limitations](current-capabilities-and-limitations.md)
for the declared implementation, and [releases](https://github.com/psvensson/lagrange/releases)
for the actual version you install.

## Check installation and run a disposable SQL exercise

Use Node.js 22.12 or newer, npm and curl on a supported platform. These are the existing package-smoke instructions; the exact published artifact must still be checked in a clean consumer environment. Run the commands in an empty evaluation directory and note the reported version.

```bash
npm init -y
npm install lagrange-server
npx lagrange --version
NODE_HOST_ID=demo-host npx lagrange --dry-run --data-dir ./lagrange-data
```

The dry run prints `Dry run completed`. The installed package supplies both the `lagrange` and `lagrange-admin` commands.

Keep this evaluation on your own machine and use disposable data. The admin WebSocket is unauthenticated; do not expose it or the node transport to an untrusted network. See [Security](security.md). To start one node in the foreground, use a fresh data directory and leave ports 8080 (REST), 8081 (admin WebSocket), and 8082 (transport WebSocket) available. For this single-node evaluation, explicitly request one replica for newly created table partitions. The default is three replicas. A table with one replica has no redundant copy. Run the installed binary from the same directory:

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

The SELECT should return one row with `id: 1` and `value: 'hello'`. Close the client with `socket.close()`. The [admin API reference](admin-api-reference.md#admin-websocket-message-contract) describes the request and result envelopes.

To shut down cleanly, press Ctrl-C once (SIGINT) in the foreground terminal and wait for the command to exit. The node keeps its data in `./single-node-data`.

## Continue your evaluation

- [Evaluating Lagrange](evaluate.md) explains suitable workloads and the
  trade-offs of moving one operation into Lagrange.
- [Migration and adoption](migration.md) covers the integrated storage boundary
  and reversible adoption.
- [Operations readiness](operations-readiness.md) identifies deployment and
  recovery limits.
- [Documentation](README.md) is the task-based navigation map.
- [Architecture](../architecture/INDEX.md) explains how the system distributes
  work and data.

Lagrange is experimental alpha software. A working SQL exercise does not
establish service deployment, distributed performance or production support.

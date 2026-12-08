# Lagrange

**Build one service. Run it across the data.**

Lagrange is an open-source distributed runtime for data-intensive services.
It combines SQL storage with application execution. Write an HTTP endpoint,
local partition functions and a reducer as one service. Lagrange finds the
partitions and runs the work on their leaders, so you can focus on application
policy instead of implementing distributed query orchestration yourself.

Consider an endpoint that scores a customer's activity across several partitions.
A SQL query can often compute the whole answer. When the rule belongs in
application code, a conventional service can query the database, apply the rule
and coordinate the results. Lagrange gives that rule a place to run beside the
data. Its bounded partial results travel to the reducer.

```mermaid
flowchart LR
  subgraph ordinary["Separate application and database"]
    A["Application policy"] <-->|"SQL and results"| D["Database"]
  end
  subgraph lagrange["One Lagrange service"]
    E["Endpoint"] --> P["Function on partition A"]
    E --> Q["Function on partition B"]
    P -->|Partial result| R["Reducer"]
    Q -->|Partial result| R
  end
```

**Experimental alpha.** The relevant rows must live in Lagrange's own storage.
Use disposable data on a trusted network. Its PostgreSQL-wire interface supports
a subset of SQL, and its service toolchain compiles JavaScript to WebAssembly.
Each partition reads independently. A failed shard fails the operation.
[Capabilities and limits](docs/current-capabilities-and-limitations.md) ·
[Security](docs/security.md)

## Try an account-summary service

This guide follows the current `main` branch, not the last published npm
package. With Git, Node.js 22.12 or newer and npm on Linux, start in an empty
directory. Use the CLI from your checkout to generate a Hono service and run
its application tests:

```sh
git clone --branch main https://github.com/psvensson/lagrange.git lagrange
(cd lagrange && npm ci && git rev-parse HEAD)
node lagrange/src/sea-entry.js service init amounts --framework hono
cd amounts
npm install
npm test
```

Open `lagrange.service.js` and follow `POST /amounts/summary` to the partition
operation. The generated tests send Fetch requests to the actual route and
supply small payment batches at the host-call boundary. Account 101 should
return 4,000 cents across three transactions; account 202 should return
4,200 cents across one transaction. Invalid input must be refused.
This exercises the application code without a cluster.

Build the WebAssembly component using the same checkout:

```sh
node ../lagrange/src/sea-entry.js service generate .
node ../lagrange/src/sea-entry.js service build .
```

[Continue the account-summary tutorial](docs/tutorials/first-hour.md) to
change the policy, rebuild, and walk through starting a local single-node
source server, loading payments through SQL, publishing the component in
bounded chunks (`PUBLISH SERVICE ARTIFACT $1`), deploying from the publish
receipt, invoking the authenticated HTTP endpoint across a live `0.1.0` to
`0.1.1` update, and removing the service. This local walkthrough exercises
a single-node source server, not a multi-host cluster.
For packaged distributions, see the [release notes and tagged sources](https://github.com/psvensson/lagrange/releases);
a released package may lag behind this documentation.

## When it fits

Start with one endpoint whose policy is awkward to express in SQL. Recommendation
ranking is a useful test case. Compare the same result with the best indexed or
grouped SQL you can write. Where SQL answers the question directly, there may
be little reason to move it. Where partials or shared policy simplify your
application, measure that workload before drawing conclusions about cost or speed.
[Worked MovieLens comparison](docs/tutorials/rewrite-a-hot-path.md) ·
[Benchmark evidence](docs/benchmarks/README.md)

## Explore

- [Start here](docs/start-here.md) for a guided evaluation and installation boundaries.
- [Build a service](docs/README.md#build-a-service) for the JavaScript API, execution semantics and deployment lifecycle.
- [Evaluate a workload](docs/evaluate.md) for compatibility, migration and pilot criteria.
- [Operate a cluster](docs/README.md#operate-a-cluster) for readiness, security, and recovery limits.
- [Understand the architecture](architecture/INDEX.md) for storage, replication and placement.
- [Compare with TiDB and PostgreSQL](https://github.com/psvensson/lagrange/blob/main/docs/benchmarks/README.md) for the comparative measurement results on GitHub, generated from retained raw observations.
- [Read the roadmap](roadmap.md) for planned capabilities.

Lagrange is licensed under [AGPL-3.0-only](LICENSE). Workload ideas, evaluation
feedback and reproducible bug reports are welcome through
[GitHub Issues](https://github.com/psvensson/lagrange/issues).
See the [contribution policy](CONTRIBUTING.md) for code submissions.

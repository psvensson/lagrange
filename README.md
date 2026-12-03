# Lagrange

Lagrange is a distributed runtime for data-intensive services. It combines SQL
storage with application execution. You write an HTTP endpoint, a function that
works on the rows in each selected partition, and a reducer that combines the
answers. Callers see one service. Lagrange finds the partitions and runs the
work on their leaders.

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

With Node.js 22.12 or newer and npm, start in an empty directory on Linux. Use
the published 0.4.2 CLI to turn one JavaScript module into an HTTP endpoint
and a callable operation over account activity. This step runs on your machine
without opening a listener.

```sh
npm init -y
npm install --save-exact lagrange-server@0.4.2
npx lagrange service init amounts --framework hono
cd amounts
npm install
npm run generate
```

Look for `"handlers":["fetch"]` and `"operations":["summarizeAmounts"]`.
Open `lagrange.service.js` and follow `POST /amounts/summary` to the operation.
For a given account, it counts transactions and sums cents on each partition.
Try the generated reducer with two sample contributions, for account 101:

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

You should see `{"accountId":101,"contributingShards":2,"totalCents":4000,"transactions":2}`.
This runs your application's reducer locally. The two inputs stand for the
contributions that a distributed invocation would collect.

[Continue the account-summary tutorial](docs/tutorials/first-hour.md) to
exercise the policy, edit it and build a WASI component. The installed 0.4.2
server currently stops during fresh-node startup on Linux. The tutorial gives
the observed diagnostic and identifies how far deployment has been exercised.
[0.4.2 release and tagged source](https://github.com/psvensson/lagrange/releases/tag/v0.4.2)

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
- [Read the roadmap](roadmap.md) for planned capabilities.

Lagrange is licensed under [AGPL-3.0-only](LICENSE). Workload ideas, evaluation
feedback and reproducible bug reports are welcome through
[GitHub Issues](https://github.com/psvensson/lagrange/issues).
See the [contribution policy](CONTRIBUTING.md) for code submissions.

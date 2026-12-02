# Lagrange

**Build one service. Run it across the data.**

Lagrange is an open-source distributed runtime for data-intensive services.
It combines partitioned SQL storage and application execution in one system.
Instead of building a separate distributed compute layer for your application,
you can write a service whose data-heavy functions run on the nodes holding
the relevant data.

[Start here](docs/start-here.md) |
[Examples](examples/README.md) |
[Evaluate](docs/evaluate.md) |
[Documentation](docs/README.md) |
[Benchmark evidence](docs/benchmarks/README.md)

**Experimental alpha.** Explore with disposable data on a trusted private
network. Lagrange owns its SQL storage; it is not an extension to your existing
PostgreSQL database.

## Why run code where the data lives?

SQL already does an excellent job of filtering and aggregating data. But
when an endpoint needs application-specific scoring, validation or other
custom logic that is not conveniently expressed in SQL, you may end up
retrieving intermediate results, coordinating requests across shards and
combining results yourself.

Lagrange lets you author the endpoint, the functions that work on each
partition and the function that combines their results as one logical service.

```mermaid
flowchart LR
  subgraph CONV["Separate application and database tiers"]
    A["Application policy"] <-->|"Queries and intermediate results"| D["Partitioned data"]
  end
  subgraph L["Lagrange"]
    Q["Service request"] --> P1["Policy + local data"]
    Q --> P2["Policy + local data"]
    P1 -->|Partial result| R["Combine results"]
    P2 -->|Partial result| R
  end
```

This is a conceptual comparison for custom work that otherwise runs in the
application tier, not a claim that other databases cannot push down work.
Lagrange still communicates between nodes.

The goal is to keep application code coherent while leaving physical
distribution to the runtime. Less intermediate transfer, less application
fan-out code and a simpler infrastructure topology are potential benefits,
not guaranteed latency or cost savings.

## See the programming model

Imagine an endpoint that scores or summarizes account activity. You write the
policy that runs on a partition and the reducer that combines the results.
The runtime routes that work to the selected partitions.

The [account-summary service](examples/call-binding-account-summary/lagrange.service.js)
illustrates this division between local work and result coordination. Its
[example guide](examples/call-binding-account-summary/README.md) describes the
earlier authoring interface; it is useful for understanding the mechanism,
not a verified quickstart for the successor service interface.

The [current capability declaration](docs/current-capabilities-and-limitations.md)
describes the standard Fetch/Hono application boundary, JavaScript services
compiled to WebAssembly, and the bounded distributed-operation contract.
The declared implementation and the qualification of a particular installed
version are different things.

## Try it locally

With Node.js 22.12 or newer, create an empty evaluation directory and check the
published npm package:

```sh
npm init -y
npm install lagrange-server
npx lagrange --version
NODE_HOST_ID=demo-host npx lagrange --dry-run --data-dir ./lagrange-data
```

Expect a version and `Dry run completed`. This checks installation and
configuration only; it does not demonstrate a running service.

[Start here](docs/start-here.md) continues with a disposable single-node SQL
exercise and explains the status of the service examples. Use the
[release notes and tagged sources](https://github.com/psvensson/lagrange/releases)
to identify the version you are evaluating; main may differ from the package
or image.

## When to explore Lagrange

Lagrange is worth investigating if you build backend or data-platform services
that examine many rows to return a small result, maintain application-specific
policies over partitioned data, or implement their own query fan-out and merge.
Recommendation ranking, risk rules and request-time feature calculation are
candidate workloads, not claims of complete domain products.

Start with one operation you can measure and keep your existing system of
record. If an ordinary indexed SQL query or a stored procedure already
solves the problem well, use it as the baseline. Do not assume a rewrite helps.

## What is available, and what is not

Lagrange uses SQLite-backed partitions replicated through Raft and provides
PostgreSQL-wire connectivity for a measured subset of SQL, not drop-in
PostgreSQL compatibility. JavaScript/WASI is the current service execution
path; managed native containers remain planned. Cross-partition shard reads
do not establish a single global snapshot.

The project has no general production-support, rolling-upgrade or backup/PITR
contract. Node transport requires a trusted private network; do not expose
admin or transport listeners to untrusted clients. Review the
[security](docs/security.md), [operations readiness](docs/operations-readiness.md)
and [capability limits](docs/current-capabilities-and-limitations.md) before
planning any pilot.

[Benchmark evidence](docs/benchmarks/README.md) distinguishes observed smoke,
research, invalidated results and admitted comparisons. Do not interpret a
functional example or smoke profile as a capacity result.

## Explore further

- [Build](docs/README.md#build-a-service) - service authoring and deployment
  references, with current capability limits.
- [Evaluate](docs/evaluate.md) - workload selection and pilot decision.
- [Operate](docs/README.md#operate-a-cluster) - deployment, diagnostics and
  security.
- [Understand](architecture/INDEX.md) - partitioning, replication, placement
  and execution internals.
- [Roadmap](roadmap.md) - planned direction, not a statement of current support.

## License and feedback

Lagrange is licensed under [AGPL-3.0-only](LICENSE). If you are exploring
data-local computation, feedback, workload ideas and reproducible bug reports
are welcome through [GitHub Issues](https://github.com/psvensson/lagrange/issues).
See [contribution policy](CONTRIBUTING.md) for the current limits on code
contributions. Repository agents start at [AGENTS.md](AGENTS.md).

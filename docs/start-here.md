# Start here

Pick an endpoint where you read many rows to return a small answer. With
Lagrange, a service can apply a rule on the partitions holding those rows and
combine the results. The rows live in Lagrange's own SQL storage. A grouped
SQL query is a good starting comparison.

## Build your first service

Follow the [account-summary tutorial](tutorials/first-hour.md) with Git,
Node.js 22 LTS (`>=22.20.0 <23.0.0`) and npm. Use one checkout of current
`main` for the CLI, compiler and source server. Generate a Hono endpoint and
partition operation, run the generated route tests, change the policy and build
the component. You can complete the authoring steps without a cluster, then
follow the verified end-to-end single-node flow (chunked publication,
deployment, authenticated HTTP invocation across a v0.1.0 to v0.1.1 update, and
removal). The tutorial keeps source-checkout evidence separate from packaged
consumer evidence.
For a published package or image, see its [release notes and tagged source](https://github.com/psvensson/lagrange/releases).

## Choose a second step

- [Rewrite a hot path](tutorials/rewrite-a-hot-path.md) follows a movie-ranking rule from a SQL baseline to partition-local work. See why a local top ten can lose a global winner.
- [Programming model](native-programming-model.md) explains what you author and where the work executes.
- [Evaluate Lagrange](evaluate.md) covers workload fit, SQL compatibility and the cost of moving data.
- [Benchmarks](benchmarks/README.md) shows which scenarios have observations and which qualify for comparison.
- [Operations readiness](operations-readiness.md) and [security](security.md) describe what to check before starting a persistent node. Use disposable data on a trusted private network.

The [documentation index](README.md) groups the remaining guides by task.

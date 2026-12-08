# Examples

Start with the [account-summary tutorial](../docs/tutorials/first-hour.md).
The CLI from a main checkout generates an account endpoint and its partition
function. You can inspect, test, edit and build your own service from an empty
directory.

## Choose an example

| What do you want to understand? | Where to look |
| --- | --- |
| How can one endpoint combine results across partitions? | [Account summary](call-binding-account-summary/README.md) distinguishes the authored policy from the source-checkout harness that creates the fixture and invokes it. |
| How does a multi-operation service run data-dependent fan-out and paged shard scans? | [Scenario B risk decision](scenario-b-risk-decision/README.md) compiles a Hono + WASI `service-cell-v2` service across four dynamic graph shapes (`local-only`, `one-remote-stage`, `sequential`, `fan-out`) with paged accumulators, finite-JSON partials, and oracle verification. |
| Which parts of a ranking policy belong in SQL or in application code? | [MovieLens](service-data-affinity/README.md) walks through the SQL, JavaScript and partition-function approaches, including a case where early pruning loses a winner. |
| How does a component receive an HTTP request with bounded access? | The [JavaScript component](js-request-binding-deployment/README.md) and [WebAssembly text example](request-binding-deployment/README.md) expose the low-level request-binding machinery. For new applications, use the generated Hono project above. |
| Can a PostgreSQL client talk to Lagrange? | [Service portability](service-portability/README.md) exercises one Node.js application against PostgreSQL and Lagrange. See the [SQL compatibility matrix](../docs/postgres-compatibility-matrix.json) for the tested surface. |
| How do I expose service endpoints in Kubernetes? | The [endpoint sync controller](kubernetes-endpoint-sync-controller/README.md) projects service endpoint information into Kubernetes. |

Each source example identifies its setup and execution boundary. For measured
comparisons, use the [benchmark evidence](../docs/benchmarks/README.md).

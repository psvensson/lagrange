# Documentation

New to Lagrange? [Start here](start-here.md) for a guided evaluation, or
[build your first account-summary service](tutorials/first-hour.md).
These guides describe the checked-in source on main. Use the same checkout
for author tools and runtime. For published npm packages and images, consult
the [release notes and matching tagged sources](https://github.com/psvensson/lagrange/releases).
A release version and an exact source revision are different identities.

## Decide whether to evaluate it

- [Related systems](related-systems.md) - familiar architectural ideas,
  external references, and where each analogy stops
- [Evaluating Lagrange](evaluate.md) - what it is, what changes in an existing
  system, current evidence, hard limits, and the pilot decision gate
- [Current capabilities and limitations](current-capabilities-and-limitations.md)
  - generated status authority for the checked-in implementation
- [Migration and adoption](migration.md) - SQL portability, WASM deployment,
  hot-path extraction, data loading, cutover, rollback, and exit planning
- [Security](security.md) - current controls and trusted-network assumptions
- [Operations readiness](operations-readiness.md) - topology, recovery,
  upgrades, backups, observability, and pilot drills

## Explore service development

- [First hour](tutorials/first-hour.md) - generate and edit a Hono service, exercise its account policy and build a WASI component from main.
- [Account-summary example](../examples/call-binding-account-summary/README.md) - read the authored function alongside the source-checkout harness.
- [Examples](../examples/README.md) - service, SQL client and operator exercises, with prerequisites and evidence boundaries.

## Build a service

- [Programming model](native-programming-model.md) - follow one account request from endpoint to partition to reducer.
- [JavaScript service reference](reference/javascript-service-reference.md) - Fetch requests, selectors, partial results and component limits.
- [Execution semantics](execution-semantics.md) - retries, idempotency,
  consistency, partial failure, movement, and budgets
- [Building and deploying a service](service-deployment-guide.md) - scaffold,
  generate, build, deploy, and the advanced runtime contract
- [Vocabulary](vocabulary.md) - source-level terms, WASM/WASI/WIT, and the
  relationships between Artifacts, Bindings, Cells, partitions, and replicas

## Measure a workload

- [Comparison workloads](kubernetes-and-cloud-benchmarks.md#part-2-running-all-comparison-scenarios-in-your-own-cloud-or-lab) - scenario definitions, execution prerequisites and measurement scope.
- [Performance and network-cost measurement](performance-and-cost-estimation.md)
  - formulas and a measurement worksheet without product-wide speedup claims
- [Infrastructure capacity measurement](infrastructure-cost-estimation.md) -
  compare separate and combined fleets without equating VM count with savings
- [Rewrite a hot path](tutorials/rewrite-a-hot-path.md) - a strong grouped-SQL
  baseline and the partition-function shape
- [MovieLens workload](../examples/service-data-affinity/README.md) - the ranking policy, SQL alternatives and a failing partition-boundary case.
- [Comparative benchmarks](benchmarks/README.md) - Scenario A smoke outcomes, warm-cluster research and the admission status of full comparisons. The [HTML view](benchmarks/index.html) comes from the same evidence.
- [TiDB/TiKV and Lagrange comparison history](benchmarks/tidb-comparison-progress.md) - the append-only comparison history as forensic records with their invalidation status ([HTML page](benchmarks/tidb-comparison-progress.html))

## Operate a cluster

- [Kubernetes deployment with Helm](kubernetes-and-cloud-benchmarks.md#part-1-deploying-lagrange-on-an-existing-kubernetes-cluster-chartslagrange-node) -
  StatefulSet topology, listener configuration and service access
- [Bootstrap and readiness probes](bootstrap-readiness-probes.md)
- [Listener port model](listener-port-model.md)
- [Storage capacity operations](storage-capacity-operations.md)
- [Runtime resource diagnostics](runtime-resource-diagnostics.md)
- [Latency and topology operations](latency-topology-operations.md)
- [Admin API reference](admin-api-reference.md)

The operational references describe mechanisms. Use
[Operations readiness](operations-readiness.md) for the product-level gaps and
pilot gates.

## Understand the architecture

- [Architecture index](../architecture/INDEX.md) - question-based map
- [System model](../architecture/system-model.md) - durable objects, node
  anatomy, request paths, and placement
- [Partitioning](../architecture/process-partitioning.md)
- [Replication and recovery](../architecture/process-replication.md)
- [Request routing](../architecture/process-request-routing.md)
- [Data affinity](../architecture/process-data-affinity.md)
- [Rebalancing](../architecture/process-rebalancing.md)

## Repository orientation

If you are browsing the source checkout for the first time, focus on the
application and evaluation surfaces first:

| Directory | Audience | What is inside |
| --- | --- | --- |
| [`examples/`](../examples/README.md) | Application & platform evaluators | Services, comparison workloads and their execution scope |
| `src/authoring/` | Service authors | Service descriptors and SQL authoring helpers |
| `src/service/` & `src/cli/` | Service toolchain | Compiler, IR normalizer, deployment-record generator, and `lagrange service` CLI |
| `src/runtime/`, `src/query/`, `src/raft/` | Runtime engineers | Partition SQL engine, parallel `run`/`reduce` coordinator, and Rust/WASM Raft replication |
| [`architecture/`](../architecture/INDEX.md) & `test/` | Contributors & auditors | Formal system model, TLA+/Alloy specifications, and unit/integration/distributed test suites |

Repository-development material lives behind
[CONTRIBUTING.md](../CONTRIBUTING.md). It is not part of the product
evaluation path.

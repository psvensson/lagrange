# MovieLens: distributed SQL and data-local application policy

## Current correctness limitation and source shape

This service uses the handler-based `service-cell` target and schema-v2
Bindings. Current main still admits that shape; it does not exercise the
newer Fetch/Hono `service-cell-v2` authoring path.

The authored `topnRun()` reserves up to two of its ten emission slots for
boundary-movie aggregates, leaving only eight interior candidates. This does
not preserve the global top ten in general: a single shard with twelve movies,
ten high-scoring interior movies and two low-scoring boundary movies drops two
of the correct winners. The harness requires parity, but that requirement is
not a proof that the authored algorithm meets it. The source needs a corrected
candidate budget and an executable boundary-case witness before this can be
recommended as an exact top-ten implementation.

The boundary-only aggregation also relies on this fixture's load order:
`lagrange-loader.js` sorts by movie ID before assigning the ordinal `rating_id`
primary key. Contiguous ID ranges therefore keep each movie together except at
partition boundaries. The reducer is not a general solution for arbitrary
partitioning in which the same movie can be an interior group on several shards.

The rest of this guide describes the intended comparison and the checked-in
configuration. It does not claim a passing current-main benchmark.


## The problem this example addresses

Picture a familiar architecture: a database cluster holds the data, and a
separate application service holds the business logic. Every request makes the
service query the database, wait for results to cross the network, apply its
logic, and respond. For data-heavy operations - rank everything, score
everything, aggregate everything - **the network boundary between application
and data becomes the product's bottleneck**: most of what crosses it is
discarded moments later.

This is the specific problem Lagrange exists to attack (see the
[examples overview](../README.md)): instead of moving data to the code, move
the code to the data, run it beside every shard in parallel, and exchange only
small partial results.

This example makes that concrete - and honest. It computes the same
[MovieLens 100k](https://grouplens.org/datasets/movielens/100k/) top-ten movie
ranking (100,000 real movie ratings, a standard public research dataset) three
ways:

1. **PostgreSQL grouped SQL** - a primary with two synchronous streaming
   replicas executes `AVG` and `COUNT` per movie.
2. **Lagrange distributed grouped SQL** - the same grouped query runs across
   Lagrange partitions.
3. **A replicated Lagrange service** - three service replicas (`SERVICE_REPLICA_COUNT = 3`)
   apply a confidence-adjusted Bayesian ranking to partition-local grouped
   batches on a five-node cluster (`NODE_COUNT = 5`). The actual data partition
   count is observed after splitting; the runner requires at least two
   partitions and does not declare a fixed `PARTITION_COUNT = 6`.
   Each selected partition run emits at most ten partial pairs, including
   boundary aggregates. Service replica count does not set the number of shard
   runs or the exchange bound.

All three paths are intended to use the same ranking formula. The comparison
requires the same ordered top ten and rejects mismatches; the current
authored-service defect above prevents a general correctness claim.

### Read the workload separately from the experiment

This directory contains more harness code than application policy. That is
intentional: the demo has to boot five nodes, establish a PostgreSQL baseline,
load 100,000 ratings, wait for partition movement, collect placement evidence,
and write a reproducible report.

Start with these files:

- [`lagrange.service.js`](lagrange.service.js) - the authored code-first
  service using `defineService`, `distributed`, and `sql`;
- [`movie-ranking.js`](movie-ranking.js) - the ranking policy itself;
- [`affinity-demo-binding-service.js`](affinity-demo-binding-service.js) -
  the deployment helper that runs `runGenerate` -> `runBuild` -> `runPublish` -> `runDeploy`
  and invokes `CALL BINDING $1` over authenticated pgwire;
- [`run-comparison.js`](run-comparison.js) - the small top-level orchestrator
  that requires result parity and keeps unlike latency measurements separate;
- [`run-affinity-demo.js`](run-affinity-demo.js) - the larger Lagrange proof
  harness that builds the topology and records transfer/placement evidence.

Do not read the size of `run-affinity-demo.js` as application API complexity.
Most of it exists to make the experiment controlled and falsifiable.

For a line-by-line before-and-after application walkthrough, read
[Rewrite A Hot Path For Lagrange](../../docs/tutorials/rewrite-a-hot-path.md).
For the runnable public call path this demo's shape graduated into, see
[call-binding-account-summary](../call-binding-account-summary/README.md);
for the authoring model, read
[The Lagrange Native Programming Model](../../docs/native-programming-model.md).

## Why This Is A Fair Baseline

The comparison does not make the conventional service pull every raw rating
into application memory. PostgreSQL groups first and returns one aggregate per
movie. That is a sensible best-of-breed implementation - the strongest
conventional shape, not a strawman.

Even so, the boundary remains: *every* movie's aggregate must cross into the
application process, because the scoring policy lives there.

```mermaid
%%{init: {'theme':'base','themeVariables':{'background':'#ffffff','lineColor':'#334155','textColor':'#0f172a'}}}%%
flowchart LR
  subgraph BASE["Best-of-breed conventional shape"]
    direction LR
    ALLP["All partitions"]:::data -- "AVG + COUNT<br/>for every movie" --> APP["Application service<br/>Bayesian score for every movie<br/>global sort"]:::svc
    APP -- "ten results" --> OUT1["Response"]:::ctrl
  end

  classDef data fill:#dbeafe,stroke:#1e40af,color:#0b2545
  classDef svc fill:#dcfce7,stroke:#166534,color:#052e16
  classDef ctrl fill:#fef3c7,stroke:#b45309,color:#451a03
```

The Lagrange service changes the execution shape - the policy runs *before*
the exchange, beside each shard, and bounded score and boundary-aggregate
partials cross:

```mermaid
%%{init: {'theme':'base','themeVariables':{'background':'#ffffff','lineColor':'#334155','textColor':'#0f172a'}}}%%
flowchart LR
  subgraph SHA["Ratings shard A"]
    A1["local AVG + COUNT"]:::data --> A2["local Bayesian policy"]:::svc --> A3["bounded partials"]:::move
  end
  subgraph SHB["Ratings shard B"]
    B1["local AVG + COUNT"]:::data --> B2["local Bayesian policy"]:::svc --> B3["bounded partials"]:::move
  end
  A3 -- "≤ 10 pairs" --> M["merge<br/>sees at most twenty"]:::svc
  B3 -- "≤ 10 pairs" --> M
  M --> OUT["reduced ranking"]:::ctrl

  classDef data fill:#dbeafe,stroke:#1e40af,color:#0b2545
  classDef svc fill:#dcfce7,stroke:#166534,color:#052e16
  classDef ctrl fill:#fef3c7,stroke:#b45309,color:#451a03
  classDef move fill:#ede9fe,stroke:#6d28d9,color:#2e1065
```

The win is not that code has been packaged differently. The win is that policy
which previously ran after all grouped results crossed into an application
process now runs before the exchange, beside each shard.

## Why A Service, Not Just More SQL?

An average and count are natural SQL. The ranking formula is application
policy - a
[Bayesian average](https://en.wikipedia.org/wiki/Bayesian_average) with a
confidence penalty, so a movie with three perfect ratings does not outrank a
movie with three thousand very good ones:

```text
bayesianMean = (average × count + priorMean × priorWeight)
               / (count + priorWeight)
score = bayesianMean - confidencePenalty / sqrt(count)
```

It combines observed rating quality, amount of support, a prior mean, and a
confidence penalty. This is the kind of logic teams often want to:

- keep in normal source control;
- unit test as application code;
- version independently;
- share with other application paths; and
- change without growing a stored-procedure surface.

Lagrange's native model is not "replace SQL with functions." The useful
combination is:

1. SQL performs relational scans and grouping locally;
2. application code applies policy locally; and
3. reduction exchanges only bounded candidates.

## What Was Rewritten

The outer request and result contract do not need to change. Only the ranking
hot path changes.

A conventional service would execute grouped SQL, receive every movie
aggregate, score all candidates, sort, and keep ten.

The data-local call selects partition-local grouped batches. Each partition run:

1. executes its grouped scan;
2. computes the Bayesian score in application code;
3. reserves slots for boundary aggregates and keeps the remaining highest-scoring
   interior candidates, subject to the correctness limitation above;
4. emits bounded score and boundary-aggregate partials under the runtime
   coordination contract; and
5. participates in producing an atomic final snapshot.

The service and runtime pieces are:

- `examples/service-data-affinity/lagrange.service.js`
- `examples/service-data-affinity/affinity-demo-binding-service.js`
- `src/service/call-cell-invoker.js` (`CALL BINDING $1`)

The demo-specific formula and orchestration remain in this example directory.

## Transfer Shape

The report keeps unlike measurements separate:

| Path | Database result crossing its boundary | Additional service exchange |
| --- | ---: | ---: |
| PostgreSQL grouped SQL | one aggregate per movie | none |
| Lagrange grouped SQL | one aggregate per movie | none |
| Lagrange replicated service | shard scans remain behind service executors | at most `selected partitions × topN` partial pairs in the current implementation |

The runner declares `NODE_COUNT = 5` and `SERVICE_REPLICA_COUNT = 3`; it
observes the data partition count after splitting. With `topN = 10`, each
selected partition run emits at most ten partial pairs. Selecting `P`
partitions therefore bounds this implementation at `P × 10` pairs, regardless
of how the three service replicas are placed. The report derives its shard
count from observed reduce slots; its `replicas` field is not that count.

This bound matters as data grows. Let:

- `N` be matching raw rows;
- `M` be grouped movies;
- `R` be participating shards; and
- `K` be the requested result count.

Then the relevant boundary shapes are approximately:

| Strategy | Boundary volume |
| --- | ---: |
| Application aggregation | `N` rows |
| Strong grouped-SQL baseline | `M` aggregates |
| Shard-local policy and bounded reduction | at most `R × K` candidates |

With MovieLens 100k, `N` is 100,000 ratings and `M` is about 1,700 movies -
and `R × K` is twenty only for the two-shard illustration above with
`K = 10`. A real run must use its observed selected partition count. This is
the current emission bound, not proof of exact top-ten correctness; boundary
aggregates consume part of that budget.

The demo checks this shape and requires result parity. It does not claim that every
workload should be rewritten or that every native function will be faster.

## Placement Is Part Of The Result

The second half of the demo answers a different question: **who decides where
the ranking code runs?** In a conventional stack, a human (or a generic
scheduler that cannot see database access) does. In Lagrange, observed access
does.

The service starts wherever ordinary placement chooses because no access
history exists yet. Then a feedback loop takes over:

```mermaid
%%{init: {'theme':'base','themeVariables':{'background':'#ffffff','lineColor':'#334155','textColor':'#0f172a'}}}%%
flowchart LR
  Q["Service-issued queries<br/>carry the service identity"]:::svc
  EV["service_partition_access<br/>records partitions actually used"]:::data
  W["fresh evidence →<br/>node + latency-group weights"]:::move
  PL["runtime placement policy<br/>converges Cells toward<br/>best weighted node set"]:::ctrl
  PL --> Q
  Q --> EV --> W --> PL

  classDef data fill:#dbeafe,stroke:#1e40af,color:#0b2545
  classDef svc fill:#dcfce7,stroke:#166534,color:#052e16
  classDef ctrl fill:#fef3c7,stroke:#b45309,color:#451a03
  classDef move fill:#ede9fe,stroke:#6d28d9,color:#2e1065
```

Two separate mechanisms are visible:

- **placement affinity** is a slow topology decision that moves service Cells
  toward replicas they use; and
- **read locality** is a fast query-routing decision that orders suitable
  replicas for an individual read.

`read_locality` does not switch placement affinity on. Placement is lifted
from observed access when fresh evidence exists.

Useful queries while Lagrange runs:

```sql
SELECT node_id, latency_group_id FROM nodes;
SELECT partition_id, leader_node_id FROM partitions;
SELECT node_id, service_id, access_json FROM service_partition_access;
SELECT service_id, node_id, status FROM services;
SELECT slot_id, replica_id, lease_expires_at, partial_json, computed_at
FROM call_cell_reduce_slots;
SELECT result_json, computed_at FROM call_cell_reduce_results;
```

The full mechanism is documented in
[Process: Data Affinity](../../architecture/process-data-affinity.md).

## Prerequisites

- Node.js 22.12 or newer and `npm install`
- [Docker](https://docs.docker.com/), for the PostgreSQL 16 baseline
- internet access on the first run, to download
  [MovieLens 100k](https://grouplens.org/datasets/movielens/100k/)
- enough local resources for PostgreSQL plus five Lagrange processes

## Run It

From the repository root:

```sh
npm run demo:movielens
```

The command downloads the dataset if needed and runs PostgreSQL first. The
Lagrange phase:

1. bootstraps the ratings schema and two coordination tables on its seed;
2. joins four more nodes;
3. waits for the operation-ledger quorum to spread (Lagrange replicates with
   [Raft](https://raft.github.io/) consensus, so writes need a healthy
   majority);
4. loads the dataset once;
5. waits for the ratings table to split across at least two nodes;
6. executes distributed SQL and service cases; and
7. writes a machine-readable live report under `test-output/reports/`.

To download the dataset without running the comparison:

```sh
node examples/service-data-affinity/download-movielens.js
```

## How To Read The Report

Check four things in order:

1. **Correctness** - all paths produce the same ordered top ten.
2. **Transfer shape** - grouped SQL emits one result per movie; the service
   emits bounded top-N partials.
3. **Chronology** - partial leases and the final atomic snapshot represent one
   coherent reduce generation.
4. **Affinity** - attributed partition access produces placement evidence and
   the service converges toward a better weighted node set.

> [!NOTE]
> **Locality Counts as Derived Explanatory Accounting (`V19`):**
> Locality counts, row tallies, and transfer comparisons reported by the demo represent
> *derived explanatory accounting* (an analytical ledger calculated from schema row sizes,
> partition boundaries, and partial emit counts) rather than physical network interface byte
> counters. They explain algorithmic boundary volume differences; verified comparative
> network claims require physical socket byte counters on dedicated multi-host testbeds.

Startup, loading, and topology differ between PostgreSQL and Lagrange. The
demo therefore does not print a PostgreSQL-versus-Lagrange speedup ratio. Such
a ratio would be misleading.

For a performance claim, use a controlled deployment and repeated steady-state
samples. Measure at least:

- p50, p95, and p99 latency after warm-up;
- bytes crossing the service/database boundary;
- CPU per completed operation;
- partitions and replicas touched;
- retry and timeout rates; and
- background host load and scheduling gaps.

The project's calculation-based estimation method (with equations and claim
boundaries) is in
[Estimating Performance, Throughput, And Network Cost](../../docs/performance-and-cost-estimation.md).

## Current API Boundary

This demo compiles and deploys
[`examples/service-data-affinity/lagrange.service.js`](lagrange.service.js)
(`defineService` / `distributed`) as a genuine [WASI](https://wasi.dev/)
`call` Binding (`movielens--call--topn`) through the public
`runGenerate` -> `runBuild` -> `runPublish` -> `runDeploy` pipeline (`INSTALL SERVICE` and
`CREATE BINDING`), and invokes `CALL BINDING $1` over an authenticated
PostgreSQL-wire session while the rebalancer moves the runtime service Cells
toward partition leader hosts.

The remaining boundaries are explicit:

- the harness invokes `CALL BINDING $1` directly over pgwire rather than
  exposing an outer HTTP `request` Binding (for a composed HTTP `request`
  Binding + `call` Binding example, see
  [call-binding-account-summary](../call-binding-account-summary/README.md));
- all five Lagrange nodes (`NODE_COUNT = 5`) run as local processes and the
  PostgreSQL baseline runs in Docker containers on the same machine, so this is a correctness, transfer-shape, and placement
  study rather than a multi-machine production benchmark; and
- the `pushdown` Binding kind still has no public invocation adapter, and
  concurrent invocations on a single Cell instance serialize (cross-node shard
  dispatch is bounded parallel).

## Troubleshooting

The demo fails closed rather than starting work the cluster cannot finish.
Readiness includes total and ledger-specific in-flight operation counts plus
the ledger voter shape. The run proceeds only once the ledger has at least
three voters with no single node required for its majority.

If that spread is not reached before the no-progress cutoff, the run stops
with a formation diagnosis instead of issuing a schema request that cannot
succeed.

If the command fails before loading ratings, inspect the emitted failure
report and archived node logs under:

```text
data/examples/service-data-affinity-demo-archive/
```

## Follow The Implementation

| Concern | File |
| --- | --- |
| One-command comparison | `run-comparison.js` |
| PostgreSQL grouped baseline | `run-postgres-baseline.js` |
| Shared ranking contract | `movie-ranking.js` |
| Authored code-first WASI service | `examples/service-data-affinity/lagrange.service.js` |
| Call-Binding build, deploy, and invocation | `examples/service-data-affinity/affinity-demo-binding-service.js` |
| Lagrange cluster, SQL, and service orchestration | `run-affinity-demo.js` |
| Call-Cell invocation and reduction coordinator | `src/service/call-cell-invoker.js` |
| Placement evidence | `affinity-demo-evidence.js` |
| Always-on affinity policy lift | `src/rebalancer/unified-rebalancer-policy-scheduler-methods.js` |

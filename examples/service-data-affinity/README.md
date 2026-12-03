# MovieLens ranking and service placement

This source-checkout experiment asks where a movie-ranking policy should run.
PostgreSQL can calculate the entire ranking in SQL. Lagrange can group ratings
in SQL and let the application score them, or send application code to the
partitions and reduce their contributions. The [hot-path tutorial](../../docs/tutorials/rewrite-a-hot-path.md)
lets you run the ranking rule on a tiny fixture and shows a known case in which
the service loses two winners. Start there for the policy and expected answer.

## Follow one ranking request

1. The [ratings loader](lagrange-loader.js) orders the fixture by movie ID and
   assigns increasing `rating_id` values before loading. A partition boundary
   can still fall inside a movie's ratings.
2. The authored [MovieLens service](lagrange.service.js) declares a `topn`
   operation. Its SQL groups the local rows by movie ID. The partition
   function scores interior groups and sends statistics for the end groups so
   the reducer can combine a movie split across adjacent partitions. Its
   ten-entry cutoff can discard a winning interior group. The fixed fixture
   ordering is also a prerequisite for treating interior groups as complete.
3. The [deployment and invocation helper](affinity-demo-binding-service.js)
   generates and builds the component from the source checkout, publishes it,
   deploys the registered artifact and sends `CALL BINDING $1` over an
   authenticated PostgreSQL-wire session. The parameter identifies
   `movielens--call--topn`. This example exposes its operation through SQL.
4. The [Lagrange runner](run-affinity-demo.js) also runs a grouped SQL query,
   scores all its movie aggregates in JavaScript and checks the latest completed
   service result in the coordination tables. This check compares the stored
   ranking with the grouped-SQL answer. The [PostgreSQL arm](run-postgres-baseline.js) runs
   the full scoring query with the same tie-break and `LIMIT 10`. The
   [comparison runner](run-comparison.js) checks the ordered answers agree.

The scoring code and distributed operation are application code. The loader,
process management, artifact preparation, placement observations and parity
checks belong to the experiment. A clean installed service journey has its own
[getting-started guide](../../docs/start-here.md).

## Run the checkout experiment

Use a disposable checkout, the [repository prerequisites](../../docs/start-here.md)
and dependencies installed with `npm ci`. The local run needs Docker for the
PostgreSQL baseline, space and memory for five Lagrange node processes, and
access to the digest-pinned MovieLens 100k ratings on the first download. It
archives and replaces its own data directory between runs. From the repository
root, start the experiment with the project command.

```sh
npm run demo:movielens
```

Read the emitted report path under `test-output/reports/`. If formation or
schema admission fails, the service has yet to produce a ranking. If the run
reports a ranking mismatch, compare the ordered movie IDs and scores against
the [reference calculation](movie-ranking.js). Agreement on one dataset
establishes parity for that dataset. The cutoff example in the tutorial shows
why a different input can fail.

The local run uses one physical machine. For placement, consult the observed
partition leaders and service instance locations in that run. Candidate counts
and locality accounting describe work inside the experiment. Claims about wire
bytes or comparative latency require their own measured evidence. See the
[benchmark results and their scope](../../docs/benchmarks/README.md).

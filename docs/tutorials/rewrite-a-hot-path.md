---
audience: human
documentClass: current
---

# Rank movies with a data-local service

Should a movie with a single five-star rating lead a recommendation list ahead
of a movie with twenty four-star ratings? An average picks the first.
The MovieLens example rewards a high rating *and* evidence that other viewers
agree. You can try the policy before deciding where to run it.

## Try the ranking rule

From the repository root, with Node.js 22 LTS (`>=22.20.0 <23.0.0`) and a POSIX shell, run
this exercise. It calls the example's JavaScript reference calculation on a
small in-memory fixture. It needs no database, downloaded dataset or cluster.

```sh
node --input-type=module <<'JS'
import {computeTopMovies} from './examples/service-data-affinity/movie-ranking.js';

const ratings = [
  {movie_id: 1, rating: 5},
  ...Array.from({length: 20}, () => ({movie_id: 2, rating: 4})),
];
for (const {movieId, ratingCount, score} of computeTopMovies(ratings)) {
  console.log(movieId, ratingCount, score.toFixed(3));
}
JS
```

The columns are movie ID, vote count and score. Movie 2 comes first.

```text
2 20 3.610
1 1 3.058
```

Change `length: 20` to `length: 1` and run it again. With equal support the
five-star movie wins. The policy shrinks each average toward a prior and
subtracts a penalty that decreases as votes accumulate. The API result should
contain up to ten movies ordered by descending score, with smaller movie IDs
first on a tie. The example uses the unrounded scores for ordering. See the
[ranking rule and SQL query](../../examples/service-data-affinity/movie-ranking.js).

## Choose where the policy runs

Keep the same ratings, scoring parameters and tie-break in each implementation.
Compare answers over a fixed dataset. During concurrent writes, partition
reads in a service call can observe different moments. See the
[execution semantics](../execution-semantics.md).

| Approach | Work performed | Result at the caller |
| --- | --- | --- |
| Full PostgreSQL query | Group ratings by movie, compute the score, order by score descending and movie ID ascending, then apply `LIMIT 10`. | Up to ten ranked rows. This formula fits in one SQL statement. |
| Grouped SQL plus application | SQL computes an average and count per movie. JavaScript applies the policy and sorts the groups. | One row per movie enters the application. This is the reference calculation used by the Lagrange grouped-SQL arm. |
| Lagrange distributed operation | Each participating partition reads its local ratings. Application code emits partial results for the reducer to combine into a ranking. | The caller receives the combined answer. Internal exchanges depend on grouping and partition boundaries. |

A single SQL query is a good starting point here. A service gives you a place
to version JavaScript policy, apply it beside partition data and expose one
operation to its caller. The application can leave partition selection and
collection of partials to the runtime. Measuring comparative
network traffic requires counters on comparable deployments.

## Make the answer survive a split

A popular movie can span several partitions. Ten five-star ratings on one
partition and one one-star rating on another give a total of 51 stars across
11 votes. Combining the sums and counts before scoring preserves that fact.
Averaging the two partition means gives three stars and loses the relative
weights. Empty partitions contribute nothing. A ranking policy must also return
all eligible movies when there are fewer than ten, and resolve ties the same way
on either side of the tenth place.

Run the authored partition function and reducer directly in Node.js. Each row
below has the three columns returned by the operation's local SQL query. Movie
20 has one vote in the first batch and two in the last. The middle batch is
empty. The [existing split test](../../test/runtime/movielens-affinity-demo-wiring.test.js)
compares the ranked IDs and unrounded scores for these ratings with the
independent reference calculation.

```sh
node --input-type=module <<'JS'
import {topnRun, topnReduce} from './examples/service-data-affinity/lagrange.service.js';

const group = (movie_id, rating_sum, rating_count) => ({movie_id, rating_sum, rating_count});
function rank(batches) {
  const partials = [];
  const emit = (key, value) => partials.push([key, value]);
  const emitted = batches.map(rows => topnRun(rows, {}, {emit}).emitted);
  const movieIds = topnReduce(partials).map(row => row.movie_id);
  return {emitted, movieIds};
}

const split = [
  [group(10, 10, 2), group(20, 4, 1)],
  [],
  [group(20, 10, 2), group(30, 4, 1)],
];
console.log(JSON.stringify(rank(split)));

const cutoff = Array.from({length: 12}, (_, i) =>
  group(i + 1, i === 0 || i === 11 ? 1 : 5, 1));
console.log(JSON.stringify(rank([cutoff])));
JS
```

```jsonl
{"emitted":[2,0,2],"movieIds":[20,10,30]}
{"emitted":[10],"movieIds":[2,3,4,5,6,7,8,9,1,12]}
```

In the first case, try combining movie 20's rows into `group(20, 14, 3)` at
the end of the first batch and removing its row from the last batch. The
counts become `[2,0,1]` and the ranking stays the same.

The second case exposes a cutoff error. IDs 2 through 11 each have a five-star
vote, so those ten IDs should win. The [partition function](../../examples/service-data-affinity/lagrange.service.js)
reserves two of its ten entries for the end groups. It sends low-scoring IDs
1 and 12 and only eight interior candidates. The reducer cannot recover IDs 10
and 11. Here the caller supplies the SQL groups and collects the partials in
memory on one host.

The [MovieLens example](../../examples/service-data-affinity/README.md) shows
how the checkout harness invokes this operation and checks its answer. For
an authored Fetch service, the [risk-decision example](../../examples/scenario-b-risk-decision/lagrange.service.js)
shows a Hono handler validating a request and calling a declared operation via
`c.env.lagrange.call`. The [first-hour guide](first-hour.md) covers the public
developer journey and its current qualification status.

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

From the repository root, with Node.js 22.12 or later and a POSIX shell, run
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

The current MovieLens service has a known cutoff error. Given twelve movie IDs
in order, rate IDs 1 and 12 one star each and IDs 2 through 11 five stars each.
The ten winners are IDs 2 through 11. The partition function reserves two slots
for the end groups and emits only eight interior candidates. The reducer gets
IDs 2 through 9, 1 and 12. It cannot recover the two omitted winners. Keep this
case in mind when reading the [partition function and reducer](../../examples/service-data-affinity/lagrange.service.js).

The [MovieLens example](../../examples/service-data-affinity/README.md) shows
how the checkout harness invokes this operation and checks its answer. For
an authored Fetch service, the [risk-decision example](../../examples/scenario-b-risk-decision/lagrange.service.js)
shows a Hono handler validating a request and calling a declared operation via
`c.env.lagrange.call`. The [first-hour guide](first-hour.md) covers the public
developer journey and its current qualification status.

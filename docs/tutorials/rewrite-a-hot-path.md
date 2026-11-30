---
audience: human
documentClass: current
---

# Rewrite A Hot Path For Lagrange

Consider a movie-ranking operation that reads ratings, computes one score per
movie, and returns ten movies. Compare it with a strong SQL implementation before
moving it into code. The example below explains a correct bounded merge; it is
not a published performance result or a claim that the existing MovieLens harness
passes on current main.

## Start with SQL

A PostgreSQL baseline can express the full ranking:

```sql
SELECT movie_id,
       ((AVG(rating) * COUNT(*) + 3.5 * 25) / (COUNT(*) + 25)) -
       (0.5 / SQRT(COUNT(*))) AS score
FROM ratings
GROUP BY movie_id
ORDER BY score DESC, movie_id ASC
LIMIT 10;
```

This is a PostgreSQL baseline statement, not a claim that every expression and
aggregate combination has been qualified through Lagrange's SQL implementation.
It returns only ten rows. A second baseline can return grouped counts and sums to
ordinary application code that applies changing policy. Lagrange is worth testing
when data-local custom policy removes work or exchange that those baselines retain.

## Merge groups before ranking

If ratings for one movie span partitions, local average and local top-ten results
cannot simply be merged into an exact global answer. Preserve each movie's count
and sum, merge those sufficient statistics, and then rank the complete groups.
Truncating candidates before this merge can discard a global winner.

The checked-in [MovieLens example](../../examples/service-data-affinity/README.md)
has a separate counterexample: reserving two of ten local candidate slots for
boundary groups can discard two winning interior movies even when those boundary
groups have low scores. Do not use that algorithm as proof of exact top ten.

## A bounded current service

Start from `lagrange service init movie-ranking --framework hono`, install its
Hono dependency, and replace `lagrange.service.js` with this declaration. It assumes
a Lagrange table `ratings(id, movie_id, rating)` with bounded input per shard.
Movie IDs must be safe integers and ratings must be finite and non-null; this
example assumes those constraints are enforced when data is loaded.

```js
import {Hono} from 'hono';
import {defineService, distributed, sql} from './authoring/index.js';

const rankMovies = distributed({
  statement: sql`SELECT id, movie_id, rating FROM ratings`,
  partialSchema: {
    type: 'array',
    items: {
      type: 'record',
      fields: {
        movieId: {type: 'integer'},
        count: {type: 'integer'},
        sum: {type: 'number'},
      },
    },
  },
  run(rows, _args, {emit}) {
    const groups = new Map();
    for (const row of rows) {
      const movieId = Number(row.movie_id);
      const group = groups.get(movieId) ?? {movieId, count: 0, sum: 0};
      group.count += 1;
      group.sum += Number(row.rating);
      groups.set(movieId, group);
    }
    if (groups.size > 0) {
      emit('movies', [...groups.values()]);
    }
    return {scanned: rows.length};
  },
  reduce(partials, {limit = 10} = {}) {
    const groups = new Map();
    for (const [, contributions] of partials) {
      for (const part of contributions) {
        const group = groups.get(part.movieId) ?? {
          movieId: part.movieId, count: 0, sum: 0,
        };
        group.count += part.count;
        group.sum += part.sum;
        groups.set(part.movieId, group);
      }
    }
    return [...groups.values()]
      .map(({movieId, count, sum}) => ({
        movieId,
        count,
        score: (sum + 3.5 * 25) / (count + 25) - 0.5 / Math.sqrt(count),
      }))
      .sort((left, right) => right.score - left.score || left.movieId - right.movieId)
      .slice(0, limit);
  },
});

const app = new Hono();
app.post('/movies/top', async (c) => {
  const body = await c.req.json();
  const limit = body.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
    return c.json({error: 'limit_must_be_1_to_10'}, 400);
  }
  return c.json(await c.env.lagrange.call(rankMovies, {limit}));
});

export default defineService({
  name: 'movie-ranking',
  version: '0.1.0',
  operations: {rankMovies},
  fetch: app.fetch,
});
```

This sends one bounded structured array per contributing shard, containing all
local groups. It deliberately does not claim `shards * 10` intermediate values.
Default codec bounds include 1,024 array elements and 65,536 bytes per contribution;
ordinary input batches default to 4,096 rows. Larger inputs or group sets need an
explicit bounded accumulator/merge design and its own proof. This declaration is
not an unrestricted MovieLens-100k recipe.

Repeated `movies` semantic keys are valid; each shard contribution has a distinct
delivery identity. The reducer merges counts and sums across every contribution.
Its deterministic tie breaker is movie ID. The result is still based on
independent shard read views, not a global transactional snapshot.

## Verify before deployment

Test the actual operation functions against an independent oracle. Include groups
that span shards, empty shards, ties, skew, and a candidate that is absent from a
local top ten but wins after the complete merge. Check limits explicitly; a
bound refusal must not become a partial successful ranking.

Then use the same pipeline as the [first-hour tutorial](first-hour.md):

```bash
lagrange service generate .
lagrange service build "$PWD"
lagrange service publish .
lagrange service deploy .lagrange/publish-receipt.json --idempotency-key ranking-v1
lagrange service inspect movie-ranking
```

Publish prints JSON and writes the receipt. The CLI does not accept `--package-id`.
Inspection must report achieved readiness before invoking the endpoint.

```bash
curl -fsS -u "$PGUSER:$PGPASSWORD" \
  -H 'content-type: application/json' \
  -d '{"limit":10}' \
  http://127.0.0.1:8080/movies/top
```

Direct calls use the CLI's JSON argument surface:

```bash
lagrange service call movie-ranking--call--rank-movies \
  --arguments '{"limit":10}' --idempotency-key ranking-call-v1
```

The equivalent SQL is parameterized `CALL BINDING $1` with its JSON request
payload. Function-style `CALL BINDING 'name' ('json')` is not the lifecycle grammar.

## Measure the full comparison

Record correctness first, then actual input size, group count, partial bytes,
latency distributions, CPU, memory, and failures on the same named topology.
For this algorithm, network exchange scales with complete local group statistics,
not only the ten final results. The SQL top-ten baseline may still exchange less.
No speedup follows from the presence of partition-local code alone.

See [JavaScript reference](../reference/javascript-service-reference.md),
[execution semantics](../execution-semantics.md), and
[performance measurement](../performance-and-cost-estimation.md).

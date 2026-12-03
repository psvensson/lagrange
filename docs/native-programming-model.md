# The Lagrange programming model

A service can answer one HTTP request by running part of its application code
on each partition that holds relevant data. You write the route, the local
calculation and the rule for combining results. The runtime finds the partition
leaders, dispatches the work and accounts for every selected partition.

Start with a calculation you can also express and verify independently. For
example, an account endpoint might return the number and total value of matching
transactions. A grouped SQL query can answer that question directly. A service
becomes interesting when the same endpoint also applies a versioned application
policy that would otherwise run outside the database.

## HTTP handlers

The JavaScript service contract uses a Fetch entry point. In Hono, an ordinary
route parses and validates the request. It can return its own response or await
a declared operation through `c.env.lagrange.call`. An HTTP-only service needs
no distributed operation. A service can also declare several operations.

The [JavaScript reference](reference/javascript-service-reference.md) describes
the source-level API. The [first-hour guide](tutorials/first-hour.md) covers the
tools and identifies which parts of the journey you can exercise.

## The data selector

Each operation declares a single-table SQL `SELECT`. The statement is fixed
in the service source. Typed positional parameters bind values supplied by the
caller without interpolating SQL. Filtering rows by account can reduce the
work returned to the partition function even when the query must visit every
partition. Range pruning depends on the partition key and predicate. A
partition-local index may accelerate a local scan without changing which
partitions participate.

## Partition functions and reducers

For a distributed call, each selected partition's leader host reads its rows
locally. A small input fits one bounded batch. Larger inputs require an
explicit bounded accumulator that combines pages within one partition.
Ordinary SQL reads have their own replica selection policy.

A partition contributes to the answer by emitting a group key and a bounded
value. Several partitions may contribute to the same group. The coordinator
uses separate delivery identities to account for contributions, checks that
every expected partition completed and supplies ordered pairs to the reducer.
The reducer owns the arithmetic or other application policy. A failed
partition cannot turn into a smaller successful answer.

## Worked example

Consider this small input for account 202. The numbers illustrate the Hono
account-summary scaffold's calculation.

| Partition | Row ID | Account | Amount in cents |
| --- | ---: | ---: | ---: |
| A | 101 | 202 | 1000 |
| A | 102 | 202 | 2000 |
| A | 103 | 999 | 9000 |
| B | 201 | 202 | 500 |

With 202 bound as the account filter, A emits the pair
`["202", {"count":2,"totalCents":3000}]` and B emits
`["202", {"count":1,"totalCents":500}]`. Both use the customer's account as
the group key. An empty partition contributes no pair and still has to finish.
The resulting response has these values:

```json
{"accountId":202,"contributingShards":2,"totalCents":3500,"transactions":3}
```

This example explains the calculation. The partition reads are independent
and can observe different moments under concurrent writes. A local fixture
or count of emitted values cannot establish bytes transferred or latency on a
multi-machine deployment. See [execution semantics](execution-semantics.md) for
consistency, replay, failure handling and budgets, and the
[hot-path tutorial](tutorials/rewrite-a-hot-path.md) for choosing a fair baseline.

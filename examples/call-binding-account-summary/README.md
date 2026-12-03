# How an account summary crosses partitions

A customer asks for their account activity. The application wants a count,
total, largest payment and number of flagged payments. In this source example
the service processes rows beside each selected partition. Its reducer receives
small summaries and returns one account-level answer.

To build and change an account policy yourself, start with the
[account-summary tutorial](../../docs/tutorials/first-hour.md). It uses the
CLI from current main to generate the Hono service. The files in this directory belong
to a repository fixture with an earlier HTTP interface.

## Follow one request through the application

Read [the service source](lagrange.service.js) in the order the data moves.

1. `handleAccountSummary` receives the requested `accountId`.
2. `summarizeRun` scans its input rows for that account. It emits four values
   per nonempty contribution: a count, sum, maximum and flagged count. This
   example chooses a fixed selector and filters in JavaScript.
3. `summarizeReduce` adds the counts and sums, takes the largest payment and
   calculates the rounded mean from the combined total and count. Adding
   local means would give the wrong answer when the partitions contain
   different numbers of payments.

For the fixture's account 202, its independent calculation over the input rows
expects 50 payments totaling 535,775 cents, a largest payment of 17,991 cents
and 12 flagged payments. These values describe this dataset. SQL aggregation
can compute the same result.

## What the repository fixture exercises

| File | Role |
| --- | --- |
| [lagrange.service.js](lagrange.service.js) | Application functions and the fixture's HTTP declarations. |
| [generated-entry.js](generated-entry.js) | Generated guest entry consumed by the component builder. |
| [run-call-binding-account-summary.js](run-call-binding-account-summary.js) | Checkout-only runner that builds the component, starts a disposable node, seeds the ledger, requests a split, installs bindings and compares the HTTP and direct-call results with its oracle. |

The runner (`npm run demo:account-summary`) uses internal test setup and a
single physical node. Its fixture has 150 rows split across two partitions.
Its locality report computes counts from the fixture, partition list and
result. It cannot measure inter-host traffic or establish a speed advantage
over a SQL aggregate. The fixture's denial and replay cases apply to its own
declared routes and call policy.

For current authoring contracts and limits, see the [JavaScript service
reference](../../docs/reference/javascript-service-reference.md) and
[execution semantics](../../docs/execution-semantics.md).

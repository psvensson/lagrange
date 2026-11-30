# TiDB/Lagrange paired benchmark owner - implementation sequence item 10

Status: acceptance contract for the paired owner; executable profile identities are recorded below

This document is the acceptance contract for item 10 of
`tidb-reference-scenarios.md`: the open-loop paired comparison owner.

The paired owner must not publish comparative numbers merely because both
adapters can execute the same logical workload. Before a run is marked
`comparable: true`, it must preregister and enforce a database-independent
semantic profile covering visibility, conflicts, retries, timeout accounting,
and durable success.

## Scenario A semantic-equivalence gate

The Scenario A paired owner must explicitly account for the transaction and
adapter modes used by each run:

- the TiDB SQL form uses ordinary transactional locking statements such as
  `SELECT ... FOR UPDATE` where appropriate;
- the Lagrange adapter's default `snapshot-write-conflict` mode strips the
  canonical workload's `FOR UPDATE` suffixes and records that translation; it
  relies on snapshot visibility and write-conflict detection;
- current Lagrange source also parses and executes a constrained native
  `SELECT ... FOR UPDATE` path, requiring an explicit transaction and the supported
  query shape. The adapter can select `native-for-update`, but that mode's name
  alone is not proof that a run met the locking contract.

The executable owners are the
[adapter and its translation audit](../../test/distributed/reference-client/lagrange-oltp-adapter.js),
[locking-read grammar](../../src/query/sql-locking-read-grammar.js), and
[locking-read execution](../../src/query/sql-locking-read-execution.js). The earlier
absence of a locking AST was a historical implementation constraint, not the
current parser boundary.

The benchmark must therefore compare required externally observable semantics,
not claim identical locking mechanisms.

Before the first paired performance sweep, item 10 must define and prove all of
the following:

1. the required visibility/isolation properties for each transaction family;
2. the forbidden anomalies and the independent checks that detect them;
3. the conflict/deadlock outcome classes on each system;
4. whether retries are allowed, and the same maximum retry budget on both sides;
5. retry time remaining inside the original request latency clock;
6. timeout and ambiguous-commit classification;
7. the durable condition that makes an operation successful;
8. a mapping from each product-specific conflict/abort result to the shared
   benchmark outcome vocabulary;
9. a deterministic contention proof showing the two adapters satisfy the same
   preregistered externally observable contract under conflicting operations;
10. explicit `comparable: false` evidence if equivalence cannot be demonstrated
    without weakening either system's correctness contract.

A product-specific mechanism such as `FOR UPDATE`, snapshot isolation, or a
particular database isolation-level name is evidence about how a system meets
the contract; it is not itself the benchmark contract.

### Preregistered Scenario A semantic profile

The canonical semantic profile is owned by
`test/distributed/harness/oltp-scenario-a-semantic-profile.js`. Its current
identity is `scenario-a-semantic-v2`, which supersedes `scenario-a-semantic-v1`
only in naming the retry policy `scenario-a-retry-v2` and the SQLSTATEs below.
Both stay registered: a record is read under the profile it was made under.

It deliberately specifies only externally observable guarantees needed by this
workload. It does not require serializable isolation or any particular locking
mechanism. The common guarantees are:

- dirty reads are forbidden;
- a transaction reads its own writes;
- commit is atomic;
- an acknowledged successful commit is durable;
- a successful logical transaction applies its effects exactly once;
- a successful committed write may not be lost by a conflicting transaction;
- read-only transaction families do not mutate database state;
- terminal logical failure leaves no partial transaction effects.

The shared outcome vocabulary is `committed`, `serialization_conflict`, and
`terminal_failure`. SQLSTATE `40001` is the retryable serialization/conflict
class. Ambiguous commit, disconnect before an unambiguous commit acknowledgement,
and transport timeout are terminal failures.

Neither registered semantic profile has a benchmark-injected per-request deadline.
The SLO is applied to the resulting latency distribution rather than turning an
individual slow request into a timeout. The run-level watchdog in the open-loop
owner can stop issuing and retain unresolved requests; that is separate from a
per-request deadline. Adding a request deadline is a semantic change and requires
a new semantic-profile identity.

The profile also owns success invariants for every canonical transaction family:
new-order, payment, order-status, delivery, and stock-level. These invariants are
system-independent and are the contract future contention/final-state proofs must
check.

The semantic-profile digest is derived from the canonical frozen profile. Callers
may not supply or override a semantic-profile id or digest in the sweep planner.

## Retry owner

Retry behavior belongs to the paired benchmark owner, not to either database
adapter. An adapter may expose typed conflict/abort information, but it may not
silently retry a request on its own.

The paired owner must:

- start latency at the request's intended open-loop issue time;
- include every retry and retry backoff in that same latency sample;
- apply the same preregistered retry ceiling to both systems;
- retain abort/conflict/retry counts in evidence;
- fail closed on an unclassified conflict or ambiguous commit;
- prevent a retry policy change after results are observed.

### Preregistered Scenario A retry profiles

The paired Scenario A retry policy is fixed by
`test/distributed/harness/oltp-paired-retry-owner.js`. The current policy is
`scenario-a-retry-v2` (decision R09, 2026-11-02), which supersedes
`scenario-a-retry-v1`:

| SQLSTATE | Meaning | `scenario-a-retry-v1` | `scenario-a-retry-v2` |
| --- | --- | --- | --- |
| `40001` | serialization failure (TiDB's 1213 deadlock answers it) | retried | retried |
| `40P01` | deadlock detected | terminal | retried |
| `40003` | statement completion unknown | terminal | ambiguous commit, never retried |

Class 40 rollbacks are retried because the database told the client to retry
(TPC-C practice). Records made under v1 (up to campaign attempt r8, including
one PostgreSQL `new_order` that ended with a terminal `40P01`) stay published
under v1; the campaign manifest pins v2 from attempt r9 on. Both policies
share:

- at most three retries after the first attempt;
- deterministic backoff: 5 ms, 10 ms, then 20 ms;
- the request clock starts at the intended open-loop issue time and is never
  reset by an attempt or retry;
- all retry delay remains inside that request-clock latency sample;
- transport errors, unknown errors, and ambiguous commits are terminal failures;
- database adapters may expose conflict details but may not own retry loops.

Changing this policy requires a new policy identity. An observed result must
never cause an in-place mutation of a registered policy (`scenario-a-retry-v1`,
`scenario-a-retry-v2`).

## Open-loop issue and latency owner

The offered-load scheduler and request-clock accounting belong to
`test/distributed/harness/oltp-open-loop-step-owner.js`. They are shared by both
systems and sit above the database adapters and the retry owner.

### Preregistered Scenario A open-loop profiles

The current open-loop profile is `scenario-a-open-loop-v2`. It supersedes
`scenario-a-open-loop-v1` by consuming typed attempt outcomes and retaining
`unissued` and `unresolved` accounting when a run-level watchdog stops the run.
The owner fixes the following semantics:

- issue times are generated from a fixed-rate schedule before results are known;
- an operation's intended issue time is never delayed to wait for a prior
  operation to finish;
- operations for the same logical worker are serialized so one adapter worker
  session cannot receive overlapping transactions, while different workers may
  overlap normally;
- scheduler lateness is retained as `issueLagMs`; time spent waiting behind the
  same worker's previous transaction is retained in `queueDelayMs`;
- request latency starts at the intended issue time, so scheduler lag, worker
  queueing, database execution, retry attempts, and retry backoff all remain in
  the same request-clock sample;
- headline `latency` summarizes committed requests only;
  `attemptLatency` separately summarizes completed issued requests, including
  failures; unresolved and unissued requests remain explicit accounting states;
- a failed request remains an explicit failed record and cannot improve the
  success count or headline latency sample;
- the scheduled step window covers one full issue interval per offered request;
- completed throughput uses the larger of the scheduled issue window and the
  actual drain-to-last-completion window, preventing a short finite step from
  reporting completed throughput above the offered rate merely because the last
  request completed before the nominal step end;
- any drain beyond the scheduled issue window is recorded explicitly as
  `drainOverrunMs`;
- a run-level watchdog stops issuing within its bound and still produces a
  summary, retaining work that was not issued or did not resolve;
- a scheduler implementation that returns before an intended issue time fails
  closed rather than issuing early.

Changing these scheduling or accounting semantics requires a new open-loop
profile identity. The offered rate itself is a sweep parameter and does not
change the profile identity.

## Paired sweep planning owner

The counter-balanced sweep plan belongs to
`test/distributed/harness/oltp-paired-sweep-plan.js`. It consumes the canonical
workload, dataset, semantic, retry, open-loop, and topology-view owners; it must
not invent parallel definitions of those concerns.

### Preregistered Scenario A paired sweep profiles

The current executable planner has identity `scenario-a-paired-sweep-v2`. It supersedes
the two-system `scenario-a-paired-sweep-v1` by accepting the compared systems explicitly
and rotating their recorded order. The registered comparison identities are `tidb-tikv`,
`lagrange`, and `postgresql`; a plan selects at least two distinct systems.
Every current plan must explicitly preregister:

- architecture-native or matched-total-budget comparison view;
- a strictly increasing offered-rate curve with at least two points;
- paired repetitions in a positive multiple of `lcm(number of systems, 2)`
  (at least two for two systems, six for three systems);
- p99 latency SLO and maximum allowed error rate; and
- the canonical OLTP workload options.

The planner derives and records, rather than accepting from callers, the
canonical generated dataset digest, the full workload-plan digest including
warm-up and measurement operations, the measurement-plan digest, and the
canonical semantic-profile id/digest. This keeps pre-measurement state and
correctness semantics inside the immutable sweep identity.

Counter-balancing is deterministic:

- odd-numbered repetitions traverse offered rates upward;
- even-numbered repetitions traverse rates downward;
- each repetition rotates the caller's recorded system order by one position;
- the required repetition count gives each system the first position equally
  often and balances both rate directions.

The original v1 planner used TiDB/TiKV first on odd repetitions and Lagrange first
on even repetitions. Retained v1 records describe that historical plan; their
identities and evidence are not rewritten as v2 results.

Every system/rate run starts from a freshly prepared copy of the same
deterministic dataset and executes the same canonical warm-up before timed
measurement. Reusing the mutated state left by an earlier rate is invalid.

The sweep-plan digest changes when any bound input changes, including SLO,
offered rates, repetitions, workload/warm-up state, comparison view, semantic
profile, retry policy, or open-loop profile. Changing one of those concerns for
a later experiment requires a new preregistered plan identity rather than an
in-place adjustment after results are seen.

The sweep planner is not itself comparative proof. Until the semantic gate,
resource/topology evidence, actual paired execution, and repeated-run statistics
are present, sweep-plan or smoke evidence remains `comparable: false`.

## Evidence required before performance comparison

The semantic gate is deterministic and runs before expensive paired GCP sweeps.
Its evidence must identify:

- exact Lagrange commit and TiDB/TiKV versions;
- dataset, full workload-plan, and measurement-plan digests;
- semantic-profile identity and digest;
- adapter identities;
- transaction family and conflicting operation pair tested;
- expected shared outcome set;
- actual outcome and final-state invariant checks;
- retry-policy identity, retry count, and total request-clock duration where a
  retry occurs;
- open-loop profile identity and offered rate;
- sweep-profile identity and sweep-plan digest;
- scheduled window, completion/drain window, completed throughput, issue lag,
  queue delay, successful-request latency, and all-attempt latency.

Only after this gate is green may item 10 proceed to the open-loop offered-load
sweep, randomized/counter-balanced paired repetitions, SLO classification, and
statistical summaries described by the main scenario contract.

This is a fairness gate, not a request to change Lagrange core transaction
semantics as part of benchmark implementation. If the existing product semantics
cannot meet the shared contract, the benchmark records that fact and remains
non-comparative until the owning product roadmap changes it.

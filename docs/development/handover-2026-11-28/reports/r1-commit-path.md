# R1: where a Scenario A transaction spends its dependent steps, and what to change first

Investigator report, 2026-11-28. Code read at `ab347e9625a64ed24b7700b8f958bd54d8e3db06` in
`/mnt/data/peter/projects/.worktrees/oltp-perf-20261128` (all `path:line` are relative to it).
Read-only: no cluster, no docker, no suite, no test run (reading the two telemetry tests was
enough), no commit. Tags: **[V]** = verified (read in code at that head, or read in the retained
record), **[I]** = inferred. Section 9 lists what was not traced and two access disclosures.

Symbols: `P` = write participants (tables written; one partition, one Raft group per table),
`Q` = tables only read, `S` = statements between BEGIN and COMMIT, `L` = order lines,
`R` = one consensus round as the proposer sees it (propose until applied on the leader),
`r` = one coordinator-to-participant-leader round trip without consensus (about 0 when that
leader runs on the coordinator's node), `c` = one client-to-coordinator round trip.

## 0. Answer in short

- A write transaction waits for **9 + 2P consensus rounds in sequence** (new_order 19, payment
  17, delivery 17) plus `P + Q + (S - P) + 2` sequential leader hops; a read-only transaction
  waits for 3 rounds. Work issued: `6 + 6P` Raft proposals (new_order 36, payment 30). [V]
- 15 of new_order's 19 rounds are writes to the three coordinator tables. Statement count
  hardly matters because a repeated statement costs one hop and no round. [V]
- In the measured run two of the five tables new_order writes (`orders`, `new_order`) and
  `customer` were led on .41, the host farthest from the SQL endpoint on .34 (retained run
  record, `deployment.placement`). The model `6c + 15 Rm + 6 r41 + 2 Rw41` reproduces 2.3 s
  with metadata rounds of 55-75 ms; about half of the fixed cost is metadata rounds and
  about half is that placement. [V placement, I fit]
- The conflicting attempt waits (bound 3000 ms) for the holder's COMMIT to apply on the
  district partition and then must abort, because its own earlier plain SELECT read the row
  the holder changed. The wait can only pay off if the holder aborts. [V]

## 1. Step inventory

Classes: (a) local computation, (b) coordinator-to-participant request, (c) consensus round
(group named), (d) synced SQLite commit, (e) wait on another transaction, (f) CDC or cache
propagation the answer waits for.

### 1.1 Shared mechanics every row below relies on

| Mechanism | What is awaited | Evidence |
| --- | --- | --- |
| Entry | PG-wire handler awaits `adapter.execute`, then writes the answer; one client flight per statement. Adapter builds a `SqlRequest` and awaits `sqlCore.executeRequest`; engine parses (cache), admits, dispatches. All (a). | [V] `src/runtime/pgwire-protocol-handler.js:663`, `src/query/pg/postgres-wire-adapter.js:255-304`, `src/query/sql-query-engine-request-dispatch.js:371-407,462-490`, `src/query/sql-query-engine-statement-execution.js:274-499` |
| Session FIFO | Every BEGIN, statement, COMMIT and ROLLBACK of one session runs in one promise chain; a statement holds it through enlistment, execution and outcome bookkeeping. | [V] `src/query/distributed/distributed-transaction-statement.js:141-153` |
| Coordinator metadata write | `gateway.submitMutation` -> CDC integration service -> if this node leads the system-table partition, `partitionService.executeQuery` directly (one round (c), no hop); otherwise a full engine statement routed to the leader (one extra (b) per write). Writes with a coalescing key (status updates, participant rows, write-operation rows) are serialised per key. | [V] `src/control-plane/control-plane-system-table-gateway-mutation-submission.js:189-451`, `...-request-coalescing.js:430-477`, `src/cdc/cdc-routed-mutation-readiness.js:161-240,586-606`, `src/query/sql-query-engine-transaction-recovery-methods.js:228-263` |
| One consensus round (c) | Leader turn: `propose` -> `take_ready` -> `persistReady` = one synced SQLite commit (d) (WAL, `synchronous` raised to FULL for the commit) -> only then messages are sent (written to the WebSocket in a microtask, no transport ACK awaited). Follower: inbound queue, drain on `setTimeout(0)`, step, its own synced commit (d), answer. Leader: inbound drain on `setTimeout(0)`, commit, apply the slice in one SQLite transaction at the connection default (not synced), resolve the pending write. So one round = fastest-follower RTT + two synced commits in sequence + two timer turns. Each synced commit is a synchronous better-sqlite3 call and blocks the event loop that hosts the group (whether all groups of a node share one loop: section 9). | [V] `src/raft/raft-rs-runtime-owner.js:1278-1300,1198-1252,1958-1965`, `src/raft/raft-rs-runtime-owner-constants.js:239`, `src/raft/raft-rs-durable-store.js:5-7,164-180,256-260,459-477`, `src/raft/raft-rs-application-transaction-owner.js:152-182`, `src/raft/raft-rs-peer-delivery.js:164-203,252-276`, `src/transport/message-router-consensus-delivery.js:1-21,208-243,298-312`, `src/partition/partition-service-raft-write-commit.js:393-481` |
| Participant hop (b) | `queryExecutor.executeOnPartition` -> router `deliver` to the partition leader and its answer; nothing else awaited on the normal path. | [V] `src/query/query-executor-partition-delivery.js:80-470`, `src/query/query-executor-self-leader-term-floor.js:731-758` |
| CDC (f) | No write answer waits for CDC delivery. `sql_transactions` and `sql_transaction_participants` rows record CDC obligations (cluster-wide cache propagation, acknowledged later by batched `CDC_DELIVERED` proposals); a write is refused retryably when 4096 obligations are owed. `sql_write_operations` records none. | [V] `src/partition/partition-service-raft-write-commit.js:270-294,544-548`, `src/partition/partition-cdc-owed-admission.js:43-77`, `src/partition/partition-cdc-obligation-constants.js:93-102`, `src/cache/cdc-table-policy.js:187-215,547-551` |

### 1.2 BEGIN

| # | Step | Class | Order | Evidence |
| --- | --- | --- | --- | --- |
| B1 | Mint id, epoch, budget (60 s) | (a) | first | [V] `src/query/distributed/distributed-transaction-coordinator.js:279-328`, `src/control-plane/timeout-budget.js:24` |
| B2 | INSERT the `sql_transactions` row (ACTIVE, OPEN, manifest `[]`) | (c) `sql_transactions-p1` | sequential; the BEGIN answer waits for it | [V] `...-coordinator.js:394-425`, `src/workflow/durable-workflow-coordinator.js:62-74`, `src/query/sql-query-engine-transaction-persistence-methods.js:371-394` |

No participant is contacted. Cost: `c + R`.

### 1.3 Transactional read (plain SELECT inside the transaction)

| # | Step | Class | Order | Evidence |
| --- | --- | --- | --- | --- |
| R1 | Plan from the local cache | (a) | first | [V] `src/query/sql-query-engine-select-execution.js:349-420` |
| R2 | For each table not yet touched: participant BEGIN, which opens a volatile session on the leader (no proposal, no coordinator write) | (b) | before R3; concurrent across tables of one statement | [V] `...-select-execution.js:72-87`, `src/query/distributed/distributed-transaction-participant-set.js:85-125`, `src/partition/partition-participant-transaction-request.js:266-297` |
| R3 | QUERY to the leader; the leader reads committed state plus the session's staged operations in one synchronous SQLite run and records the read row keys. The receiver only checks its event-derived leader role: no quorum round. | (b) | sequential | [V] `...-select-execution.js:273-292,434-446`, `src/partition/partition-service-remote-query-methods.js:643-663`, `src/partition/partition-participant-transaction-staging.js:707-731` |

Cost: `c + r` (+ `r` on first touch). A SELECT blocks on nothing: it does not wait for
another session's staged write. [V]

### 1.4 Transactional write (INSERT/UPDATE/DELETE inside the transaction)

| # | Step | Class | Order | Evidence |
| --- | --- | --- | --- | --- |
| W1 | Plan; reservation check against local memory and local stores only; no UNIQUE probe (Scenario A declares none) | (a) | first | [V] `src/query/sql-query-engine-write-execution.js:449-514,646-663`, `src/query/sql-locking-read-execution.js:535-583`, `src/query/distributed/distributed-write-constraint-helpers.js:336-353,646-663`, `test/distributed/reference-client/lagrange-oltp-adapter.js:156-197` |
| W2 | First write to a table: append the participant to the manifest by exact compare-and-set on the `sql_transactions` row. Skipped when the manifest text is unchanged. | (c) `sql_transactions-p1` | sequential, before any participant request | [V] `...-participant-set.js:196-222,285`, `...-persistence-methods.js:507-543` |
| W3 | First write to a table that was not read before: participant BEGIN (a read-first participant is promoted without a second BEGIN) | (b) | sequential after W2 | [V] `...-participant-set.js:127-144,286-298` |
| W4a | First write to a table: upsert the ACTIVE participant row | (c) `sql_transaction_participants-p1` | concurrent with W4b; the statement answer waits for both | [V] `src/query/distributed/distributed-transaction-statement.js:183-204`, `...-participant-set.js:299-305` |
| W4b | QUERY to the leader: stage the write (row-key claim, determinism classification, validation in a rolled-back SQLite transaction). Nothing reaches consensus. | (b), and (e) on a row-key conflict (section 4) | concurrent with W4a | [V] `src/partition/partition-participant-transaction-staging.js:1-22,596-629`, `src/query/distributed/distributed-write-coordinator.js:238-312` |
| W5 | Record the statement outcome in a per-transaction buffer (flushed at 32 rows or 64 KiB, else at COMMIT). A failed statement writes its row at once and waits for it. | (a); (c) `sql_write_operations-p1` when flushed | not awaited on success | [V] `...-coordinator.js:491-524`, `src/query/distributed/distributed-transaction-records.js:14-15,127-178` |

First write to a table: `c + R + [r] + max(R, r)`. Every later write to it: `c + r`.

### 1.5 COMMIT of a transaction with writes

| # | Step | Class | Order | Evidence |
| --- | --- | --- | --- | --- |
| C1a | Freeze the manifest and set status PREPARING in one compare-and-set | (c) `sql_transactions-p1` | concurrent with C1b | [V] `...-participant-set.js:224-262`, `...-persistence-methods.js:209-231` |
| C1b | Flush the buffered write-operation rows as one batch | (c) `sql_write_operations-p1` | concurrent with C1a | [V] `...-participant-set.js:157-176,225-238` |
| C2 | PREPARE fan-out, concurrent across participants. Per participant: transient PREPARING row elided; request; the leader seals the session and proposes `PARTICIPANT_PREPARE` (operations text, validation text); the apply validates conflicts, dry-runs the operations, inserts the PREPARED row. | (b) + (c) workload partition | sequential after C1; participants in parallel | [V] `src/query/distributed/distributed-transaction-protocol.js:403-455`, `src/workflow/durable-workflow-coordinator.js:348-430`, `...-persistence-methods.js:63-67,247-252,585-588`, `...-transaction-request.js:310-325,397-449`, `src/partition/partition-participant-transaction-apply.js:313-375` |
| C3 | Upsert each participant's PREPARED row with digest, index, term | (c) `sql_transaction_participants-p1`, P proposals | each after its own PREPARE; the stage ends when all are done | [V] `...-durable-workflow-coordinator.js:404-423`, `...-decision-protocol.js:124-139,275-302` |
| C4 | UPDATE `sql_transactions.status = PREPARED` | (c) `sql_transactions-p1` | sequential | [V] `src/query/distributed/distributed-transaction-decision-protocol.js:228-230` |
| C5 | Record the decision: UPDATE guarded on FROZEN, exact manifest text and `decision IS NULL`; sets COMMITTING in the same write. **Commit point.** | (c) `sql_transactions-p1` | sequential | [V] `src/query/distributed/distributed-transaction-decision.js:146-178`, `...-persistence-methods.js:459-498` |
| C6 | COMMIT fan-out, concurrent across participants. Per participant: request; the leader proposes `PARTICIPANT_DECISION`; the apply runs the operations, moves the row to COMMITTED, advances the write generation, releases the row keys and wakes waiters. | (b) + (c) workload partition | sequential after C5 | [V] `...-decision-protocol.js:453-488`, `...-transaction-request.js:524-554`, `...-transaction-apply.js:500-554` |
| C7 | Upsert each participant's COMMITTED row | (c) `sql_transaction_participants-p1`, P proposals | each after its own COMMIT | [V] `...-durable-workflow-coordinator.js:418-423` |
| C8a | UPDATE `sql_transactions.status = COMMITTED` | (c) `sql_transactions-p1` | concurrent with C8b | [V] `...-decision-protocol.js:503-511` |
| C8b | Release read-only participants (unbound ROLLBACK: discards the volatile session) | (b) | concurrent with C8a | [V] `...-decision-protocol.js:304-357`, `...-transaction-request.js:558-584` |

The COMMIT answer waits for all of C1-C8: eight round-slots in sequence, six on coordinator
tables and two on workload partitions, plus the PREPARE and COMMIT hops. Nothing is left
running after the answer except CDC delivery of the coordinator rows and follower applies. [V]

### 1.6 COMMIT of a read-only transaction

Freeze compare-and-set (c), then the decision write, which sets COMMITTED in the same UPDATE
(c), then release of the read sessions (b). With BEGIN that is three rounds on
`sql_transactions-p1` for a transaction that changes nothing. [V]
`...-decision-protocol.js:94-107,453-462`, `...-persistence-methods.js:200-207`; witness
`test/query/transaction-participant-set-authority.test.js:586-620` (asserts 3 mutations).

### 1.7 ROLLBACK

| # | Step | Class | Evidence |
| --- | --- | --- | --- |
| X1 | Freeze the manifest (status unchanged) with the write-operation flush | (c) `sql_transactions-p1` | [V] `...-decision-protocol.js:645-647` |
| X2 | Record the ROLLBACK decision (sets ROLLING_BACK) | (c) `sql_transactions-p1` | [V] `...-decision-protocol.js:648-652` |
| X3 | Bound ROLLBACK fan-out; each participant ends its session and proposes the decision as a tombstone | (b) + (c) workload partition | [V] `...-decision-protocol.js:553-587`, `...-transaction-request.js:502-514,524-554` |
| X4 | Upsert each ROLLED_BACK participant row | (c) `sql_transaction_participants-p1` | [V] as C7 |
| X5 | UPDATE status ROLLED_BACK, concurrent with read-session release | (c) `sql_transactions-p1` | [V] `...-decision-protocol.js:596-605` |

Five round-slots with at least one admitted participant, three with none.

## 2. Counts as formulas

**Critical path, sequential consensus rounds**: `N = 1 (BEGIN) + 2P (first write to each
table: manifest append, then ACTIVE row beside the first QUERY) + 8 (COMMIT) = 9 + 2P`.
Read-only: `N = 3`. [V]

**Critical path, leader hops not hidden behind a round**: `H = (P + Q) BEGIN + (S - P) QUERY
+ 2 (PREPARE, COMMIT)`; the P first-write QUERY hops overlap the ACTIVE-row round and the
release hop overlaps the final status round. Read-only: `H = Q + S + 1`. [V]

| Kind | P | Q | S | Rounds in sequence | Hops in sequence | Client calls |
| --- | --- | --- | --- | --- | --- | --- |
| new_order | 5 (district, orders, new_order, stock, order_line) | 1 (item) | 4 + 4L | 19 | 4L + 7 | 4L + 6 |
| payment | 4 (warehouse, district, customer, history) | 0 | 4 | 17 | 6 | 6 |
| delivery, d districts with an order | 4 (new_order, orders, order_line, customer) | 0 | 7d, +1 per empty district | 17 | S + 2 | S + 2 |
| order_status | 0 | 2 | 2 | 3 | 5 | 4 |
| stock_level | 0 | 3 (district, order_line, stock) | 2 | 3 | at least 5; the two-table join was not traced | 4 |

Statement lists: `test/distributed/harness/oltp-baseline-transaction-executor.js:140-363`. [V]

**Total proposals (work)** for a write transaction with at most 32 write statements:

| Group | Proposals | Which |
| --- | --- | --- |
| `sql_transactions-p1` | 5 + P | INSERT, P manifest appends, freeze, PREPARED, decision, COMMITTED |
| `sql_transaction_participants-p1` | 3P | ACTIVE, PREPARED, COMMITTED per participant |
| `sql_write_operations-p1` | 1 | one batch at freeze |
| workload partitions | 2P | PREPARE and DECISION per participant |
| **Total** | **6 + 6P** | new_order 36, payment 30, delivery 30 |

Coordinator-table proposals `6 + 4P`: the P = 1 case is pinned by the witness at
`test/query/tx-metadata-pgwire-and-result-representation.test.js:323-333,385-392` (6
`sql_transactions` mutations, 10 gateway mutations: registration 1, participantAdmission 2,
statementOutcome 1, manifestFreeze 1, preparing 2, decisionAndCommitting 1, settlement 2).
[V for P = 1 by that assertion; V by code reading for general P; no test asserts P > 1]

Each proposal costs one synced commit on the leader and one on each follower that appends, so
a new_order causes at least 108 synced SQLite commits in a three-replica cluster, 36 of them on
the event loop of whichever node leads or follows all groups. In addition `5 + 4P` coordinator
rows become CDC obligations (new_order 25). [I from the mechanics in 1.1]

**Against the deep-stack epic's "8 + 4P" (v0.3.3).** The epic's own list of commit-time writes
(`solve/epics/scenario-a-deep-stack-throughput-and-latency.md:62-65`) sums to `6 + 4P`; the
label says `8 + 4P`; the text does not let me reconcile the two. [I] On main the commit phase
issues `5 + 2P` coordinator proposals (C1a, C1b, P x C3, C4, C5, P x C7, C8a) in six
sequential slots. For P = 5: 15 on main against 26 by the epic's list.

| Planned reduction | On main? | Evidence |
| --- | --- | --- |
| Fast-path 1: no duplicate participant persistence, no ACTIVE status rewrites, no readback after a one-row compare-and-set, deferred write-operation rows | Yes; write-operation rows now batch at freeze (commit `49e9a4b75`, 2026-11-27) | [V] `...-participant-set.js:264-318`, `...-persistence-methods.js:138-145,535-542`, `...-records.js:127-178` |
| Fast-path 2: concurrent BEGIN, PREPARE, COMMIT, ROLLBACK stages | Yes, except `schema-migration-cutover-*` sessions | [V] `...-transaction-protocol.js:437-449` |
| Fast-path 3: row-key concurrency | Yes, and it is what production composes (the epic called it opt-in) | [V] `src/bootstrap/bootstrap-service-replica-registration-methods.js:159`, `src/bootstrap/node-joining-publication-activation.js:290`, `src/bootstrap/phases/seed-partitions-phase.js:264` |
| Fast-path 4, deep-stack 5: less staging replay | Yes | [V] `...-transaction-staging.js:360-379,405-436,643-687` |
| Fast-path 6: durable-sync counters | Yes, exported nowhere | [V] `src/raft/raft-rs-durable-store.js:441-450` |
| Deep-stack 1: FOR UPDATE parameters and split primary key | Yes | [V] `...-select-execution.js:325-345`, `src/query/sql-locking-read-execution.js:147-181` |
| Deep-stack 2: skip unchanged manifest writes | Yes | [V] `...-participant-set.js:202-206` |
| Deep-stack 2: elide transient participant statuses | Yes (PREPARING, COMMITTING, ROLLING_BACK) | [V] `...-persistence-methods.js:63-67,585-588` |
| Deep-stack 2: coalesce PREPARING and COMMITTING on `sql_transactions` | Yes: merged into freeze and into the decision | [V] `...-persistence-methods.js:209-231,463-470`, `...-decision-protocol.js:109-122,463-468` |
| Deep-stack 2: coalesce **PREPARED** on `sql_transactions` | **No**: still its own write (C4) | [V] `...-decision-protocol.js:228-230` |
| Deep-stack 3: batch proposals per Ready | Yes, but only for proposals that arrive while a turn of the same group is pending | [V] `src/raft/raft-rs-runtime-owner.js:1801-1821,2054-2062,2086-2091` |
| Deep-stack 4: canonical row keys, row-scoped prepare validation | Yes | [V] `src/partition/partition-participant-transaction-session.js:237-253,353-370` |

Neither epic planned to remove the per-participant manifest append (P), the ACTIVE,
PREPARED and COMMITTED participant rows (3P), the BEGIN insert, or the settlement writes the
answer waits for. Those are 14 of new_order's 19 sequential round-slots (5 manifest appends,
5 ACTIVE rows, BEGIN, the PREPARED rows, the COMMITTED rows, the COMMITTED status).

## 3. Prediction check

Uniform network: every round costs `R`; a hop costs `R` if the participant leader is remote
and 0 if it shares the coordinator's node. Fixed part = intercept at L = 0.

| Per-step cost | new_order rounds only (19 R) | new_order, all leaders remote (+7 hops) | payment rounds only (17 R) | payment, all remote (+6 hops) |
| --- | --- | --- | --- | --- |
| 20 ms | 0.38 s | 0.52 s | 0.34 s | 0.46 s |
| 100 ms | 1.90 s | 2.60 s | 1.70 s | 2.30 s |
| 200 ms | 3.80 s | 5.20 s | 3.40 s | 4.60 s |
| 0.5 ms | 9.5 ms | 13 ms | 8.5 ms | 11.5 ms |
| measured, lab | 2.3 s | | 1.66 s | |

Add `6c` in each case. On a 0.5 ms network the floor is not the network: each round still has
two synced commits in sequence and two timer turns, so with a synced commit of 1 ms a round is
about 4.5 ms and new_order's fixed part about 85 ms; at 5 ms per synced commit about 240 ms.
The synced-commit time on the target disks is not known. [I]

**Lab, with the measured placement.** Retained run record, `deployment.placement` (observed
2026-11-27T23:06:40Z, leaders unchanged before and after): on .34 the three coordinator
tables and `district`, `stock`, `order_line`, `item`, `history`, `warehouse`; on .41 `orders`,
`new_order`, `customer`. [V] Idle RTT measured 2026-11-21: .34 to .32 p50 17.8 ms (p90 167,
p99 543); .34 to .41 p50 115 ms; .41 to .32 p50 144 ms. [V README, another day]

- new_order fixed = `6c + 15 Rm + 6 r41 + 2 Rw41` (Rm = round on a .34-led group, r41 = hop
  .34 to .41, Rw41 = round on a .41-led group). With c = 25 ms (from the slope: all three
  per-line tables are local, so 0.11 s per line is four client calls), r41 = 115 ms,
  Rw41 = 150 ms: `15 Rm = 1.16 s`, Rm = 77 ms.
- payment fixed = `6c + 14 Rm + 4 r41 + 2 Rw41`: `14 Rm = 0.75 s`, Rm = 54 ms.
- At Rm = 65 ms the model gives new_order 2.12 s (measured 2.3) and payment 1.82 s (measured
  1.66): within 10% both ways. Shares for new_order: coordinator-table rounds 46%, hops to
  .41 33%, rounds led by .41 14%, client 7%. [I: a fit, not a per-step measurement]
- order_status reads `orders` (.41): 3 Rm + 3 r41 + 4c = 0.64 s against 0.66 s measured;
  stock_level is all local: 3 Rm + 4c = 0.30 s against 0.39 s (about four samples each). [I]

**Unexplained or unmeasured.** (1) No per-step timing exists; Rm of 55-75 ms against a p50
RTT of 18 ms to the nearest follower is plausible only because of the heavy Wi-Fi tail and
the two synced commits, neither measured during the run. (2) The 25% gap between the two Rm
fits. (3) `c` is inferred; the controller-to-.34 RTT is not in the RTT table. (4) Delivery
(2.19 s, about four samples): the model gives about 2.6 s with one delivered district and
3.2 s with two; d was not extracted from the record.

## 4. The conflict path

Two new_order transactions A (holder) and B on the same district. `FOR UPDATE` is stripped
by the adapter (`test/distributed/reference-client/lagrange-oltp-adapter.js:31,42-53,56-58`),
so statement 1 is a plain read. [V]

| t | What happens | Evidence |
| --- | --- | --- |
| 1 | B's `SELECT next_order_id`: served at once, even though A has a staged write on that row; B's session records the district row key in its read set at generation g0 | [V] `...-transaction-staging.js:271-279,707-731` |
| 2 | B's `UPDATE district`: manifest append (one round), then the leader finds the row key claimed by A's session and answers `ALREADY_ACTIVE` with the key | [V] `src/partition/partition-participant-transaction-session.js:114-120,186-211`, `...-transaction-staging.js:604-609` |
| 3 | The leader parks B's request in a FIFO waiter. Budget: 3000 ms when B's session has no staged write, 600 ms when it has; `conflictSettleWaitMs` is read but never set in `src`, so those defaults apply (ceiling 15000 ms). A wait that would close a cycle is refused at once. | [V] `src/partition/partition-service-remote-query-methods.js:75-93,123-181`, `...-transaction-session.js:43,145-184`, `src/partition/partition-row-key-waiters.js:341-389,629-653` |
| 4 | The wait ends when A's COMMIT decision applies on the district partition (step C6 of A), which releases A's keys and wakes the oldest waiter; or when A rolls back, its session ends, or the budget runs out | [V] `...-transaction-apply.js:527-544`, `...-transaction-session.js:508-529,725-732` |
| 5 | Re-evaluation: B's session is empty, the generation moved, and B's read set contains a key committed after g0, so the session may not rebase; the wait is finished as `rebase_refused` with the original `ALREADY_ACTIVE` answer | [V] `...-transaction-staging.js:744-769`, `...-transaction-session.js:541-547,568-600`, `...-row-key-waiters.js:749-752` |
| 6 | Projection to `WRITE_CONFLICT`, SQLSTATE 40001; B also writes a FAILED write-operation row (one round), then the client's ROLLBACK costs five rounds | [V] `src/query/distributed/transaction-participant-error-projection.js:13-19,78-110`, `src/query/pg/postgres-wire-adapter.js:83-96`, `...-coordinator.js:514-523`, section 1.7 |

Why abort and not proceed: proceeding would write `next_order_id` computed from a value A
has since replaced, a lost update. A candidate at `ce239691d` accepted that stale UPDATE; the
read-dependency check that refuses it landed in the open quest
(`solve/quests/physical-scenario-a-review-repair/log.ndjson`, finding 2026-11-26T16:25:56Z). [V]

Why 2.3 s: A holds the key from its statement 2 until C6, about 3 s of a 3.5 s transaction.
B's own overhead is BEGIN, one manifest append, the FAILED row and a five-round ROLLBACK,
about 0.55 s at Rm = 65 ms; the rest, about 1.7 s, is the mean remaining hold of A. B can
succeed only if A aborts, so the wait is almost always wasted. [I for the split]

History of the wait: in-place re-evaluation with a 15 s bound (`b1e097b09`, 2026-11-24, whose
message states that a session that has read keeps its base); per-row-key read sets and cycle
breaking (`93490e94f`); the 3000 ms and 600 ms bounds (`49e9a4b75`, 2026-11-27, one day
before the measured build). [V commit messages and diff]

**Quest `locking-read-authoritative-reservations`.** State: no terminal log entry; receipt
`status: pass` at candidate `106f33fae`; four independent approvals; the branch
`work/locking-read-authoritative-reservations-20261122` exists locally and on origin at
`54892561c` and is an ancestor of `ab347e962` (HEAD is 515 commits ahead), so its code is on
main. [V `git merge-base --is-ancestor`, `solve/quests/locking-read-authoritative-reservations/`]
What it does for this case, if the adapter sent `FOR UPDATE` (it does not; its audit says
`nativeLockingReadProved: false`):

- each locked row costs one more consensus round on the workload partition, taken row by
  row in sequence after the SELECT (`src/query/sql-locking-read-execution.js:266-303`,
  `src/query/sql-locking-read-remote.js:259-290,400-410`,
  `src/partition/partition-locking-read-service.js:315-342`); [V]
- a conflict is refused at once with 55P03 and the session is rolled back; the sealed policy
  is fail-fast (`src/query/sql-locking-read-constants.js:67-68`; roadmap row
  RM-0.3-qs-locking-reads; the quest forbids "broader waiting modes"). [V]

So B would fail at statement 1 after about five rounds instead of 2.3 s, but would have to
back off for as long as A runs, and every uncontended new_order would pay `1 + L` more
sequential rounds (district plus one per stock row: 19 becomes about 29 at L = 9). [I] It
trades the wasted wait for a higher fixed cost; it does not give wait-then-proceed.

## 5. Candidates, ranked

Gains: lab = this run's placement at Rm = 65 ms, r41 = 115 ms; "uniform" = share of the
`9 + 2P` rounds. None is a mode or a second path: each replaces the present behaviour.

### 5.1 No protocol change (removal of a write whose information is retained elsewhere, or overlap)

| Rank | Change | Sequential steps removed | Why safe; what survives a crash | Seals, contracts, witnesses touched | Owner | Gain | Size, risk |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **Stop writing ACTIVE participant rows** (W4a) | P round-slots where the participant leader is nearer than a round; P proposals | The manifest in `sql_transactions` is the admitted set; `architecture/postgres-wire.md:320-323` calls participant rows "recovery hints"; recovery rebuilds participants from the manifest and tolerates a missing row (`...-recovery-authority.js:90-121`). After a crash at any point the manifest still names the participant. Other readers of participant rows in `src`: recovery discovery (uses them only for the all-terminal test, `...-recovery.js:86-98`), an admin snapshot summary and classification tables (the last two not read: census incomplete). | Counts in `tx-metadata-pgwire...test.js:386,392`; the overlap witness at `transaction-participant-set-authority.test.js:622` | TX1 owners: `replicated-transaction-decision-and-apply`, `tx1-single-path-alpha` | lab: -3 Rm = 0.20 s (new_order 8%, payment 12%); uniform: up to -P rounds | small; low |
| 2 | **Stop writing `status = PREPARED`** on `sql_transactions` (C4) | 1 round, 1 proposal | The decision write is guarded on FROZEN, exact manifest and `decision IS NULL`, not on status (`...-persistence-methods.js:471-486`). Recovery never reads PREPARED from the row: it restores PREPARING for a frozen row and derives "prepared" from the participant rows' evidence (`...-recovery-authority.js:158-161,211-213`); the release census accepts PREPARING (`...-release-census.js:43-47`). `postgres-wire.md:336-337`: progress labels are never decision authority. | `tx-metadata-pgwire...test.js:327,333,389,392`. Planned by deep-stack Quest 2 and not done. | same | -1 Rm = 65 ms (3-4%) | small; low |
| 3 | **Answer COMMIT (and ROLLBACK) when the participant stage has finished; write the COMMITTED/ROLLED_BACK rows and final status afterwards**, always | 2 rounds from the answer path (C7, C8a); work unchanged | The commit point is C5 and every participant has applied before the answer, so data is visible and keys are released. The settlement rows only stop the recovery sweep: a decided row whose participants are not all terminal is re-driven with the exact decision, and a participant answers a repeated decision from its own durable row (`...-recovery-authority.js:39-79`, `...-recovery.js:79-98,150-152`, `...-transaction-request.js:463-469`). | Tests that read the final status at the answer; `endTransaction` and the ended-transaction record; needs an owned, bounded settlement (R13) so the session can begin again while the id stays registered | same; PG-wire outcome owner (`src/runtime/pgwire-transaction-outcome.js`) | -2 Rm = 0.13 s (6-8%) | medium; medium |
| 4 | **Freeze the manifest concurrently with the PREPARE fan-out** | 1 round | PREPARE decides nothing; no decision can be recorded on an unfrozen or different manifest (same guard). A participant PREPARED under an OPEN manifest after a coordinator crash is resolved by recovery's freeze-then-decide, which records ROLLBACK without retained evidence once the persisted deadline has passed, as today (`...-recovery-authority.js:200-225`). | The witness that the row is FROZEN and PREPARING when PREPARE arrives (`tx-metadata-pgwire...test.js:354-362`) must be superseded | same | -1 Rm = 65 ms | small; medium |
| 5 | **Leader sends its append before its own synced commit completes** (Raft dissertation 10.2.1; raft-rs separates messages from persisted messages) | one synced commit per round | The leader counts itself toward the quorum only after its own persist (whether the WASM binding exposes this was not checked) | Sealed constraint `preserve-raft-ready-persistence-ordering` of the deep-stack quest and the store header (owner decision O4, 2026-10-05): supersession required | raft-rs host owner (`raft-rs-full-cutover`) | lab: small; 0.5 ms network: about one synced commit x 19 | small; medium-high |

Ranks 1-3 together: new_order 19 -> 11 rounds, payment 17 -> 10 (-42% on a uniform
network); in this lab placement about -0.39 s for either (17% and 23%), because the .41 hops
remain. Ranks 1 and 2 also shorten the row-key hold of section 4.

### 5.2 Changes to a sealed contract or to the protocol

| Rank | Change | Steps removed | Invariant and recovery argument | What it supersedes | Gain | Size, risk |
| --- | --- | --- | --- | --- | --- | --- |
| 6 | **Open the participant session with its first statement** (no separate BEGIN hop) | P + Q hops | The session is volatile; the request must carry the same identity and the same refusals a BEGIN gets (durable row -> SEALED/TERMINAL; tombstone after a bound ROLLBACK) | Participant wire contract (`...-transaction-request.js:1-18`) | lab: -2 r41 = 0.23 s for new_order (10%); uniform: small | medium; low-medium |
| 7 | **Lazy coordinator record**: no INSERT at BEGIN; the row is created by the first manifest append; a read-only transaction writes no coordinator row | 1 round per write transaction; 3 rounds per read-only transaction | A read-only transaction has no durable participant, so nothing can commit (`...-transaction-decision.js:168-170`); identity stays unique by the insert-once key at first admission | `postgres-wire.md:315-319` (BEGIN "inserts one `sql_transactions` row before participant work"); witness "zero-participant COMMIT ... 3 mutations" | order_status and stock_level: -3 Rm = 0.20 s of 0.39-0.66 s; write transactions -65 ms | medium; medium |
| 8 | **Do not persist PREPARED evidence rows before the decision** (C3); carry the digests into the decision record | 1 round, P proposals | The participant's own PREPARED row is the authority and the decision text names every digest. Crash before the decision: recovery finds a frozen row without evidence and records ROLLBACK, which is what it does today unless evidence is complete. | Sealed constraints `preserve-two-phase-decision-protocol` (fast-path) and `preserve-cas-and-prepared-evidence-authority` (deep-stack); `postgres-wire.md:331-333,345-347` | -65 ms | small; medium |
| 9 | **One durable manifest write, at freeze**, for participants that hold only volatile state | P rounds | Before PREPARE a participant holds nothing durable (`...-transaction-staging.js:1-22`). Lost: the bound-rollback tombstone for a participant the crashed coordinator never recorded; such a session ends only by the participant's hold sweep (`...-transaction-session.js:747-768`). Participants that take a durable obligation before freeze (FOR UPDATE reservations, global indexes) must still be recorded first. | `postgres-wire.md:320-323`; deep-stack sealed constraint "CAS writes still execute whenever the participant set changes"; `transaction-participant-set-authority` witnesses | lab: -5 Rm = 0.33 s (14%); uniform: -P rounds | medium; high |
| 10 | **Acknowledge at the commit point** (after C5), or commit implicitly when all PREPAREs and a staging record are durable | COMMIT wait falls from 8 slots to 3, or to 1-2 | A read that follows the answer must not see pre-commit data, so readers have to wait on or resolve PREPARED reservations; recovery must be able to decide from participants' durable rows (the outcome read exists: `...-transaction-request.js:594-600`) | TX1 decision protocol ("one insert-once record written before any decision fanout") | largest on a uniform network | large; high |
| 11 | **Tables of one key group in one Raft group**, so new_order has P = 1 | 2 rounds per table saved now; one round in total only with a single-participant commit | A single-participant commit is a second commit algorithm: retired by owner decision 2026-10-10 (`...-transaction-commit-mode.js:17-38`) and against rule 2. Listed for completeness, not proposed. | Table/partition model; that decision | order of magnitude | very large |

### 5.3 Contention

- The hold shrinks with ranks 1, 2, 4, 6, 8 and 9: fewer waits between A's statement 2 and C6.
- The wasted wait has two single-path remedies, both needing an owner decision because the
  sealed wait policy is fail-fast: (i) refuse at once when the contended key is in the
  waiter's own read set (it cannot win unless the holder aborts); the client then needs a
  back-off of about one transaction; (ii) make the read wait for another session's staged
  write on that key, which turns wait-then-abort into wait-then-proceed without a consensus
  round, with the existing read-dependency check as the safety net. (ii) is what CockroachDB
  and TiDB do with in-memory locks (section 6); it contradicts the quest's statement that
  "process-local bookkeeping cannot establish success" only if the claim is treated as a
  guarantee rather than as a queue. Owner: `locking-read-authoritative-reservations`. [I]

## 6. How comparable systems structure the same steps

| System | What it does | Source | Can Lagrange adopt it? |
| --- | --- | --- | --- |
| CockroachDB: lazy transaction record | The record "isn't created until" the transaction commits, is heartbeated or is aborted | docs.cockroachlabs.com/docs/stable/architecture/transaction-layer (read 2026-11-28) | Yes: rank 7. Needs identity uniqueness without the BEGIN insert. |
| CockroachDB: transaction pipelining | A statement's write intents replicate without the gateway waiting; "most of the waiting happens at the end" | same page | Partly. Lagrange already stages statements without consensus, which is cheaper than pipelining. The analogue is not waiting for coordinator bookkeeping per statement: ranks 1 and 9. |
| CockroachDB: parallel commits | The record is set STAGING with the in-flight writes; committed once the record and all writes have consensus: "from two rounds of consensus down to one"; COMMITTED and intent resolution follow asynchronously; a reader that meets a STAGING intent waits for the coordinator or runs status recovery | same page | Rank 10. Needs: the staging record names every participant; recovery reads each participant's durable PREPARED row; readers wait on PREPARED reservations. No such reader path exists today. |
| CockroachDB: one-phase commit | Writes confined to one range commit in one round | same page | Not with one Raft group per table and prepare-first for every transaction: rank 11. |
| TiDB/TiKV: Percolator, async commit | Prewrite all keys, then commit the primary; with async commit the primary lock stores the secondary keys, the client is answered when all prewrites succeed, and the commit phase runs in the background; a resolver checks the primary and, if still locked, the secondaries. Used for small transactions only. | tikv.github.io/sig-transaction/design/async-commit (via a search-result summary); docs.pingcap.com/tidb/stable/system-variables (`tidb_enable_async_commit`: second phase "asynchronously in the background") | Same shape and same preconditions as rank 10. Lagrange's decision record plays the primary's role and is one extra round that async commit removes. |
| TiDB/TiKV: 1PC | One-phase commit for transactions that affect only one Region | same variables page (`tidb_enable_1pc`) | Rank 11. |
| CockroachDB: locking reads | `FOR UPDATE` under SERIALIZABLE takes "fast, in-memory unreplicated locks" that are best effort (dropped on lease transfer; the transaction may then fail with 40001); later transactions "are placed into a queue" and wait; NOWAIT and SKIP LOCKED are options | docs.cockroachlabs.com/docs/stable/select-for-update (read 2026-11-28) | Section 5.3 remedy (ii): the leader's row-key claims are already such in-memory claims with later validation; what is missing is the queue on the read. Lagrange chose the opposite default: replicated and fail-fast. |
| TiDB/TiKV: in-memory pessimistic locks | Pessimistic locks are usually kept in the Region leader's memory, "not persisted to disk or replicated through Raft to other replicas"; they can be lost on failures; a blocked writer waits (default 50 s) | docs.pingcap.com/tidb/stable/pessimistic-transaction (read 2026-11-28) | Same point: lock acquisition without a consensus round, safety from the commit-time check. |
| YugabyteDB: single-shard path | Operations within one tablet "do not have to update the transaction status table" and "incur only one network roundtrip between the distributed consensus peers" | docs.yugabyte.com/preview/architecture/transactions/single-row-transactions | Lagrange's `DIRECT_AUTOCOMMIT` single-partition statement is this path (`src/query/sql-query-engine-write-execution.js:165-184`). It never applies inside BEGIN...COMMIT. |
| YugabyteDB: distributed path | Provisional records on the tablets; commit is one write to the status tablet, then the client is answered; apply records and "applied everywhere" follow asynchronously | docs.yugabyte.com/preview/architecture/transactions/transactional-io-path | Ranks 3 and 10: one status-record round as the commit, settlement after the answer. Lagrange's three coordinator tables in three groups are what turns one status write into `6 + 4P`. |
| FoundationDB | Optimistic: reads at a read version from storage servers; at commit the proxy gets a version, resolvers check conflict ranges, and the client is answered only after the mutations "are durable on the logs"; storage servers catch up later. No locks, no waits: conflicts fail and retry. | apple.github.io/foundationdb/architecture.html | The conflict rule is already this (validate reads at PREPARE). What FDB adds is failing without waiting (5.3 remedy i) and one durable step for all shards. The second is not adoptable: there is no shared log. |
| Spanner | Two-phase commit across Paxos groups with one participant leader as coordinator; a transaction in one group skips it | Corbett et al., OSDI 2012 (from memory, not re-read) | Coordinator state inside a participant group would merge C5 with one participant's write; a redesign on the scale of rank 10. |
| Calvin | Order transactions first, then execute deterministically without commit protocol | Thomson et al., SIGMOD 2012 (from memory) | No: interactive PG transactions do not declare their statements in advance. |

## 7. Where this happened before in the project

| When, where | Finding or decision | Outcome |
| --- | --- | --- |
| 2026-09-06, quest `transaction-owned-commit-mode-cutover` | Callers stop requesting a single-participant bypass; the coordinator freezes the set and then selects the commit mode | solved (v1 record) [V quest.json, log] |
| 2026-10-10, quest `replicated-transaction-decision-and-apply` (298 log entries, no terminal entry) | PREPARE and decision become replicated commands; "1PC recommended prepare-first", which supersedes the one-phase test; a participant-decided 1PC "would need quest supersession" | the retired one-phase path in `...-transaction-commit-mode.js:17-38` [V log 2026-10-10T12:26:03Z] |
| 2026-10-27, quest `tx1-single-path-alpha` (no terminal entry) | One executable transaction path (TX1); other paths deleted | on main [V] |
| 2026-10-30, epic and quest `scenario-a-transaction-coordination-fast-path` | Six priorities and the per-transaction breakdown; sealed constraints: the manifest compare-and-set stays an authority fence; prepare-first with evidence retained before the decision | landed, proof deterministic; no physical measurement [V] |
| 2026-10-31, epic and quest `scenario-a-deep-stack-throughput-and-latency` | "8 + 4P"; per-statement manifest write; unbatched synced commits; partition-wide fence causing false 40001; O(N^2) replay. First verification rejected (prepared row keys not cleaned up), second approved. Sealed: PREPARED rows before a COMMIT decision; persist before send. | landed; PREPARED status not coalesced (section 2) [V] |
| 2026-11-22, quest `locking-read-authoritative-reservations` | FOR UPDATE becomes a replicated, fail-fast reservation | on main; adapter still strips FOR UPDATE [V] |
| 2026-11-24 to 27, commits `b1e097b09`, `93490e94f`, `49e9a4b75` | Conflict waiters re-evaluated in place; per-row read sets; wait bounds 3000/600 ms; write-operation rows batched at freeze | on main and in the measured build [V] |
| 2026-11-26, quest `physical-scenario-a-review-repair` | A stale district UPDATE was accepted; the read-dependency check refuses it with 40001 | the abort of section 4 is that repair [V log] |

Pattern: each round of work removed writes inside the existing protocol and sealed the
remaining ones as constraints; the gain was proved by counting, never timed on machines; and
the contention repairs added waiting to a design whose sealed lock policy is fail-fast.

## 8. Measurements that would discriminate

| Question | Counter or timing that already exists | Where | Substrate |
| --- | --- | --- | --- |
| Many rounds or few slow rounds? | Per transaction: `beginMs`, `statementsMs`, `preparePhaseMs`, `decisionPersistMs`, `commitPhaseMs`, `metadataMutations`, `metadataSubmissionsByPurpose`, `metadataPersistMsByPurpose`, `skippedParticipantSetMutations` | `src/query/distributed/distributed-transaction-telemetry.js:63-90,348-402` (last 256, read only by tests) | lab and GCP; counts also in process |
| Network or disk inside a round? | `getDurableSyncStats()`: `syncCommitCount`, `totalSyncMs`, `maxSyncMs`, `batchedEntryCount`, `multiEntryReadyCount` | `src/raft/raft-rs-durable-store.js:441-450` | each node, each group |
| Does proposal batching ever happen? | `multiEntryReadyCount` against `syncCommitCount` | same | under concurrency |
| Time from proposal to applied on the leader | `writePhaseTimingMs`: raft command dispatch and apply-write durations | `src/partition/partition-service-raft-write-commit.js:420-479` | leaders |
| Share caused by leader placement | `deployment.placement` in the run record, plus a host-to-host RTT probe during the run (missing today) | harness | lab |
| Wasted waits | Per session wait receipts, held in memory only: state and `terminalReason` (`rebase_refused`, `expired`), count, deadline | `src/partition/partition-row-key-waiters.js:76-89,292-315` | leaders |
| Per-statement server time | `QUERY_LIFECYCLE` log record (`executionDurationMs`), `CDC_WRITE` (`sqlDurationMs`) | `src/query/sql-query-engine-statement-execution.js:446-455`, `src/cdc/cdc-integration-service-mutation-operations.js:279-290` | any |
| Consensus frames written | `consensusDelivery.written`, `framesWritten`, `sendRefusals` | `src/transport/message-router-consensus-delivery.js:121-128,238-239` | each node |

Predictions that separate the hypotheses: under "many sequential rounds" the mean
`metadataPersistMs` per submission is close to one round and the fixed part moves by two
rounds per extra written table and not with statements; under "few slow rounds" a few
purposes carry most of the time. Rank 1 predicts that `participantAdmission` halves; rank 2
that `preparing` falls from 2 to 1 for P = 1; rank 3 that the client's COMMIT time falls by the
`settlement` time while `settlement` itself is unchanged.

**First measurement**: one lab Scenario A smoke that exports the per-transaction breakdown
by purpose (count and milliseconds) and `getDurableSyncStats` from every node, with leader
placement and a host-to-host RTT probe taken during the run. That single run gives rounds x
milliseconds per round, the synced-commit share, and the placement share.

## 9. Not traced, and disclosures

- `QueryExecutor.executeSelect` internals for a one-partition transactional read (hedging,
  merge): treated as one `executeOnPartition` round trip. [I]
- Whether `idx_orders_customer_latest` is local: inferred from the separate `CREATE GLOBAL
  INDEX` grammar (`src/query/sql-parser.js:249-250`); a global index would add participants.
- The 14 conflicts without statement capture (`commitSent=false`): not attributable from code.
- The determinism cache, composite-key pruning, and the router's request path beyond `deliver`.
- The exact synced-commit time on lab and cloud disks, and whether partition groups run on
  the main event loop in every composition (assumed from the synchronous store). [I]
- Delivery's `d` and the per-kind sample sizes were not re-extracted from the raw record.
- Disclosure 1: the reference checkout's `node_modules` is a symlink into
  `/mnt/data/peter/projects/lagrange/node_modules`. I ran one `grep` for `setNoDelay` in
  `ws/lib` through it before noticing (third-party code, read-only); nothing else was read
  there. Result: `ws` disables Nagle on its sockets (`node_modules/ws/lib/websocket.js:248`).
- Disclosure 2: read-only git commands (`branch --list`, `rev-parse`, `merge-base
  --is-ancestor`, `log`, `show`) were run in the reference worktree, which shares its object
  store with the primary checkout. Public documentation was fetched for section 6 with
  generic queries.

## 10. Five-line summary

1. Dominant cost: a write transaction waits for `9 + 2P` consensus rounds one after another (new_order 19, 15 of them coordinator-table writes) plus `P + Q + 2` leader hops and one hop per repeated statement; in the measured run that is about 1.0 s of coordinator-table rounds and about 1.0 s caused by `orders` and `new_order` being led on the host farthest from the SQL endpoint.
2. First candidate: stop writing ACTIVE participant rows (the manifest already names the participant): up to P rounds, small, no protocol change.
3. Second candidate: stop writing `status = PREPARED` on `sql_transactions` (planned by the deep-stack epic, never done): one round.
4. Third candidate: answer COMMIT when the participants have applied and write the settlement rows afterwards: two rounds off the answer; with 1 and 2, new_order 19 -> 11 and payment 17 -> 10.
5. First measurement: one lab smoke exporting the existing per-transaction breakdown by purpose and the durable-sync counters, with leader placement and an RTT probe during the run.

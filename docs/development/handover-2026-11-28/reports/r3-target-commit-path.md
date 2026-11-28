# R3: the target commit path. Fewest sequential consensus rounds, what each round buys, and whether 3 x TiDB is reachable

Designer report, 2026-11-28. Read-only: no file changed in any repository, no test, no cluster. Code read at `ab347e9625a64ed24b7700b8f958bd54d8e3db06` in
`/mnt/data/peter/projects/.worktrees/oltp-perf-20261128`; every `path:line` is relative to it. **[V]** = read in that code or in a retained measurement;
**[I]** = inferred. Path prefixes: `D/x` = `src/query/distributed/distributed-transaction-x`, `PT/x` = `src/partition/partition-participant-transaction-x`,
`PM` = `src/query/sql-query-engine-transaction-persistence-methods.js`, `DW` = `src/workflow/durable-workflow-coordinator.js`, `OD` =
`solve/quests/replicated-transaction-decision-and-apply/owner-decisions-2026-10-10.md`. Symbols: P = written tables (one Raft group each), S = client calls of
one transaction including BEGIN and COMMIT, R = consensus rounds the client waits for in sequence, r = cost of one round, c = cost of one client call that
needs no round.

## 0. Verdict

**Possible, on two conditions that the protocol cannot supply by itself.** [I from the model in section 5]

1. The floor is **0 rounds for a read-only transaction and 1 round for any write** (an acknowledged write must be on a quorum once). Today the product waits
   for 3 and for 9 + 2P. Four designs lie in between: 4 rounds (one coordinator record, A), 3 (no durable state before COMMIT, B), 2 (answer at the
   decision record, B'), 1 (commit implied by the PREPARE records, C).
2. **No design meets the per-kind target at r = 77 ms**, and none at c = 10 ms. Necessary for every design: r <= 51 ms (payment with one round) and c <= 6.3
   ms (new_order has 46 client calls; order_status needs 4c <= 27).
3. If R2 brings a round to about 5 ms and a statement costs about 3 ms, **design A (the product's own protocol, trimmed to four rounds) gives 158 / 38 / 68 /
   12 / 12 ms, mix 100 ms = 1.7 x TiDB**, every kind inside 3 x. A needs r <= 9.8 ms at c = 3. B extends that to 13 ms, B' to 19.5 ms, C to 39 ms. Above 39 ms
   (51 at c = 1) nothing reaches the per-kind target.
4. The order of magnitude is available from either factor alone (rounds 19 -> 1..4, or r 77 -> 5), but the 3 x target needs both in part. Rounds alone at
   today's r: C gives mix 152 ms (2.5 x) with payment at 95 ms against 57.
5. **Most important uncertainty: r and c on the target substrate, separately.** The 77 ms is total time divided by rounds and so contains the statements; a
   two-equation fit of today's one-host numbers gives r about 55-63 ms and c about 5-9 ms (section 5.1). c has never been measured, and at c > 6.3 ms
   new_order misses even with zero rounds.
6. **Two tracks (owner direction of 2026-11-28).** Stages that reverse no sealed constraint are built now and end at 6 + P rounds per write and 1 per
   read-only transaction (new_order 11, payment 10): enough only for r <= 3.9 ms. Three sealed texts stand between that and design A, a fourth concerns
   locking reads; section 6.2 gives each a proof obligation. The largest is the per-statement participant-set write (P rounds); reversing it alone puts every
   kind inside 3 x at r = 5, c = 3.
7. A separate obstacle sits outside the measured numbers: the benchmark adapter strips `FOR UPDATE`. With it honoured the sealed locking read costs one round
   per locked row (new_order +11, delivery +12 per district). Within 3 x of a system whose locks cost no round, locking reads must become leader-memory claims
   (section 3, design L).

## 1. Today's sequence, verified

### 1.1 A write transaction (explicit BEGIN ... COMMIT, P written tables)

The proposer of a coordinator-table write is that system partition's leader, acting for the coordinating SQL engine through the gateway. All rows [V].

| # | Durable write (round) | Proposer, group | Answer that waits | What it protects: the failure after which the system is wrong or stuck without it | Written at; read back at |
| --- | --- | --- | --- | --- | --- |
| 1 | INSERT `sql_transactions` row, ACTIVE / OPEN / manifest `[]` | `sql_transactions-p1` | BEGIN | Coordinator crash while ACTIVE: another engine finds the row in its cache, waits for the persisted deadline, freezes, records ROLLBACK and tombstones each participant. Also confirms the minted id by insert-once, and refuses BEGIN when state cannot be persisted. | `D/coordinator.js:394-425`, `PM:371-394`; `src/query/sql-query-engine-transaction-recovery-methods.js:194-200`, `D/recovery.js:86-98`, `D/recovery-authority.js:200-225`; collision `D/coordinator.js:359-364` |
| 2 | Manifest append, exact-text CAS, once per table first written | `sql_transactions-p1` | that statement; precedes every participant request | Coordinator crash before COMMIT: recovery knows every participant that may hold a session and sends it the bound ROLLBACK, whose apply writes a tombstone so a late PREPARE is terminal. Second coordinator: a recovery freeze or decision makes the live coordinator's CAS fail and hands the id to recovery. | `D/participant-set.js:196-222`, `PM:507-543`; `D/recovery-authority.js:90-122`, `PT/request.js:502-514`, `PT/apply.js:615-646`; fence `D/participant-set.js:188-192` |
| 3 | ACTIVE participant row, once per table | `sql_transaction_participants-p1` | that statement (overlaps the staged QUERY) | Nothing: recovery treats ACTIVE like a missing row. | `D/participant-set.js:299-308`, `D/statement.js:183-204`; `D/recovery-authority.js:99-110` |
| 4 | Write-operation rows, one batch | `sql_write_operations-p1` | COMMIT (overlaps row 5) | Nothing that decides: "bookkeeping, not decision bearing"; recovery restores it as metadata only. | `D/participant-set.js:225-238`, `PM:616-624`; `D/recovery.js:745-768` |
| 5 | Freeze the manifest + status PREPARING, one CAS | `sql_transactions-p1` | COMMIT | A decision over a set that still grows: the decision write is guarded on FROZEN and the exact manifest text. Recovery reads FROZEN as "a PREPARE may have been sent". | `D/participant-set.js:224-262`, `PM:209-231`; `PM:474-481`, `D/recovery-authority.js:135,159-161,211` |
| 6 | `PARTICIPANT_PREPARE`, P in parallel | each participant leader, its own group | COMMIT | Participant leader change after the vote: operations, validation text and digest are replicated in the PREPARED row; its reservation refuses conflicting writers until a decision applies. | `PT/request.js:310-325,397-449`, `D/protocol.js:441-449`; `PT/apply.js:313-375` |
| 7 | PREPARED evidence row (digest, index, term), P proposals | `sql_transaction_participants-p1` | COMMIT | Coordinator crash between the last PREPARE and the decision: a recovering coordinator records COMMIT only with complete retained evidence, otherwise ROLLBACK. Availability, not safety: the decision is insert-once either way. | `DW:403-425`, `D/decision-protocol.js:124-139`; `D/recovery-authority.js:99-121,211-225` |
| 8 | Status PREPARED | `sql_transactions-p1` | COMMIT | No durable reader. It absorbs a fault of this group between freeze and decision as a prompt, definite rollback (design review S2). The in-memory label is read by the same-node sweep. | `D/decision-protocol.js:228-230`; `D/recovery.js:136`, `D/coordinator-constants.js:32-35` |
| 9 | Decision record + COMMITTING. **Commit point.** | `sql_transactions-p1` | COMMIT | Coordinator crash, concurrent sweep, second coordinator: guarded on `decision IS NULL`; every participant decision is bound to its text and digest; a loser reads and follows. | `D/decision.js:146-178`, `PM:459-498`; `D/decision.js:112-127,187-203`, `D/recovery-authority.js:136-158,227-229`, `PT/bytes.js:254-262` |
| 10 | `PARTICIPANT_DECISION`, P in parallel | participant leaders | COMMIT | Applies the operations, the terminal row and the release in one application transaction. Waiting for it is what lets the client read its committed writes at once: readers do not look at PREPARED state (1.4). | `PT/request.js:524-554`, `PT/apply.js:500-554` |
| 11 | COMMITTED participant rows, P proposals | `sql_transaction_participants-p1` | COMMIT | Only stops the sweep. A decided row with non-terminal participants is re-driven; a participant answers a repeated decision from its own row. | `DW:418-425`; `D/recovery-authority.js:39-79`, `PT/request.js:463-469` |
| 12 | Status COMMITTED (with the read-session release hop) | `sql_transactions-p1` | COMMIT | Same as 11. | `D/decision-protocol.js:503-511`; `D/recovery-authority.js:51-56` |

Sequential rounds: 1 (row 1) + 2P (rows 2, 3) + 8 (rows 5-12; row 4 overlaps 5) = **9 + 2P**; proposals 6 + 6P. R1's count is confirmed. new_order 19, payment
17, delivery 17. [V]

### 1.2 Other kinds

- **Read-only** (order_status, stock_level): row 1; a freeze CAS without PREPARING (`D/participant-set.js:146-154`); a decision write that sets COMMITTED
  itself (`PM:200-207`, `D/decision-protocol.js:94-99,453-462`); then the release hop. **3 rounds that protect nothing**: "zero durable participants, so an
  unresolved decision write can never commit any partition changes" (`D/decision.js:168-170`). Read participants are volatile sessions
  (`D/participant-set.js:85-125`) and are never validated at COMMIT. [V]
- **One-partition write inside BEGIN**: the same protocol, 11 rounds (`D/commit-mode.js:30-38`). A single one-partition statement outside BEGIN is
  `DIRECT_AUTOCOMMIT`, one round, and never reaches the coordinator (`src/query/sql-query-engine-write-execution.js:165-183`). [V]
- **Write after a locking read**: the read enlists its participant authoritatively (`src/query/sql-query-engine-select-execution.js:72-87`), so rows 2 and 3
  move to the read; then **one replicated reservation per locked row, one after another** (`src/query/sql-locking-read-remote.js:400-415`,
  `src/partition/partition-locking-read-service.js:315-331`). With `FOR UPDATE` honoured, new_order is 19 + 1 + L = 30 rounds at L = 10 and delivery 17 + (2 +
  L) per delivered district. The measured numbers contain none of this: the adapter strips the clause
  (`test/distributed/reference-client/lagrange-oltp-adapter.js:42-53`, `forUpdateStripped: true`). [V code, I counts]

### 1.3 Reads

A transactional or plain read is answered by the replica that believes it leads, from committed state plus the session's own staged operations, with no quorum
round (`src/partition/partition-service-remote-query-methods.js:643-663`, `PT/staging.js:706-730`). `check_quorum` and `pre_vote` are on
(`src/raft/raft-rs-group-constants.js:18-23`), the binding exports no read-index (`src/raft/raft-rs-ingress-constants.js:43-45`), and nothing ties a read to a
lease. So reads already cost zero rounds and are not proven linearizable against a deposed leader. No design below changes that. [V]

### 1.4 Corrections and completions to R1

1. Recovery **does** read the evidence rows of row 7: it is the only way a transaction whose coordinator died undecided can still commit
   (`D/recovery-authority.js:211-225`). R1 rank 8 states the consequence correctly but not this reader.
2. R1 rank 2 says recovery never reads PREPARED. True for the durable row; the in-memory label routes the same-node sweep between the commit and the rollback
   protocol (`D/recovery.js:136`).
3. **A durable trigger forbids any first row that is not ACTIVE / OPEN / `[]` / undecided** (`D/schema-enforcement.js:29-47`), and any other trigger text
   makes the schema INCOMPATIBLE (`:73-77`). R1 ranks 7 and 9 and every design that creates the row later with content need a new enforcement version: a
   durable format change.
4. Discovery of an abandoned transaction is only coordinator-side: each engine scans its cached copy of `sql_transactions` every 1000 ms
   (`D/coordinator-constants.js:51`, `D/recovery.js:333-384`). The participant's hold sweep discards volatile sessions after 60 s and only **logs** a held
   PREPARED row (`PT/session.js:746-796`, `src/control-plane/timeout-budget.js:26`).
5. A read never waits for another transaction's PREPARED row (`PT/staging.js:706-730`); a write is parked (`PT/apply.js:347-351`). Any design that answers
   before the decision applies must add the reader side.
6. A failed decision write is not retried by the live coordinator; it answers in doubt (`D/decision.js:160-177`).

## 2. Each round: the alternatives

Crash points: K1 coordinator dies before COMMIT; K2 after some PREPARE is durable, before a decision; K3 decision durable, fan-out incomplete; K4 participant
leader change before PREPARE; K5 after PREPARE; K6 a second coordinator or sweep acts concurrently; K7 the client vanishes. Tags: **[N]** reverses no sealed
constraint or owner decision (built now, section 6 stages 0-4); **[PO-n]** reverses the sealed text of proof obligation n (6.2); **[S9]** is stage 9.

| Row | Alternative | Property that must hold, and why it does | Deciding crash point, and who resolves from which durable fact |
| --- | --- | --- | --- |
| 1 BEGIN row | **Move to the first durable obligation** (none for a read-only transaction) [PO-4]. Without reversal: keep the insert and let it overlap the client's turn [N, stage 3]. | Nothing can commit without a decision record, and a participant holds nothing durable before PREPARE (`PT/staging.js:1-22`, `PT/request.js:3-12`). The id stays fail-closed: a colliding id is refused by identity at the participant (`PT/request.js:208-211,437-441`) and by the primary key at the first insert. | K1: no row exists; volatile sessions end at the leader change (`src/partition/partition-service-raft-lifecycle-wiring.js:119-132`) or at the hold sweep. Nothing to resolve. |
| 2 manifest appends | **Merge into one write at COMMIT**, provided no PREPARE is sent before that write is durable [PO-1]. | The invariant "a durable manifest precedes every participant request" is replaced by "a durable frozen manifest precedes every PREPARE". Before PREPARE a participant has only a session. | K1: sessions expire, as above. K2: every PREPARED participant is named in a durable row; the existing sweep resolves it. Lost: the tombstone for a never-prepared participant of a dead coordinator. A late PREPARE needs its session, so it is refused NOT_ACTIVE (`PT/request.js:447-448`) once the session is gone. |
| 2' | Perform in parallel with PREPARE [S9]. | Loses the order "record, then PREPARE": a PREPARED row can exist with no coordinator row. | K2: needs a resolver that starts from the participant (design B). |
| 3 ACTIVE row | **Drop** [N, stage 0]. | No reader. The in-memory BEGIN gate stays: a second BEGIN after a leader change would open an empty session (design review, hazard for (a)). | K4: the transaction aborts at its next request. |
| 4 write-operation rows | **Drop** for transactions [N; no sequential gain, it overlaps row 5]. | No decision reads them. | None. |
| 5 freeze | Merge with the row's creation [PO-1 with PO-4]. | The decision guard then needs only "this exact row, undecided". | K6: insert-once on the id replaces the CAS fence. |
| 6 PREPARE | **Keep.** It is the participant's promise and the only durable copy of the operations. Already parallel. | Atomicity needs each participant bound before the decision. | K5: replicated row. |
| 7 evidence rows | **Merge into the decision** [PO-2]: its text already lists every digest (`D/decision.js:57-65`). | The participant applies COMMIT only against its own digest (`PT/bytes.js:254-262,293-297`). | K2: recovery finds no decision and records ROLLBACK after the deadline; it never commits an undecided transaction. The client had no answer. |
| 8 PREPARED status | **Drop**, after the decision write is retried until its outcome is known [N, stage 2]. | Retry is idempotent: same id, same bytes, guarded insert-once; the read-back already recognises its own digest. | Fault of the group at the decision write: today in doubt for up to 60 s (review S2, S3); with retry, resolved by the same coordinator. |
| 9 decision | **Keep** (A, B); or **parallel with PREPARE as a staging record** (C) [S9]. | A, B: one insert-once record before any fan-out. C: section 3. | K2, K3, K6. |
| 10 decision apply | Keep on the answer path (A, B); or **after the answer** (B', C) [S9]. | After the answer only if a reader that meets a PREPARED key waits for, or triggers, its resolution. Without that a client could read pre-commit data after COMMIT OK, which the contract excludes ("acknowledged state survives recovery", `architecture/postgres-wire.md:303-304`). | K3 after the answer: the durable fact is the decision record (B') or the set of PREPARED rows (C); any engine re-drives; participants are idempotent. |
| 11, 12 settlement | **After the answer**, owned and bounded (R13) [N, stage 2]. | The commit point passed and every participant applied before the answer. | Crash between answer and settlement: the row stays decided and unsettled; the sweep re-drives; participants answer "replayed". The client observes nothing. Within the documented contract ("incomplete participant settlement remains owned for recovery", `docs/current-capabilities-and-limitations.md:198`). |
| read-only 3 rounds | Freeze and decision **after the answer** [N, stage 1]; the BEGIN insert as row 1. | No durable participant exists. | None. |
| locking read, 1 per row | **Leader-memory claim** plus the read-set validation PREPARE already performs (`PT/apply.js:332-355`) [PO-3]. Without reversal: one proposal per locking statement [N, stage 4]. | A row read under the claim is in the session's read set; if another transaction commits a write to it first, PREPARE refuses. The claim only orders contenders; safety is the validation. | K4: session and claim are lost together; PREPARE answers NOT_ACTIVE; the client gets a retryable abort. |

## 3. The minimal sequences

Rounds the client waits for, in sequence. "RO" = read-only. P does not matter from A on.

| Design | RO | One-partition write | Multi-partition write | Each `FOR UPDATE` row | Proposals per write | new_order / payment | Reverses |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Today | 3 | 11 | 9 + 2P | +1 | 6 + 6P | 19 / 17 | |
| Stage 0 (ACTIVE row gone) | 3 | 10 | 9 + P | +1 | 6 + 5P | 14 / 13 | nothing |
| A0: the end of the no-reversal track (stages 0-4) | 1 | 7 | 6 + P | +1 per statement | 5 + 5P | 11 / 10 | nothing |
| **A**: one coordinator record on the path | 0 | 4 | 4 | +1, or 0 with L | 3 + 2P | 4 / 4 | PO-1, PO-2, PO-4 (PO-3 for L) |
| **B**: nothing durable before COMMIT | 0 | 3 | 3 | 0 (needs L) | 2 + 2P | 3 / 3 | PO-1..4 and S9 |
| **B'**: B, answered at the decision record | 0 | 2 | 2 | 0 | 2 + 2P | 2 / 2 | as B |
| **C**: commit implied by the PREPARE records | 0 | 1 | 1 | 0 | 3 + 2P | 1 / 1 | as B |
| D: one group, one proposal | 0 | 1 | does not apply | 0 | 1 | none of Scenario A qualifies | the decision of 2026-10-10 |

**A0** is where the no-reversal track ends. The BEGIN insert stays and overlaps the client's turn; then one append per table, freeze, PREPARE, evidence rows,
decision, apply; no ACTIVE row, no PREPARED status, settlement after the answer; a read-only transaction waits for the BEGIN insert only. Modules:
`D/coordinator.js`, `D/participant-set.js`, `D/decision-protocol.js`, `D/decision.js` (retry), the stage runner in `DW:348-429` (its inline success-status
write must become transaction-owned). No durable format changes. Recovery unchanged.

**A.** COMMIT: (1) insert the row born FROZEN with its manifest; (2) PREPARE in parallel; (3) decision, carrying the digests; (4) decision apply; answer; one
settlement write afterwards. `sql_transaction_participants` and the transactional use of `sql_write_operations` are retired. Recovery keeps its shape
(row-driven sweep) and loses one branch: an undecided row is rolled back after its deadline, never committed. Client observes: K1, K4, K7 a retryable abort or
a lost connection with nothing committed; K2 a lost connection and a rollback after the deadline; K3 unknown outcome (08007 class), committed by the sweep.
Cost: `D/participant-set.js` (admission becomes memory), `PM` (insert-frozen replaces the CAS pair), `D/recovery-authority.js:99-121,211-225`,
`D/release-census.js` and the participants-table readers, trigger version 3 (`D/schema-enforcement.js`), the CDC policy of the retired table. One algorithm:
yes, it replaces TX1's bookkeeping, not its decision rule.

**B.** COMMIT: (1) PREPARE in parallel, each record now carrying the frozen manifest and a commit deadline; (2) insert the decision record (insert-once on the
id, manifest and digests inside); (3) apply; answer. The coordinator row first exists as a decision. The gap this opens is K2 with no row anywhere; it is
closed from the participant: a leader that holds a PREPARED row past its deadline asks the transaction-record group to insert ROLLBACK for that id if no row
exists (insert-once; a null-digest ROLLBACK already binds a PREPARED row, `PT/bytes.js:293-297`), then every participant in the manifest receives the bound
decision. A coordinator whose own insert loses reads and follows the recorded decision, as today (`D/decision.js:160-167`). Safety never depends on the
deadline: one primary key in one group arbitrates. The record is settled by a mark and outlives the participants' own rows, so a late resolver always finds
the decision. Client observes: as A, except that a slow coordinator can be rolled back by the resolver before it decides (it then reports the abort). Cost on
top of A: `PT/bytes.js:328-339` and the `_participant_transactions` schema (manifest, deadline, both inside the prepared digest), the hold sweep becomes a
resolver trigger (`PT/session.js:771-796`, `src/partition/partition-service-participant-transaction-cadence-methods.js:73-76`) with a new owned contract
between partition and transaction record (R02), sweep eligibility reduced to decided rows. One algorithm: yes.

**B'.** B, with the answer after step (2). Requires the reader rule of section 2 row 10 on **every** read path (session reads, plain reads, local reads,
hedged or follower reads): a read whose footprint meets a PREPARED row key waits for the decision's apply and asks for resolution if it does not arrive. The
row-key waiter owner exists for writes (`src/partition/partition-row-key-waiters.js`); an unscoped read would wait on any PREPARED row of the partition.
Client observes on K3: COMMIT OK, then a read that waits (bounded) instead of returning old data.

**C.** COMMIT: (1) in parallel, insert a STAGING record (manifest, deadline, no decision) and send every PREPARE; the client is answered when the record and
all PREPAREs are durable; (2) afterwards the record becomes COMMIT with its digests and the decision applies. The transaction is committed exactly when the
staging record exists and every named participant is PREPARED; it is aborted exactly when some named participant holds a REFUSED row or a tombstone. Both
facts are stable and exclusive: a participant that is PREPARED leaves that state only by a decision, and a tombstoned participant can never become PREPARED
(`PT/apply.js:278-283`). Resolver (any engine, from the staging row or from a held PREPARED row): read each participant's durable outcome
(`PT/request.js:592-600`, any replica); all PREPARED: record COMMIT; one absent: propose a tombstone **only if still absent**, then record ROLLBACK. That
command is new: today's null-digest ROLLBACK also rolls back a PREPARED row (`PT/bytes.js:293-297`), which here would undo a committed transaction. An abort
may be reported to the client only after one abort fact is durable. A coordinator slower than its deadline is completed by others to the same outcome, not
aborted. Client observes: K3-equivalent (after the answer): COMMIT OK, data visible after at most one resolution; K2 before the answer: unknown outcome,
resolved to COMMIT if every PREPARE landed. Cost on top of B': the staging state and its trigger version, the tombstone-if-absent command, the resolver. One
algorithm: yes. It supersedes the meaning of the TX1 decision record (derived, no longer chosen): R09.

**D, and the decision of 2026-10-10.** The code says: "prepare-first for every coordinator-managed transaction, a single participant included (TX1 owner
decision 2026-10-10, design 11.2; the ONE_PHASE_COMMIT fast path is retired)" (`D/commit-mode.js:18-23`); the decision: "Prepare-first. Every
coordinator-managed transaction prepares before the immutable COMMIT decision, including a single participant. Retire the old ONE_PHASE_COMMIT fast path"
(`OD:21`). Its recorded reason: "the design recommends prepare-first because it changes no participant semantics"; option A "the participant has no
1PC-specific code and the sealed statement holds unchanged ... Cost: 2 awaited rounds"; option B, "participant-decided: one committed command ... whose apply
validates, dry-runs and commits in one transaction ... Needs a quest supersession of 'the coordinator persists one immutable decision before COMMIT fanout'
... Cost: 1 round" (`solve/quests/replicated-transaction-decision-and-apply/design-leg-a-v3-2026-10-10.md:90-91,965-978`), after the finding that "the uniform
sealed coordinator-COMMIT-before-fanout promise conflicts with 1PC apply-time conflict refusal" (same quest, `log.ndjson:4`). **D is that option B.** The
mechanism differs from the retired code (a replicated command, not a COMMIT without PREPARE), but what was declined is the same: a commit decided by the
participant, selected by participant count beside the general protocol. Under the owner's rule it is a second algorithm. It is also unnecessary: no Scenario A
transaction is single-group (P = 4 or 5), and under C a one-participant write already waits for one round. D would matter only together with co-locating
tables in one group, a change to the partition model (R1 rank 11). Not proposed.

**L, locking reads as leader-memory claims** (required by B, optional for A; PO-3 in 6.2): the row-key claim a staged write already takes, taken at the read;
conflicts stay fail-fast 55P03. Retires the reservation command and its durable tables (`src/partition/partition-locking-read-*.js`).

**Migration, for every step.** The new protocol replaces the old in one change set. In-flight transactions are drained to terminal by the existing release
owner before the full restart ("mixed-version apply is not a supported upgrade contract", `architecture/postgres-wire.md:370-377`; `D/release-census.js:1-2`);
terminal rows of the old shape are inert; a non-terminal old row refuses activation, as the schema enforcement does today. No reader of the old shape remains.

## 4. How comparable systems do it

| System | RO | One-range write | Multi-range write | In leader memory, lost on leader change | Abandoned transactions |
| --- | --- | --- | --- | --- | --- |
| TiDB / TiKV (Percolator; pessimistic by default) | 0: lease read on the leader, read-index otherwise | 1: one-phase commit for transactions that "only affect one Region" | 1 with async commit: answered "before sending the commit message but after receiving success responses for all prewrite messages"; classic 2PC waits for prewrite and the primary's commit | Pessimistic locks: "stored in the memory of the Region leader only", "not persisted to disk or replicated through Raft"; may be lost; statements take them without a round | The primary lock lists the secondaries; a reader that meets a lock checks the primary, then every secondary; a missing one is rolled back "leaving a rollback tombstone"; all present: commit at the largest min_commit_ts |
| CockroachDB | 0: the leaseholder "bypasses Raft" | 1: "1-phase commit fast path" when all writes target one range | 1 with parallel commits: record STAGING beside the intent writes, "from two rounds of consensus down to one"; COMMITTED and intent resolution asynchronous | Under SERIALIZABLE, `FOR UPDATE` locks "provide no guarantee of survivability across lease transfers"; the transaction may fail with 40001 | The record is created lazily; heartbeats; an expired record is aborted by whoever meets its intent; a STAGING record triggers status recovery that checks every in-flight write |
| YugabyteDB | 0 from the tablet leader | 1: single-shard path skips the status tablet | provisional records (one round per statement batch), then one commit write on the status tablet; apply and cleanup asynchronous | none stated | readers ask the status tablet about a provisional record |
| Spanner (from memory, not re-read) | 0 at a snapshot timestamp under leader leases | 1: a single group skips 2PC | prepare on participants in parallel, then the commit record in the coordinator group, which is one of the participants | lock table on the leader | the coordinator group's record |

Sources, read 2026-11-28: docs.cockroachlabs.com/docs/stable/architecture/transaction-layer and .../replication-layer;
tikv.github.io/sig-transaction/design/async-commit/initial-design.html; docs.pingcap.com/tidb/stable/pessimistic-transaction and .../system-variables
(`tidb_enable_async_commit`, `tidb_enable_1pc`); tikv.org/blog/lease-read; docs.yugabyte.com/preview/architecture/transactions/transactional-io-path. Spanner:
Corbett et al., OSDI 2012.

| Idea | Does Lagrange have the precondition? | What is missing |
| --- | --- | --- |
| Statements cost no round (in-memory locks, buffered or pipelined writes) | Yes for writes: staged on the leader, nothing in consensus (`PT/staging.js:1-22`); session discarded on leader change [V] | Locking reads are replicated per row; the coordinator writes 1 + 2P rounds before COMMIT |
| Lazy transaction record | No: BEGIN inserts; a trigger pins the first row's shape (`D/schema-enforcement.js:29-47`) | Row created at COMMIT; trigger version |
| One commit record | No: three coordinator tables in three groups, 5 + 2P commit-time writes | Design A |
| Second phase after the answer | No: the answer waits for apply and settlement (`D/decision-protocol.js:469-511`) | Reader waits on PREPARED keys; today readers ignore them |
| Implicit commit (async commit, parallel commits) | Partly: outcome read on any replica (`PT/request.js:592-600`); tombstone for a never-prepared participant (`PT/apply.js:615-646`); deterministic decision bytes (`PT/bytes.js:240-252`) | Manifest in each PREPARE; tombstone-only-if-absent; a resolver that starts from a participant; reader wait |
| One-phase commit for one range | Retired by decision (section 3, D) | Nothing in Scenario A is single-group |
| Lock or record resolution by whoever is blocked; heartbeat or TTL | No: only the coordinator-side sweep over cached rows, after a 60 s deadline | A commit deadline of seconds in the PREPARE; participant-initiated resolution |
| Lease reads | Reads already cost no round, without a lease proof (1.3) | Nothing to gain in rounds; a lease or read-index would be a safety repair, not a speedup |

## 5. Latency model and verdict

### 5.1 Inputs

T(kind) = S * c + R * r. c includes the client round trip, the coordinator's work and one leader hop; first-touch participant BEGIN hops (P + Q, about a
network round trip each) are ignored. S counted from `test/distributed/harness/oltp-baseline-transaction-executor.js:140-363` [V]: new_order 4L + 6 = **46**
at the mean L = 10 (`test/distributed/harness/oltp-baseline-workload.js:7-8`); payment **6**; delivery 2 + 7 per delivered district, **16** with the smoke
profile's two districts [I: the reference runs' district count was not re-read]; order_status **4**; stock_level **4**. Targets (3 x TiDB): 288 / 57 / 147 /
27 / 45 ms; mix 180 ms with weights 52 / 35 / 5 / 3 / 5 %.

Calibration on today's one-host numbers [I]: solving new_order and payment together gives r = 55 ms, c = 9 ms (baseline: 46c + 19r = 1468, 6c + 17r = 988) and
r = 63 ms, c = 4.5 ms (stage 0: 46c + 14r = 1085, 6c + 13r = 842). r = 60, c = 5 reproduces new_order and payment within 7 % and the read-only kinds within 25
%; it over-predicts the baseline's delivery (1100 against 730), probably because a delivery that finds no order writes nothing. So "77 ms per round"
overstates r by the statements it contains, and **c on one lab host is already at the edge of what the target allows**. The reference systems on the same GCP
class: TiDB about 2 ms per call (96/46, 9/4) and PostgreSQL about 0.8 ms; their commit costs about 3-9 ms, which bounds what a round can cost there. [I]

### 5.2 Mix-weighted latency (ms) and the kinds that miss their target

N = new_order, P = payment, D = delivery, O = order_status, S = stock_level; "OK" = every kind within 3 x TiDB. At c = 10 the statements alone cost 460 ms
for new_order and 40 ms for order_status, so no design passes.

| Design (rounds per write) | c | r = 3 | r = 5 | r = 10 | r = 20 | r = 77 |
| --- | --- | --- | --- | --- | --- | --- |
| Today (9 + 2P; RO 3) | 1 | 78 OK | 112 x P | 196 x PDO | 366 x all | 1330 x all |
| | 3 | 132 x P | 166 x P | 251 x NPDO | 420 x all | 1384 x all |
| Stage 0 (9 + P; RO 3) | 1 | 65 OK | 91 x P | 154 x PO | 282 x all | 1007 x all |
| | 3 | 120 OK | 145 x P | 209 x PDO | 336 x all | 1061 x all |
| A0 (6 + P; RO 1) | 1 | 57 OK | 76 OK | 125 x P | 223 x PD | 782 x all |
| | 3 | 111 OK | 130 x P | 179 x PD | 277 x NPDO | 836 x all |
| A (4) | 1 | 38 OK | 46 OK | 64 OK | 101 x P | 311 x NPD |
| | 3 | 92 OK | 100 OK | 118 x P | 155 x P | 365 x NPD |
| B (3) | 1 | 35 OK | 41 OK | 55 OK | 82 x P | 240 x PD |
| | 3 | 90 OK | 95 OK | 109 OK | 137 x P | 294 x NPD |
| B' (2) | 1 | 33 OK | 36 OK | 46 OK | 64 OK | 169 x PD |
| | 3 | 87 OK | 91 OK | 100 OK | 118 x P | 223 x NPD |
| C (1) | 1 | 30 OK | 32 OK | 36 OK | 46 OK | 98 x P |
| | 3 | 84 OK | 86 OK | 91 OK | 100 OK | 152 x P |
| every design | 10 | x NPDO | x NPDO | x NPDO | x NPDO | x NPDO |

### 5.3 Largest r and c that still meet every per-kind target

| Design | max r at c = 1 | at c = 3 | at c = 5 | max c at r = 5 | max r for the mix alone (<= 180 ms) at c = 3 |
| --- | --- | --- | --- | --- | --- |
| Today | 3.0 | 2.3 | 1.6 | none | 5.8 |
| Stage 0 | 3.9 | 3.0 | 2.1 | none | 7.7 |
| A0 | 5.1 | 3.9 | 2.7 | 1.2 | 10.1 |
| A | 12.8 | 9.8 | 6.8 | 5.8 | 26.8 |
| B | 17.0 | 13.0 | 9.0 | 5.9 | 35.7 |
| B' | 25.5 | 19.5 | 13.5 | 6.0 | 53.6 |
| C | 51.0 | 39.0 | 27.0 | 6.2 | 107 |

Payment binds r in every row (6 calls, 57 ms); new_order binds c (46 calls). With zero rounds: c <= 6.3 (new_order), 6.8 (order_status).

### 5.4 Statements

- **Reachable with the product's own protocol trimmed (A)** if r <= 9.8 ms and c <= 3 ms on the target substrate, or r <= 12.8 at c = 1. A0, which reverses
  nothing, needs r <= 3.9; with PO-1 alone the bound is 6.5 (section 6).
- **Only with B, B' or C** if a round ends between 10 and 39 ms (c = 3): B to 13, B' to 19.5, C to 39.
- **Not reachable by any protocol** if r > 51 ms or c > 6.3 ms. Then the round or the statement path must be repaired.
- On the mix criterion alone the bounds are looser (last column): at r = 5, c = 3 even today's protocol is at 2.8 x, and at today's r design C is at 2.5 x.
  The per-kind criterion is the binding one because payment is 35 % of the mix and short.
- With `FOR UPDATE` honoured and the reservation still replicated: A at r = 5, c = 3 gives new_order 213 ms (inside) and delivery 188 ms (outside 147);
  delivery passes only if all rows of one locking statement share one proposal (98 ms) and r stays below about 10. With L, locking reads add nothing.

### 5.5 What stays out of reach, and why

- **One client round trip per statement.** new_order is 46 of them in every system; TiDB spends about 2 ms on each. Lagrange cannot be an order of magnitude
  better than c, and at c = 3 statements are 87 % of new_order under A.
- **A statement that reads the transaction's own uncommitted writes on another partition** costs a leader hop and a replay of the session's staged operations
  in a rolled-back SQLite transaction (`PT/staging.js:1-22`); it needs no round, but its cost grows with the operations already staged on that partition (ten
  stock updates in new_order). Unmeasured.
- **Contention on the district row (new_order) and the warehouse row (payment).** A conflicting transaction waits for the holder or aborts in every system.
  Fewer rounds shorten the hold (first write to decision apply); they do not remove it. The wasted wait R1 describes (wait, then abort because the read moved)
  is removed only by taking the claim at the read (L) and letting the contender queue, which the sealed fail-fast policy forbids today.
- **A fan-out round is not one round's cost when several leaders share a node** [I]: each group has its own SQLite database and each proposal its own synced
  commit on one event loop, so P parallel PREPAREs on one node are P commits in sequence. The model counts them as one r. This is the one way D-style
  co-location would still pay.

## 6. Roadmap: what is built now, and what must first be proved

Owner direction of 2026-11-28 (relayed by the lead after the interim table): stages that reverse no sealed constraint and no owner decision are implemented
now; a sealed constraint is reversed only after research proves the replacement works. So there are two tracks: stages 0-4 are built in order; the proof
obligations PO-1..PO-4 (6.2) are worked in parallel and each unlocks one of stages 5-8. Rounds are new_order / payment / delivery / read-only; predictions are
new_order / payment / delivery / order_status / mix in ms at the one-host calibration (r = 60, c = 5) and at r = 5, c = 3.

| Stage | Change | Reverses | Rounds | r = 60, c = 5 | r = 5, c = 3 |
| --- | --- | --- | --- | --- | --- |
| main | | | 19 / 17 / 17 / 3 | 1370 / 1050 / 1100 / 200 / mix 1151 (measured 1468 / 988 / 730 / 163 / 1164) | 233 / 103 / 133 / 27 / mix 166 |
| 0 | No ACTIVE participant row (built) | **Nothing.** | 14 / 13 / 13 / 3 | measured 1085 / 842 / 808 / 198 / mix 917 | 208 / 83 / 113 / 27 / mix 145 |
| 1 | A COMMIT with zero durable participants is answered when its read sessions are released; its freeze and decision writes follow as an owned settlement | **Nothing** [I: no seal found that orders this answer after its writes]: the same two writes, and nothing exists that could commit (`D/decision.js:168-170`). | 14 / 13 / 13 / 1 | 1070 / 810 / 860 / 80 / mix 889 | 208 / 83 / 113 / 17 / mix 144 |
| 2 | The decision write is retried to a known outcome; then status PREPARED is dropped; COMMITTED rows and status are written after the answer, owned and bounded | **Nothing sealed**: no constraint of the four transaction quests, the two epics or `architecture/contracts/` requires either write before the answer [V by search of those files]. It supersedes pinned counts in `test/query/tx-metadata-pgwire-and-result-representation.test.js:323-333,385-392`, as stage 0 did, and meets the lead's condition (`reports/td-design-review.md:135-143`). | 11 / 10 / 10 / 1 | 890 / 630 / 680 / 80 / mix 724 | 193 / 68 / 98 / 17 / mix 130 |
| 3 | BEGIN answers after the local can-persist check; its insert must be durable before the first participant request | **Nothing** [I, to be confirmed by the TX1 owner]: the row still precedes all participant work (`OD:38`) and an engine that cannot persist still refuses BEGIN (`OD:43`). | same count; the first round overlaps the client's turn | about -5 per transaction | up to -5 per transaction |
| 4 | All rows of one locking statement in one reservation proposal | **Nothing**: still replicated, per row, fail-fast. | once `FOR UPDATE` is sent: delivery +3 per district, not +(2 + L) | not in today's numbers | not in today's numbers |
| 5 | PO-1: the manifest is written once, at COMMIT, before any PREPARE | the per-statement compare-and-set | 6 / 6 / 6 / 1 | 590 / 390 / 440 / 80 / mix 472 | **168 / 48 / 78 / 17 / mix 109: every kind inside 3 x** |
| 6 | PO-2: PREPARE evidence travels only in the decision record | evidence rows before the decision | 5 / 5 / 5 / 1 | 530 / 330 / 380 / 80 / mix 417 | 163 / 43 / 73 / 17 / mix 105 |
| 7 | PO-3: a locking read is a leader-memory claim (design L) | the replicated reservation | removes +(1 + L) from new_order and the rest of delivery's surcharge | not in today's numbers | not in today's numbers |
| 8 | PO-4: the coordinator row is created at COMMIT (completes design A) | the BEGIN insert and its trigger | 4 / 4 / 4 / 0 | 470 / 270 / 320 / 20 / mix 357 | 158 / 38 / 68 / 12 / mix 100 |
| 9 | B, then B', then C; only if R2 leaves r above about 10 ms | the meaning of the TX1 decision record | 3, 2, 1 | mix 301, 246, 191 | mix 95, 91, 86 |

**Where the no-reversal track ends**: 6 + P rounds per write and 1 per read-only transaction. At c = 3 that meets every per-kind target only for r <= 3.9 ms
(payment: 18 + 10 r <= 57). PO-1 raises the bound to 6.5 ms, PO-2 to 7.8, PO-4 to 9.8. **Rank of the proof work by gain**: PO-1 (4 or 5 rounds per write, 40-45 %
of what is left after stage 2); PO-3 (11 rounds of new_order and 12 per delivered district, but only once the adapter sends `FOR UPDATE`; required for a
like-for-like claim); PO-2 (1 round); PO-4 (1 round, mostly hidden by stage 3). Stage 9 needs its own model first (6.1, level 3) and is a decision for after
R2. Proof for stages 1-4, one line each: (1) crash between answer and settlement leaves an OPEN row with no participant; the sweep closes it after its
deadline and nothing is undone; (2) a fault of `sql_transactions-p1` at the decision write ends in a definite answer without the 60 s wait (review S2, S3); a
crash between answer and settlement is completed by the sweep with no second apply; settlement exerts backpressure (R12, R13); (3) an insert that fails after
BEGIN answered fails the first statement, typed, before any participant request; (4) a conflict on one row of the batch acquires none.

### 6.1 What counts as proof, with what the repository has

- **Level 1, an executable witness per cell, on the real participant and the real recovery code.** Exists: controllable replicas running the production
  participant (`test/test-helpers/participant-transaction-fixture.js`), the coordinator fixtures
  (`test/test-helpers/transaction-coordinator-group-fixture.js`, `transaction-recovery-rows-fixture.js`), a gateway on a real SQLite database with the
  production schemas and SQL (`test/test-helpers/transaction-persistence-gateway.js:1-16`; its stated limit: one local database, not the replicated system
  partition), a participant leader change by `discardParticipantSessions` (`test/query/scenario-a-transaction-coordination-fast-path.test.js:553-641`), the
  stage-0 quest's answer-by-answer scenarios with a real participant (`reports/lead-rulings.md:1369`), and three real replicas
  (`test/raft/raft-rs-backend/transaction-leg-a-three-replica.test.js`). Not acceptable for any cell that involves a session:
  `test/test-helpers/participant-protocol-double.js`, which only answers success (design review, finding 6).
- **Level 2, enumeration of interleavings.** Exists: fast-check properties of the coordinator
  (`test/query/distributed-transaction-coordinator.property.test.js:96-102,257-263`: decision persistence precedes delivery; a prepare failure rolls back
  all), which vary ids and failure choices but **not** crash points or message order; participant properties 12, 13, 15
  (`test/partition/partition-transaction.property.test.js:106,212,257`); and one hand-written bounded explorer that walks all 48 committed-order schedules of
  a lock against a write (`test/query/locking-read-authoritative-test-support.js:968-990`). **There is no transaction simulator and no deterministic scheduler
  over coordinator, participants and sweep** [V: `test/simulation/` is formation only; `architecture/models/alloy/core-system-logic.als` has no transaction].
  To build: a crash-point enumerator on the level-1 fixtures. The gateway's mutation log and the participant transport are the only two seams the coordinator
  awaits, so one harness can stop after every awaited step and apply each fault of {coordinator lost, answer lost, message delivered late, participant leader
  changed, a second engine sweeps before the deadline, after the deadline}, run recovery to quiescence and check the invariants. About (10 + 2P) steps x 6
  faults x P in {1, 2}: under 200 in-process runs.
- **Level 3, an explicit-state model checked exhaustively by a script.** State: record {absent, OPEN(set), FROZEN(set), decided}; per participant {absent,
  session, PREPARED, COMMITTED, tombstone, REFUSED}; the coordinator's volatile phase and set; the bag of messages in flight; the client's answer. Actions:
  admit, send, deliver, lose, duplicate, apply, coordinator crash, leader change (drops sessions), sweep before and after the deadline, a lost write answer.
  Invariants: (I1) atomicity: no participant COMMITTED unless the decision is COMMIT, and never one COMMITTED beside one rolled back; (I2) a participant that
  lost its session never commits and a COMMITTED participant applied exactly what it PREPARED; (I3) no stuck reservation: from every reachable state the sweep
  actions alone reach all-terminal; (I4) every abandoned transaction is resolved; (I5) the client told COMMIT implies COMMIT, told abort implies never COMMIT.
  One transaction, one contender, P = 2 is some thousands of states: a breadth-first search in Node.
- **Judgement.** PO-2 and PO-4 remove a branch and leave insert-once arbitration untouched: level 1 on every cell is enough. PO-1's argument is a universal
  one ("no PREPARE before the frozen manifest, whatever arrives late"), which is what its sealing review asked to see ("prove late QUERY against actual
  participant serialization/PREPARE/terminal fences for both COMMIT and ROLLBACK schedules"): level 1 plus the level-2 enumerator; level 3 is cheap and worth
  adding because stage 9 needs the same model. PO-3: level 1, the existing explorer extended by a leader-change action, and the public two-session journey its
  quest requires. Stage 9: level 3 before any code.

### 6.2 Proof obligations

In each table "=" means the same outcome and **D** a cell where sealed mechanism and replacement differ.

**PO-1. The participant set is durable before every participant request.** Sealed text: "Participant-set CAS writes still execute whenever the participant set
changes or freezes" (`solve/quests/scenario-a-deep-stack-throughput-and-latency/quest.json:15-16`); "The participant-set compare-and-set in sql_transactions
remains an authority fence" (`solve/quests/scenario-a-transaction-coordination-fast-path/quest.json:15-16`); `architecture/postgres-wire.md:320-323`. *Why
(2026-10-11)*: "Independent R2-D/E start from an old ACTIVE/OPEN/count-0 cache row, while the authoritative row already holds COMMIT for one participant.
Recovery performs no authoritative read, sends an empty unbound rollback, reports resumed, and overwrites the durable status/set/count ... A later restart
then omits the still-owed COMMIT"; the schema had "no complete admitted participant set"; remedy: "CAS its union into the row BEFORE any new participant BEGIN
or any QUERY" (`solve/quests/replicated-transaction-decision-and-apply/design-query-recovery-set-2026-10-11.md:19-33,55-56`). Red before:
`test/query/transaction-review-adversarial.test.js:121,141`. *Replacement*: admission is recorded in the coordinator's memory under the session FIFO; COMMIT
writes the whole set and FROZEN in one guarded write; **no PREPARE is sent before that write is durable**. Recovery still reads the authoritative row first.
*Gain*: P rounds per write.

| Cell | Facts when it happens | Sealed: who resolves, outcome | Replacement: who resolves, outcome | |
| --- | --- | --- | --- | --- |
| a. Coordinator lost after admitting X, before COMMIT | sealed: row OPEN naming X; replacement: row OPEN `[]`; both: a session at X | sweep after the deadline: freeze, ROLLBACK, tombstone at X | sweep closes the empty set; X's session ends at the hold sweep or a leader change; no tombstone | **D**: correct because no PREPARE for X was ever sent (none precedes a freeze naming X) and a session cannot commit by itself; client: lost connection in both |
| b. Recovery starts from a stale cached row (the original defect) | authoritative row FROZEN, naming X, decided | reads the authoritative row, restores X, drives the decision | the same: every decided or PREPARE-able transaction has its full set durable | = (R2-D, R2-E stay green) |
| c. Coordinator lost after the freeze, before or during PREPARE | FROZEN row naming all; some PREPARED rows | sweep after the deadline: ROLLBACK, bound to all, tombstones | the same | = |
| d. A statement's request arrives after the freeze | X was admitted before dispatch (durably / in memory) and the freeze wrote that set | participant fences: PREPARING, SEALED or TERMINAL (`PT/request.js:643-656`) | the same fences; the frozen set contains every participant this coordinator ever dispatched to | = |
| e. A second engine sweeps an expired transaction whose coordinator is alive | row OPEN | freezes the durable set, ROLLBACK with tombstones; the live append CAS fails | freezes `[]`, ROLLBACK; the live freeze fails, so it sends no PREPARE and discards its sessions | **D**: sessions end by the live coordinator or by expiry, not by tombstone |
| f. The answer to the set write is lost | one write per table / one at COMMIT | exact read-back, else refuse (`PM:535-542`) | the same, once | = |
| g. X took a durable obligation before COMMIT (today: a replicated reservation) | reservation row at X | named in the manifest, released by recovery | not named | **D, unsafe**: such a participant keeps its durable admission before the obligation until PO-3 removes the obligation |

**PO-2. PREPARE evidence rows before the decision.** Sealed text: "PREPARED participant rows with prepared_digest, prepare_index, and prepare_term are durably
persisted before recording a COMMIT decision" (deep-stack `quest.json:15-16`); "insert-once decision recording after all participant PREPARE
digests/coordinates are durably retained" (fast-path `quest.json:19-20`); owner decision "Retain exact PREPARE digest/index/term before deciding" (`OD:40`).
*Why (2026-10-10, -11)*: seam item E, falsifier "S6 (red): no retained fields"
(`solve/quests/replicated-transaction-decision-and-apply/seam-2026-10-10.md:343-349`; witness `test/query/partition-transaction-seam-falsifiers.test.js:439`),
so that a decision is never built from values no durable record can reproduce, and "An undecided FROZEN row does not manufacture a fresh COMMIT from missing
... evidence" (`design-query-recovery-set-2026-10-11.md:90-95`). *Replacement*: the digests are durable in the decision text itself, written insert-once
(`D/decision.js:57-65`); a recovering coordinator never chooses COMMIT for an undecided row. *Gain*: 1 round.

| Cell | Facts | Sealed | Replacement | |
| --- | --- | --- | --- | --- |
| a. Coordinator lost after every PREPARE, before the decision | PREPARED rows at participants; evidence rows complete or not | complete: recovery records COMMIT; else ROLLBACK after the deadline | ROLLBACK after the deadline | **D**: an unanswered COMMIT rolls back where it could have committed; legal for an unknown outcome (`docs/current-capabilities-and-limitations.md:198`); the reservations are held to the deadline in both |
| b. Coordinator lost after the decision | decision text with digests | re-drive binds each participant from the record (`D/decision.js:99-110`) | the same | = |
| c. A second engine acts between PREPARE and decision | undecided FROZEN row | may insert the same COMMIT bytes, or ROLLBACK after the deadline | only ROLLBACK after the deadline; the live COMMIT insert then loses and follows | **D** in who can win; one decision either way (insert-once) |
| d. Decision write unknown, coordinator lost | row decided or not | read: follow; absent: as a | read: follow; absent: as a | = / as a |

**PO-3. A locking read is a replicated, transaction-owned reservation.** Sealed text: "process-local bookkeeping cannot establish success"
(`solve/quests/locking-read-authoritative-reservations/quest.json:5`); "A local mutex ... or per-node cache is not an acceptable authority because it would
not survive routing, failover" and "Reservation lifetime is transaction-owned rather than TTL-owned" (`architecture/postgres-locking-reads.md:51-54,136-138`).
*Why (review 2026-11-12, red 2026-11-22)*: the lock was a map inside one SQL engine process: "Witness 3 failed 'Expected SQLSTATE 55P03 for COMMIT, but it
succeeded'" and "replica divergence via process-local RESERVATIONS" (same quest, `log.ndjson:5,3`). *Replacement*: the claim is taken in the **partition
leader's** session, the structure every staged write of that partition is checked against (`PT/session.js:237-253`), in the same synchronous turn as the read;
the row is in the read set that every replica validates when PREPARE applies (`PT/apply.js:332-355`). It is not an engine-local map: every write of the
partition passes its leader. *Gain*: 1 round per locked row.

| Cell | Facts | Sealed | Replacement | |
| --- | --- | --- | --- | --- |
| a. W writes x from another node while T holds it | T's claim on the leader | W refused 55P03 | W's staged or direct write meets the claim: 55P03 | = (Witness 3 must stay green) |
| b. The partition's leader changes while T holds x | sealed: reservation replicated; replacement: claim and T's session lost | W refused; T commits | W may commit; T's next request or PREPARE answers NOT_ACTIVE: T aborts, retryable | **D**: the holder aborts instead of the contender; never both commit (I2). This is CockroachDB's SERIALIZABLE default |
| c. W's PREPARE and T's PREPARE race across the change | log order at the participant | reservation check at apply | read-set and reservation check at apply, on every replica | = |
| d. T locks x and never writes it | T is a participant with no operation | released at T's decision | T's zero-operation PREPARE validates the read of x; a lost session aborts T | = |
| e. T's coordinator is lost | sealed: durable reservation; replacement: session | recovery rolls back at the deadline, releasing | the hold sweep ends the session (it skips reserved sessions today, `PT/session.js:751-753`) | **D**: release by the participant's timer; safe because T cannot PREPARE without the session |
| f. W's unscoped write depends on x (Witness 3d) | T's claim | 55P03 at COMMIT | an unscoped write conflicts with any claim at staging [I: needs its witness] | = |

**PO-4. The row is inserted at BEGIN.** Sealed text: "insert its initial sql_transactions row once ... before participant fanout" (`OD:38`);
`architecture/postgres-wire.md:315-317`; the trigger (`D/schema-enforcement.js:29-47`). *Why (2026-10-10)*: "transactionId collides across the three SQL
engines per node (sequence starts at 0 each)", answered by "128-bit random transactionId made unique by the insert-once sql_transactions write before fanout"
(TX1 quest `log.ndjson:13,14`), and seam S4b, red as "BEGIN succeeds silently" on an engine that cannot persist (`seam-2026-10-10.md:325-330,458`).
*Replacement*: BEGIN keeps the can-persist refusal; the row is inserted at COMMIT, before any PREPARE; until then the id names only volatile sessions. *Gain*:
1 round per transaction, most of it already hidden by stage 3. Cells: (a) two live transactions mint one id (probability 2^-128): sealed re-mints at BEGIN;
replacement refuses the second by identity at a shared participant (`PT/request.js:208-211`) or by the primary key at its COMMIT insert: **D**, an abort
instead of a re-mint, never two decisions under one id; (b) coordinator lost before COMMIT: sealed leaves an OPEN row for the sweep, replacement leaves
nothing durable: **D**, nothing to resolve; (c) engine cannot persist: = ; (d) everything after the insert: =.

**Stage 9 (B, B', C)** would reverse the meaning of "the coordinator persists one immutable decision before COMMIT fanout"
(`solve/quests/replicated-transaction-decision-and-apply/quest.json:6`) and add a recovery entry at the participant against "no duplicate ... transaction
algorithm, ledger or recovery path" (`solve/quests/tx1-single-path-alpha/quest.json:27`). Its obligation is the level-3 model with a resolver and a reader in
it; it is not written out here because R2 decides whether it is needed at all.

## 7. What could not be determined

1. **r and c separately, on GCP.** Experiment: R2's anatomy plus one statement-only measurement (a transaction of N plain reads, and N staged writes on one
   partition, no COMMIT) to get c and its growth with staged operations.
2. **Whether a coordinator-table round costs what a workload-partition round costs.** Coordinator rows carry CDC obligations and every engine rescans its
   cached `sql_transactions` rows each second with no retention (`reports/td-design-review.md:127-128`). Measure r by group and against table size.
3. **The cost of a fan-out round with co-located leaders** (5.5). Measure PREPARE fan-out time against P with all leaders on one node and spread over three.
4. **Every read path that would have to honour a PREPARED key** (B', C): hedged, follower and local reads were not censused.
5. **Whether the trigger can change through its "fixed committed owner"** (`D/schema-enforcement.js:23-24,130-134`) with no more than the release drain.
6. **Global-index participants**: whether they take a durable obligation before PREPARE (R1 says they must be recorded first); not traced.
7. **The district count and the `FOR UPDATE` handling of the TiDB and PostgreSQL reference runs** (S for delivery; whether the 3 x comparison is like for
   like).

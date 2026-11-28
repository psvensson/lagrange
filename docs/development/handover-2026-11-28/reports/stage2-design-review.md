# Track 1 (stages 1, 2a, 2b, 2c) design review: independent, adversarial, 2026-11-28

Reviewed: `reports/stage2-design.md` (sha256 `f584eee6...`) with `reports/stage2-interim.md`. Code read in
`/mnt/data/peter/projects/.worktrees/oltp-tx-progress-writes-20261128` (`e30b927da` + the uncommitted ACTIVE-row removal = the starting
tree) and telemetry in `.../oltp-telemetry-export-20261128` (`86d4d392b`, "TEL/"). No repository file changed. Probes and their outputs:
`/tmp/claude-1000/review-track1/` (scratch; copy if they are to be kept). Prefixes as in the design: `D/x`, `PM`, `DW`, `PT/x`, `RW`, `WI`,
`OD`, `SEAM`. [V] read in code or measured by a probe on the starting tree; [I] inferred.

## 0. Verdict

| Stage | Verdict | Why, in one line |
| --- | --- | --- |
| 1 read-only COMMIT answered at release | **approve-with-conditions** | No data effect found. But the "read-only" fact is not defined, the row of such a transaction stops being an outcome record (both directions, also without a crash), and the stage introduces the settlement owner whose bound is not yet sound (see 2c). |
| 2a decision driven to a known outcome | **approve-with-conditions** | Insert-once plus an authoritative read-back keeps every answer tied to the durable decision. The attempt's success test, the retry classification, the named-identity lifetime, the resolver census and one crash-table cell are wrong or missing. |
| 2b no `status = PREPARED` | **approve-with-conditions** (after 2a) | No reader decides on it; my probe shows today's write is itself a source of a false "nothing committed" answer, which 2a + 2b remove. Dead branch and vocabulary must go with it. |
| 2c settlement after the answer | **approve-with-conditions** | The answer point is correct (decision durable, every participant applied). The per-session bound is under-specified in a way that either deadlocks with recovery or silently drops backpressure, and one agreed-seam sentence is contradicted literally. |

Nothing found that tells a client COMMIT while participants roll back (or the reverse) on a path the design ADDS. One scenario of that
class exists today, survives the design, and is denied by the design's table (finding F1). Blocking = must be resolved before
implementation of the stage named.

## 1. What I executed (single in-process files through `tools/light.sh`, starting tree, real engine + recovery, SQLite gateway double, ledger participant)

| Probe | Result |
| --- | --- |
| `probe-ro` RO-a read-only COMMIT, no fault | answered success; row `COMMITTED / FROZEN / COMMIT`. |
| RO-b freeze refused | COMMIT fails `commitPointReached:false`; row stays `ACTIVE / OPEN`; same-node sweep before the deadline: held ("decision could not be established"); past the deadline another engine records **ROLLBACK / ROLLED_BACK**. |
| RO-c decision refused | `TRANSACTION_DECISION_IN_DOUBT`; row `ACTIVE / FROZEN / undecided`; past the deadline another engine records **COMMIT / COMMITTED**; the same-node sweep then takes the ROLLBACK path and is answered "COMMIT is already decided". |
| `probe-misc` M1 lost enlistment (manifest names p1, in-memory registry emptied), then COMMIT | today refused `TRANSACTION_RECOVERY_INCOMPLETE` by the freeze's manifest-vs-registry check; `tx.participants.size === 0` is true at that moment; the staged write stays ACTIVE at the participant. |
| M2 decision write answered `{success:true}` with no row count and NOT applied | **COMMIT answered success, both participants COMMITTED, durable `decision` NULL** (row status COMMITTED). |
| M3 a second engine recovers (deadline not passed) while the coordinator is held at its first COMMITTED row write | it re-drives at once: 2 COMMIT deliveries, 4 metadata writes, row and participant rows terminal; the coordinator then finishes; one COMMIT per participant in the ledger, no violation. |
| M4 five ended transactions | `transactionsBySession` 0, `workflowsById` 5 (confirms the design's 0.4). |
| `probe-s4b` S4b / S4c: second PREPARED evidence row APPLIES, its answer is lost (failure result / throw); coordinator then lost | client told `success:false, commitPointReached:false` (PG-wire: "; no changes were committed", `src/runtime/pgwire-transaction-outcome.js:9-16,69`); rows: FROZEN, undecided, both evidence rows with digest; past the deadline another engine records **COMMIT**, both participants COMMITTED. |
| `probe-s2loss` S2 as today (PREPARED status write refused, not applied), coordinator lost before a ROLLBACK is recorded | client told `commitPointReached:false`; another engine records **COMMIT**. |
| `probe-classify` retry owner: `timeoutMs` 0 -> 1 attempt; 1 -> 2; **-1, -5000, Infinity, NaN, undefined -> 34 attempts over 30 000 ms** (the default) | `RW:140-143`. |
| same, `isRetryableControlPlaneError` | in-doubt result, typed `TRANSACTION_DECISION_RECORDED`, `..._PERSISTENCE_UNAVAILABLE`: not retryable. **Retryable**: a terminal typed error as `cause` of a "Connection to node" error; typed `TRANSACTION_DECISION_RECORDED` whose cause says "socket closed"; the word "enclosed"; the coordinator's own answers `DISTRIBUTED_PARTICIPANT_FAILURE` and "No active transaction to commit" (both are fragments, `control-plane-error-classification.js:24-38`); any object with `deferRetry:true`. A linked `CDC SHUT_DOWN` wins as terminal. An executor that resolves `undefined` is returned as accepted after 1 attempt (`RW:165-167`). |

Not executed: anything on the real participant, the production gateway (`runControlPlaneWrite`), three replicas, or the lab.

## 2. Every scenario found in which a client is told one outcome while the durable outcome is the other

| # | Scenario | Today | After the design | Evidence |
| --- | --- | --- | --- | --- |
| F1 | A COMMIT fails after the freeze and before any decision is attempted (an evidence-row write whose answer is lost; today also a fault on the PREPARED status write): the client is told `commitPointReached:false` = "no changes were committed". If no ROLLBACK decision is then recorded before the deadline (coordinator lost, or, inferred, the session idle for the rest of the budget and another engine winning the race with the same-node sweep), another engine finds complete evidence and records COMMIT. | exists | **survives** for the evidence-row case; the PREPARED-status instance disappears with 2b. The design's table says "S4 ... = sweep ROLLBACK (never COMMIT)" and section 3 says "now ROLLBACK, consistent with the answer": true only for the same-node resolver and only when the refused write did not apply. | measured S4b, S4c, S2L; the throw path is `DW:359-366` (the persist after the operation is outside the try that records a failed participant, `:344-358`) -> `D/protocol:445-449` -> `D/coordinator:561-567`; resolver rule `D/recovery-authority:211-225` |
| F2 | Read-only COMMIT acknowledged, its freeze does not land (crash OR a settlement failure with no crash): the row is rolled back at the deadline. Mirror, omitted by the design: a read-only ROLLBACK acknowledged, freeze lands, decision does not: recovery records COMMIT (`prepared` is vacuously true for an empty FROZEN set, `D/recovery-authority:211-213`). | not possible (the answer waits) | **by design** (stage 1). No participant, no data effect. | measured RO-b, RO-c |
| F3 | A decision write answered success without a row count is taken as recorded (`PM:484-494` tests only "not OBSERVED_STATE_CHANGED"; the classifier calls a count-less success APPLIED: `control-plane-mutation-outcome-classifier.js:279-280`, `...gateway-mutation-contracts.js:48-66`). If the hidden truth is "0 rows, another resolver recorded the other decision", the coordinator fans out its own. | hole on the double; production reachability unproven | must be closed by the 2a executor (condition A1). Under a named write the production gateway turns a success without a durable commit witness and count into typed UNKNOWN (`control-plane-named-write-outcome.js:29-57`, `WI:388-391`) [V by reading], but the proof plan's gateway double bypasses that layer. | measured M2 |
| F4 | Stage 1 classifying "read-only" by `tx.participants.size === 0`: a transaction whose registry lost its enlistment is answered COMMIT OK with a staged write discarded. | refused by the freeze check `D/participant-set:247-252`, which stage 1 moves after the answer | open: the design never states the classification fact | measured M1; the stage-0 note names that check as "the real lost-enlistment guard" (`solve/quests/transaction-redundant-progress-writes/evidence/design-note.md:228`) |

Checked and found consistent (none found): 2a with the other decision recorded first (COMMIT attempt meets ROLLBACK: answer "not
committed", `D/decision:160-167`, `D/decision-protocol:430-443`; ROLLBACK attempt meets COMMIT: `TRANSACTION_COMMIT_DECIDED`, `:653-665`);
same decision by another resolver (same bytes, digest equal); proposed-unknown then re-sent (guard `decision IS NULL` makes a second apply
0 rows; a retained outcome row replays its count: `partition-committed-statement-outcome.js:346-355`); a stale read (a replica that
believes it leads serves it with no quorum round, R3 1.3): it can hide a recorded decision, never invent one, so it yields "absent" ->
retry or in doubt; late COMMIT after the deadline (PREPARED rows have no time bound: `PT/session.js:769-783` only logs;
`sweepExpiredParticipantSessions :747-767` discards volatile sessions only; transaction budget and hold constant are both 60 000 ms,
`src/control-plane/timeout-budget.js:23,25`); 2c answer point (after `executeParticipantStage` returns no failure, `D/decision-protocol:474-502`;
a participant that refuses a COMMIT at apply answers a refusal and a repeat is `NOT_PREPARED`, never `replayed`: `PT/apply.js:446-458,594-613`,
`PT/request.js:463-499`); double fan-out by another engine (request level `PT/request.js:463-477`, in-flight dedup `:534-538`, apply level
`PT/apply.js:575-606`; measured M3 on the ledger double only).

## 3. Per attack item

**1. Stage 1.** "Read-only" in code is "no AUTHORITATIVE participant": a plain SELECT enlists `VOLATILE_READ` into `tx.readOnlyParticipants`
(`D/participant-set:85-125`), a locking read enlists AUTHORITATIVE and appends to the manifest
(`src/query/sql-query-engine-select-execution.js:71-87`), so a `SELECT ... FOR UPDATE` transaction has `participants.size > 0`, goes
through the full protocol and is NOT in stage 1 [V]. Its replicated reservations are released when the decision applies, before the
answer in 2c as today. Volatile read sessions are never validated at COMMIT [V `D/decision-protocol:453-462`], so COMMIT and ROLLBACK have
the same data effect: I found no data effect. What DOES distinguish the outcomes: (a) the row's `status`/`decision`, readable by SQL
(`test/distributed/scenarios/seven-node-read-write-load-transaction-recovery.js:77` selects them; PG-wire reachability for ordinary
clients not traced [I]); (b) telemetry `outcome` = "the transaction status at its end" (TEL
`src/query/distributed/distributed-transaction-telemetry.js:348-353`); (c) the release census, unaffected (no new status/decision pair).
"No effect either way" must therefore read "no data effect; the row of a zero-participant transaction is not a record of the answered
outcome". The cell is larger than stated: it needs no crash (a settlement failure hands the transaction to the same node's recovery, which
holds an OPEN undecided row until the deadline and then rolls it back: RO-b, `D/recovery-authority:200-216`), and it has the mirror
direction (F2). Misclassification: F4. Pinned texts strained by this stage, for the lead's explicit reading (none is a sealed quest
constraint): `architecture/postgres-wire.md:330-333` ("COMMIT ... freezes the final manifest by exact compare-and-swap ... A rejected
durable transaction or participant mutation fails closed"), `:299-303` ("ambiguous commit is not reported as definite abort/success"),
`architecture/contracts/authority-and-recovery.md:295-299` ("after ... reconstructing from durable facts ... outstanding obligations must
not disappear"): after a crash the obligation "record COMMIT for T" is replaced by "roll T back".

**2. Stage 2a.** Outcomes per attempt, as designed, with what I verified:

| Attempt outcome | Read-back sees | Resolution | Client | Finding |
| --- | --- | --- | --- | --- |
| applied, 1 row | not read | WRITTEN | decision's result | requires a CERTIFIED single row (A1); today a count-less success passes (F3) |
| refused before proposal | absent | retry | result when it lands; in doubt at the deadline | first-attempt refusal releases the named instance (`WI:60-68`): fine |
| proposed, unknown | absent or mine | retry under the same key, or WRITTEN | same | safe by guard + digest even if the outcome row is gone |
| table leadership lost mid-attempt | may be stale-absent | retry | same | no three-replica witness planned for this cell (item 8) |
| coordinator partitioned from the leader | unavailable | retry to the deadline | in doubt | each outer attempt contains the CDC loop's 6 inner deliveries (`src/cdc/cdc-constants.js:27`): about 6 x 34-60 deliveries per in-flight COMMIT per outage, bounded |
| other decision first | other digest | FOLLOW | consistent (section 2) | the design says "only possible past the deadline": resolvers act on THEIR clock (`D/recovery.js:96-97`), so with skew it happens before; harmless, but the table is wrong |
| same decision by another resolver | my digest | WRITTEN | consistent | "same bytes" holds for the recovery sweep only: the release owner records ROLLBACK with null digests for ANY expired undecided FROZEN row, complete evidence or not (`D/release-settlement.js:258-271`); it is missing from the design's resolver census |
| recorded but participants differ | INVALID (`D/decision:187-191`) | not in the design's table | must be fail-closed in doubt | add the row |

The read path is `readDistributedTransactionRow` -> `readAuthoritativeRows`, owner-local preferred with owner RPC fallback (`PM:548-568`),
not the cache; recovery's read fences the row before and after the participant read (`src/query/sql-query-engine-transaction-set-methods.js:43-61`).
The 2026-10-11 stale-cache defect cannot recur through it [V]. Retry vs another node's sweep: both may act past the deadline; insert-once
arbitrates; verified in code, not on replicas. Misclassification: the executor's safety does not depend on it IF every non-certified
attempt is followed by the read (A1). Liveness does: probe shows a typed definite error with a "closed" cause is retried to the deadline,
and a non-finite `timeoutMs` silently becomes 30 s (`getRemainingTransactionBudgetMs` returns `Infinity` for a transaction without a finite
deadline, `D/protocol:306-314`): a default standing in for a bound. Named identity: `heldInstances` is process-wide and bounded at 4096
shared with registration and reservation owners (`WI:77,108,469-471`); a caller-owned name is NOT released by the retry loop (`RW:126-130`);
an unresolved instance is released only by its entry settling or by `releaseControlPlaneWriteIdentity` (`WI:171-183`). The design never says
when the coordinator releases. A transaction resolved through the READ (FOLLOW, or WRITTEN-by-read after an unknown attempt) leaves its
instance held for good: a leak that ends in every new named write of the process being refused.

**3. Stage 2b.** My census of `sql_transactions.status` / transaction-level PREPARED agrees with the design's (src: `PM:157-195`,
`D/decision-protocol:72-75,228-231`, `D/coordinator-constants:32-35`, `D/release-census:44-57`; no reader in `src/admin`, `src/diagnostics`,
docs; scripts: guards only) [V by grep; test list not re-derived file by file: incomplete, the preload simulation owes it]. Is COMMIT
right in S2 after 2b? Yes: the first `sql_transactions` write after the freeze becomes the decision, which is attempted only when
`prepareForDecision` returned COMMIT, i.e. every participant's PREPARE applied and every evidence row write was acknowledged
(`DW:344-366`, `D/coordinator:207-209`). Facts that must be durable for the retry to keep trying COMMIT: (1) the row FROZEN with exactly
this manifest and undecided: checked durably by the write's own guard (`PM:471-478`); (2) each participant PREPARED with the digest in the
decision text: checked by each participant at apply (`PT/apply.js:556-561`), cannot be undone except by a recorded ROLLBACK; (3) the
evidence rows: needed only for ANOTHER resolver to reach the same decision; held in memory as acknowledged, not re-checked. The design
checks none of these again on a re-send and does not need to. The sub-cases "before all PREPAREs are evidence" and "one evidence row
refused" never attempt COMMIT (ROLLBACK is attempted, or the stage throws: F1). And S2 today is not the "prompt, definite rollback" the
first review credited: measured S2L, it is definite only if a ROLLBACK is recorded before the coordinator is lost. With 2a, 2b turns that
false-definite answer into COMMIT or in doubt. After 2b `D/recovery.js:140-149` has no live input (a non-recovered transaction never has
COMMITTING without `tx.decision`, `D/decision-protocol:109-122`) and three census sets keep a status no producer writes.

**4. Stage 2c.** Second transaction of the session: BEGIN and statements proceed (session unbound at the answer); only its
COMMIT/ROLLBACK answer waits. Readers of "decided, not settled": every other engine's sweep re-drives at once (`D/recovery.js:79-98`,
measured M3), including sibling engines of the same process, which see the row with no propagation lag ([I]: three `new SQLQueryEngine`
sites; `hasInFlightExecution` is per coordinator, `DW:444-446`); the release census counts it recoverable. Harmless; its cost is unmeasured.
**The bound is unsound as written.** Recovery re-drives run on the transaction's session lane (`D/recovery.js:392-403`). If the next
COMMIT of that session waits (holding the lane) until the previous transaction is SETTLED, a failed settlement handed to recovery can
never run: deadlock until something else settles it. If it waits only for the settlement EXECUTION to end, a failure hand-off releases
the bound, and "lag degrades latency toward today's, never drops" is false: with `sql_transaction_participants-p1` refusing and
`sql_transactions-p1` healthy, every COMMIT rolls back (evidence rows fail), its ROLLBACK answers OK, its settlement fails into recovery,
the session is free, the client retries: unsettled transactions accumulate at the client's retry rate, each re-driven every second by
every engine. Today the same fault leaves the transaction on its session (`endTransaction` runs only after the rows and the status are written, `D/decision-protocol:576-605`), which is the backpressure.
Also unspecified: what bounds one settlement execution (which timeout), the key of the bound for callers without a client session, the
terminal catch of the detached promise (an unhandled rejection ends the process), `runExclusive` is keyed by "owner key" and JOINS an
in-flight execution rather than queueing (`DW:454-475`). Closed connection: nothing leaks if the slot is cleared by settlement end, not by
session close [I]. Memory: the transaction object, which `workflowsById` keeps forever anyway (M4). Answer point: confirmed, section 2.
Actor missing from the crash table: the release/cutover drain (`D/release-settlement.js`, `D/settlement.js`: a second writer of
freeze/decision/terminal status through a different route, active while mutation admission is paused).

**5. Telemetry and measurement.** TEL finalizes a sample at `endTransaction` with `outcome` = status and `totalMs = finalizedAt - startedAt`
(TEL `...-telemetry.js:348-365,590-613`); a persist span noted after finalization is dropped silently (`:457-459`). The design's "finalize
when both the answer and the settlement are done" makes `totalMs` stop meaning client-visible duration and makes a transaction whose
settlement is handed to recovery produce NO record at all (neither sample nor `completedWithoutSample`): the slow and failing cases vanish
from the distribution. Required meaning: `outcome` = the ANSWERED outcome (COMMIT, ROLLBACK, IN_DOUBT), separate from row status; the
accounting identity ends at the answer; settlement is a typed block `{state: SETTLED | HANDED_TO_RECOVERY | SHUT_DOWN, queuedToStartMs,
runMs}` whose times are absent, not 0, when it did not finish here; the wait of the next COMMIT on the previous settlement is its own
sub-phase (otherwise it lands in `commitUnattributedMs`); PREPARED_STATUS leaves the catalogue with a schema-version change so that an A/B
collector does not reject one arm. Measuring the gain: 2c and stage 1 move work, they do not remove it (proposals 31 -> 30). R2 shows
latency in the saturated regime follows loop work per transaction, not rounds, so the predicted -21 % is an upper bound and a closed-loop
client pays the deferred writes in its next transaction. Report together, interleaved on one host: latency AND throughput at fixed offered
load (open loop) and closed loop; rounds on the answer path by purpose; entries per transaction from commit indexes (expected about -1
plus its propagation, nothing more); leader ELU; settlement lag and waits; 08007 count; and the count of cross-engine re-drives
(`completedWithoutSample` RECOVERED_FROM_ROWS) per arm.

**6. Sealed and pinned texts.** Read: TX1 `quest.json` statement and constraints, OD:21-46, SEAM C-G (`:163-244`), both Scenario A quests,
`tx1-single-path-alpha`, `architecture/postgres-wire.md:288-377`, `docs/current-capabilities-and-limitations.md:196-198`,
`architecture/contracts/authority-and-recovery.md:286-311`. No sealed STATEMENT orders settlement or the read-only decision before the
answer, and none requires the PREPARED status [V]. **One agreed-seam sentence is contradicted literally by 2c**: OD:39 (C, C'): "After
durable COMMIT, timeouts/failures yield an in-doubt answer and forward recovery, never rollback." Today a failed COMMITTED-row or status
write does yield in doubt (the design's own correction iii); 2c answers OK. The sentence's purpose (never roll back) is untouched and its
falsifier S1 concerns a lost participant answer, which 2c keeps. By the owner's rule this needs the seam owner's explicit reading or an
amendment before the cell "failed settlement write -> COMMIT OK" is built; I do not judge it a reversal of the constraint's purpose.
`docs/...limitations.md:198` "incomplete participant settlement remains owned for recovery" speaks of participants applying the decision,
not of coordinator rows: it does not support 2c the way the design quotes it, and does not forbid it. Stage 1: the three pinned sentences
in item 1. `alpha-clean-break` / rule 2 against keeping PREPARED "in the durable-row reader vocabulary" (design question 4): see B2.

**7. Missing.** Crash points and actors: F1's cell; F2's mirror; settlement failure without a crash; release drain; sibling engines;
clock skew between resolvers; coordinator shutdown with a detached settlement; the INVALID read state. Upgrade: rows of the previous build
(PREPARED status, old-style pending settlement) all enter through `recoveryDiscovered` and the authority read, which restores FROZEN as
PREPARING whatever the label (`D/recovery.js:135`, `D/recovery-authority:159-161`) [V]: no outcome depends on the old label; the supported
contract drains first. Interaction with stage 0: the removed `enlistedParticipantCount` guard leaves the freeze check as the only
lost-enlistment guard, which is what F4 is about. Interaction with lever 1 (no cache propagation of the two tables): the sweep's ONLY
discovery is the cache (`src/query/sql-query-engine-transaction-recovery-methods.js:132-200`). Stage 1 and 2c make "answered, then the
coordinator dies" a normal cell whose completion relies on another engine discovering the row; without propagation such rows are never
settled and (stage 1) never closed. Lever 1 must supply discovery from the durable owner before, or with, its removal. Nothing in this
design needs another node to see a row for SAFETY.

**8. Proof plan.** Differing cells without an adequate witness: (i) K3/S3 "table leadership lost -> COMMIT when a leader returns" is
planned only on the SQLite double with a refusal stub; the real mechanics (old-term entry truncated or committed late, outcome-row replay,
named instance) are exactly what the double lacks: needs a three-replica witness (leader of `sql_transactions-p1` stopped or transferred
mid-decision; exactly one decision; COMMIT answered). (ii) Every 2a witness must run through the production `submitMutation` ->
`runControlPlaneWrite`, or the named identity is unproven; the double implements `submitMutation` itself
(`test/test-helpers/transaction-persistence-gateway.js:105-120`). (iii) R2g, R2h, R2i say "ledger" in places: K5 and the replay must be on
the real participant (`onRealParticipant`). Witnesses that would have caught my findings, each red on the base for the named reason or a
kept behaviour: F1 -> S4b/S4c/S2L shapes: "nothing committed" is never answered without a recorded ROLLBACK; F2 -> RO-b and RO-c pinned
with their recorded outcomes; F3 -> a count-less or witness-less success is not WRITTEN; F4 -> M1 stays refused, never answered OK;
identity leak -> held instances return to their prior count after each outcome class, including "resolved by another engine while my
attempt is unknown"; bound -> T1 settlement fails, T2 of the same session commits, sweep runs: no deadlock and the backlog is bounded,
and the participants-table-refusing storm; non-finite deadline -> refused, not 30 s; release drain racing a decision retry and an
unsettled row (`runReleaseSettlementScenario` exists); a sibling engine sweeping during settlement on the real participant.

## 4. Conditions

Before implementation:
- **S1-1 (stage 1, blocking).** Define read-only as the freeze's local precondition evaluated before the release and the answer: manifest
  text is `[]`, equals the registry, set OPEN, no decision, no attempted decision, not `recoveryDiscovered`; a mismatch is today's typed
  refusal. Witness M1.
- **S1-2 (stage 1, blocking).** Restate the RO cell as measured (no crash needed; both directions), list its observers, and obtain the
  lead's reading of the three pinned sentences. Decide what `status`/`decision` mean for a zero-participant row and say so in the contract.
- **A1 (2a, blocking).** WRITTEN only on a certified single-row answer (as `PM:138-145,532` do for the manifest CAS); every other answer,
  success without a count included, goes to the authoritative read.
- **A2 (2a, blocking).** The executor returns a closed typed outcome (WRITTEN, FOLLOW, RETRY, TERMINAL-IN-DOUBT) and signals retry only by
  its own marker on an object that links no other failure; no outcome is derived from message text; the bound passed to the retry owner is
  finite and explicit, a non-finite deadline is a typed refusal.
- **A3 (2a, blocking).** State where the named decision instance is released on every exit classified by read-back, and show the peak
  number of unresolved decision instances for an outage with N sessions against the shared 4096.
- **A4 (2a, blocking).** Correct the crash table (S4 "never COMMIT" is false when the refused write applied). Either the rule "after the
  freeze, `commitPointReached:false` is answered only once a ROLLBACK decision is recorded, driven by the same executor; otherwise in
  doubt" is part of 2a (small: the catch in `commitOwned`), or the lead accepts F1 explicitly and routes it to the TX1 owner.
- **A5 (2a).** Complete the resolver census (release owner, sibling engines, skewed clocks) and the outcome table (INVALID).
- **B1 (2b, blocking).** Lands only with A1 and A4 decided; keeps review C2 (a live undecided transaction past budget with no attempted
  decision is rolled back by the sweep).
- **B2 (2b).** Delete `D/recovery.js:140-149` and the PREPARED arms that have no input, or name each kept reader as upgrade input with
  the lead's ruling against rule 2; fixtures stop seeding a transaction-level PREPARED no producer writes.
- **C1 (2c and stage 1, blocking).** Specify the per-session bound completely: what the next COMMIT waits for and when the wait ends; the
  lane recovery uses for an unbound transaction (no deadlock with the waiter); the backlog of settlements handed to recovery is bounded
  and pushes back on admission; the timeout that bounds one settlement execution, named and measured; the key for callers without a client
  session; terminal catch of the detached promise.
- **C2 (2c, blocking).** The seam owner's reading or amendment of OD:39 for settlement-write failures.
- **C3 (2c).** Add the release/cutover drain and coordinator shutdown to the crash table.
- **T1 (all).** Telemetry meanings as in item 5, catalogue version changed, before any A/B.
- **P1 (all, blocking for the stage concerned).** Proof plan amended per item 8.

Before landing: L1-L3 of the first review still hold (TX1 leg-a and restart witnesses repaired by their owner; telemetry export landed and
re-measured). A three-replica crash-boundary run including the K3 leader-loss cell and the after-answer cell. A public, typed, per-node
quiescence answer for harnesses that read coordinator rows after the last client answer (`whenSettled()` is in-process only; owner rule 4).
The lever-1 design names its discovery path for answered, unsettled rows. The measured gain reported as in item 5.

## 5. Non-blocking findings

- The sweep re-drives sequentially on each transaction's session lane; a lane held by a decision retry for up to the remaining budget
  stalls every other recovery of that engine behind it (`D/recovery.js:388-403`).
- Cross-engine re-drives of decided, unsettled rows happen today on the normal path (M3: 2 deliveries and 4 duplicate writes per re-drive);
  their rate was never measured and belongs in the entries-per-transaction account.
- `settleTransaction` collides in name with the existing release settlement owner (`D/settlement.js`, `D/release-settlement.js`).
- A one-write freeze-and-decide for an empty manifest would remove F2's mirror and one deferred round; it is a new SQL shape, so a
  question for the TX1 owner, not a condition.
- The coordinator's own answers "No active transaction to commit" and `DISTRIBUTED_PARTICIPANT_FAILURE` are retryable fragments; the
  sweep's deferral reads them (`D/recovery.js:106-108,430-446`). For the control-plane owner's quest (ruling 222).
- With 2a a client waits up to its deadline for an answer it gets at once today; closing the connection queues behind that COMMIT.

## 6. What remains unproven

Whether production can answer the decision UPDATE with success and no count (F3 reachability). The named-write path for this write end
to end (wait budget, replay answer shape, release). Behaviour on three replicas for every 2a cell. The real participant under a double
fan-out during settlement. Whether ordinary PG-wire clients may SELECT `sql_transactions`. How often other engines re-drive today. The
size of the gain in the saturated regime. The 2d addendum (retention) was not available and is not reviewed; it must not evict a
transaction with an unresolved attempted decision or an unfinished settlement. The test supersession list was not re-derived.

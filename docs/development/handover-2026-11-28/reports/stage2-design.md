# Track 1 stages 1-3: read-only answer at release; decision driven to a known outcome, no PREPARED status, settlement after the answer; early BEGIN

Designer report, phase 1 (read-only), 2026-11-28. No repository file changed; one light in-process probe ran through `tools/light.sh`
(scratchpad `stage2-probe/retained.mjs`, output quoted in 0.4). Code read in `/mnt/data/peter/projects/.worktrees/oltp-tx-progress-writes-20261128`
(ab347e962 + the uncommitted ACTIVE-row removal = the product state this stage starts from); telemetry in `.../oltp-telemetry-export-20261128` (TEL/).
Prefixes: `D/x` = `src/query/distributed/distributed-transaction-x.js`, `PM` = `src/query/sql-query-engine-transaction-persistence-methods.js`,
`DW` = `src/workflow/durable-workflow-coordinator.js`, `PT/x` = `src/partition/partition-participant-transaction-x.js`, `RW` =
`src/bootstrap/shared/retryable-control-plane-write.js`, `WI` = `src/control-plane/control-plane-write-identity.js`, `SEAM` / `OD` =
`solve/quests/replicated-transaction-decision-and-apply/{seam,owner-decisions}-2026-10-10.md`. [V] read or measured, [I] inferred.

## 0. Verdict

| Stage | Sealed or pinned text met | Rounds on the answer path | Builds alone? |
| --- | --- | --- | --- |
| 1 read-only COMMIT answered at release; freeze + decision become settlement | none sealed [V by search]; unsealed witness "Optimization 5C" | read-only 3 -> 1 | yes; it introduces the settlement owner |
| 2a decision write driven to a known outcome | none reversed; it implements SEAM:179-181 and OD:39 | 0 (removes in-doubt answers) | yes |
| 2b no `status = PREPARED` | no sealed statement; sealed TX1 receipt witnesses A2, A5 and the restart milestone use the write as a hold point | -1 | needs 2a (lead ruling, `td-design-review.md:140-142`) |
| 2c COMMITTED rows + status after the answer (also for ROLLBACK) | no sealed statement; A5's P=1 "during fanout" hold moves after the answer | -2 (ROLLBACK -2) | needs stage 1's owner |
| 3 BEGIN answered before its insert | **reverses sealed text**: TX1 receipt witness W10c and SEAM:427-429 (5.) | 0 (overlap only) | **moves to the proof track** |

Stage 2 total: new_order 14 -> 11, payment 13 -> 10, delivery 13 -> 10 sequential rounds; ROLLBACK with participants 5 -> 3; proposals 31 -> 30 and
26 -> 25 (only PREPARED is removed; settlement writes still happen) [V by the counts in 1].

0.4 Measured on the starting tree (probe): a decision write refused once with `deferRetry: true` answers `TRANSACTION_DECISION_IN_DOUBT`,
`commitPointReached: true`; after the budget the same-node sweep re-reads and attempts no write (`decisionWritesTotal: 1`, sweep "decision could not
be established"). Three committed transactions leave `transactionsBySession` 0 and `workflowsById` 3: ended transactions are never removed. [V]

## 1. Today, exactly (write transaction, COMMIT to end of settlement)

All writes go `gateway.submitMutation` -> CDC routed write, which already retries transient refusals itself: 6 attempts, 100 ms base, all under one
idempotency key (`src/cdc/cdc-routed-mutation-readiness.js:529-697`, `src/cdc/cdc-constants.js:27-28`). Every row below is awaited by the answer. [V]

| # | Write | Guard | Read back by | Where |
| --- | --- | --- | --- | --- |
| C1 | flush buffered `sql_write_operations` batch, concurrent with C2 | none (UPSERT, coalescing `sql-write-operation:<tx>`) | recovery only as metadata | `D/participant-set:232-246`, `PM:659-701` |
| C2 | freeze: FROZEN + commit_mode + count + status PREPARING | `transaction_id, session_id, epoch, OPEN, participant_set_text = previous, decision IS NULL` | on a non-1-row answer: authoritative row read `PM:532-539`; failure -> `recoveryDiscovered` `D/participant-set:196-200` | `PM:504-540` |
| C3 | per participant: PREPARE, then PREPARED evidence row (digest, index, term) | none (UPSERT, coalescing per participant); transient PREPARING row elided `PM:582-585` | recovery `D/recovery-authority:90-122` (complete evidence -> COMMIT) | `DW:333-366`, `D/coordinator:191-210` |
| C4 | status PREPARED | none (UPDATE by id, coalescing `sql-transaction:<tx>`) | nobody durable; in memory routes the same-node sweep `D/recovery:136`, `D/coordinator-constants:32-35` | `D/decision-protocol:228-230`, `PM:329-344` |
| C5 | decision + status COMMITTING (commit point) | C2's guard with FROZEN and the frozen text | 0 rows -> typed `TRANSACTION_DECISION_RECORDED` `PM:488-494`; any failure -> read; recorded -> follow, else IN_DOUBT `D/decision:154-177` | `PM:456-495` |
| C6 | per participant: COMMIT (bound), then COMMITTED row inline in the stage runner | participant: digest binding, repeat answered `replayed` `PT/request:463-477,532-539` | recovery: terminal test `D/recovery-authority:39-88` | `D/decision-protocol:474-485`, `DW:359-366` |
| C7 | status COMMITTED, concurrent with the read-only release hop | none | sweep eligibility `D/recovery:86-98`; release census | `D/decision-protocol:503-511` |

ROLLBACK (client, >= 1 admitted participant): freeze without PREPARING (C2's guard) -> decision ROLLBACK + ROLLING_BACK (C5's guard) -> bound ROLLBACK
fan-out with ROLLED_BACK rows inline -> status ROLLED_BACK ‖ release; 5 slots (`D/decision-protocol:636-672,553-626`). Zero participants: freeze,
decision, release ‖ status = 3 writes. Read-only COMMIT: freeze, decision with COMMITTED (`PM:197-204`), release = 3 rounds incl. BEGIN. [V]

**Corrections to R3 section 1.** (i) R3 1.4.6 "not retried by the live coordinator": transient refusals ARE retried, 6 times, by the CDC loop; what is
missing is a retry to a known outcome, and the same-node re-drive only re-reads (`D/decision:150-151,194-203`; probe 0.4). (ii) Row 8 "no durable
reader": true in src, but sealed TX1 receipt witnesses hold on it (`test/raft/raft-rs-backend/transaction-leg-a-three-replica.test.js:198-199,473-474`)
and the restart milestone expects row status `PREPARED` (`test/integration/transaction-coordinator-restart.integration.test.js:116-117,261`; red on
main since C5 carries COMMITTING). (iii) A failed C6 row or C7 write today makes the COMMIT answer in doubt although every participant applied
(`DW:359-366` throws, `D/decision-protocol:509`, `D/commit-point:51-55`). (iv) "Recovery unchanged" (R3 A0) is wrong for 2a/2b: the in-doubt re-drive
and the PREPARED routing label change (3.). (v) Stage 3 "nothing" is contradicted (5.). (vi) Every node's sweep re-drives a decided, unsettled row at
once, without waiting for the deadline (`D/recovery:79-98`); the window decision -> settlement already races other nodes today.

## 2. Stage 2a: the decision write driven to a known outcome

**Retry owner**: `runRetryableControlPlaneWrite` (`RW:136-196`), the one retry loop of control-plane writes (system-metadata owners
`src/control-plane/owners/system-metadata-owner-base.js:470`, registration, partition write deferral). It retries while
`isRetryableControlPlaneError` holds, until `timeoutMs`, under ONE logical write identity (`RW:117-134`). The identity is a named write
(`WI:22-72`): name `controlPlaneWriteIdentity('sql-transaction', id, 'decision')`, key derived from name + instance + content digest; "two attempts
under one key are one committed entry: the second is answered from the first's outcome row ... never a second apply" (`WI:22-28`); an unresolved
instance is never evicted (`WI:69-72`). `sql_transactions-p1` is a declared system partition, as named writes require (`WI:513-516`). TX1 forbids a
second retry framework (`quest.json` `existing-owner-chain`; OD:46): none is added. The CDC loop stays the transport's inner re-delivery. The decision
write has no coalescing key, so it reaches `runControlPlaneWrite` directly (`src/control-plane/control-plane-system-table-gateway-request-coalescing.js:185-191`). [V]

**One attempt** (the executor; `D/decision.js` owns it, it already owns read-and-follow): persist the record with the attempt identity (PM passes it to
`submitMutation`); 1 row -> WRITTEN; 0 rows or a failure -> authoritative read (`readTransactionDecisionForRegistry`, `D/decision:187-191`):
recorded with my digest -> WRITTEN (an earlier attempt or an identical resolver: same bytes, `D/decision:57-65`, `PT/bytes` deterministic);
recorded, other digest -> FOLLOW; unreadable -> the failure, retryable when it was refused, unknown or a 0-row answer; ABSENT after 0 rows (guard
mismatch on an undecided row) -> terminal, fail closed. Typed today: a second write answers 0 rows -> `OBSERVED_STATE_CHANGED` -> typed
`TRANSACTION_DECISION_RECORDED` (`PM:488-494`), which says that a decision exists, not whose; mine vs other is the digest comparison of the read. Under
the named identity a re-drive of my own held attempt is answered APPLIED from its outcome row; 0 rows is another writer or a released earlier
instance, and the read decides. `timeoutMs` = the remaining transaction budget (`D/protocol:306-325`); `now`/`sleep` = the
coordinator's. The attempted record is kept on `tx` (`attemptedDecision`); the rule "commit point reached -> adopt only" (`D/decision:150-151`) becomes
"re-send the attempted record, never another" (seam C: resolved "before any incompatible decision; it is never assumed either way", SEAM:179-181).

| Failure | Retry does | Client is told |
| --- | --- | --- |
| refused before proposal (no leader, pressure, cutover pause) | backs off, re-sends; nothing is in any log (receipt NOT_PROPOSED, `WI:61-63`) | COMMIT result when it lands |
| proposed, outcome unknown | re-sends under the same key: answered from the entry's outcome row, or proposed once; a stale entry of an old term commits before the new one or is truncated, and the guard makes a second apply a 0-row no-op | same |
| leadership of `sql_transactions-p1` lost | both of the above until a leader answers; the read-back needs it too | same |
| coordinator's node partitioned | no quorum: refusals/unknowns until the deadline; the majority side acts only after the deadline (6.) | in doubt at the deadline |
| deadline reached mid-retry | stop; the instance stays held; the transaction stays registered; the same-node sweep re-sends it (one attempt per sweep turn, budget 0) | `TRANSACTION_DECISION_IN_DOUBT`, `commitPointReached: true` (08007, `src/runtime/pgwire-transaction-outcome.js:12-23`) |
| other decision recorded (only possible past the deadline) | FOLLOW: fan out the recorded one | in doubt was already answered; a client ROLLBACK that meets COMMIT is told `TRANSACTION_COMMIT_DECIDED` as today |
| terminal (writer shut down, invalid, ABSENT after 0 rows) | stop | in doubt (never "not committed": a resolver may still record COMMIT from complete evidence) |

Reservations meanwhile: each participant's PREPARED row (replicated) parks or refuses conflicting writers until a decision applies (`PT/apply:347-351`);
the session keeps the transaction (BEGIN answers TRANSACTION_ACTIVE, `D/coordinator:284-290`) [I for the PG-wire path]. Bound on the hold: the outage,
not deadline + another node's sweep (SEAM:240-242). **Concurrent sweep of another node**: it decides an undecided row only after its deadline
(`D/recovery:96-97`); with complete evidence it records COMMIT (`D/recovery-authority:207-226`), the same bytes, so the race ends in one decision that
both sides read as theirs (seam G, OD:42). The same applies to ROLLBACK decisions (client ROLLBACK, prepare failure): S1 ends definite.

## 3. Stage 2b: no `status = PREPARED`

Delete `D/decision-protocol:228-230`; PREPARED leaves `PREPARE_SENT_TRANSACTION_STATUS` (`:72-75`) and `RECOVERY_COMMIT_TRANSACTION_STATUS`
(`D/coordinator-constants:32-35` -> `{COMMITTING}`). PREPARING is NOT added to the commit set: label routing commits S4 wrongly (review finding 3).

Readers of `sql_transactions.status` / PREPARED, through the next consumer [V by grep of src, test, scripts, test/distributed, docs, src/admin, src/diagnostics]:
- `PM:157-195` purpose by status (telemetry only): PREPARED arm unreachable. `D/release-census:44-57` accepts PREPARED among in-flight/decided
  statuses: it reads rows of the previous build; nothing else changes when no new row carries it. `D/recovery-validation:99-108,125-136`
  (`readRecoveredRowStatus` any non-empty status; `isOpenDecisionState` ACTIVE/ROLLING_BACK/FAILED, FROZEN state ignores status): unaffected.
  `D/recovery-authority:159-161` restores FROZEN as PREPARING regardless: unaffected. `D/recovery:51-57,79-98` post-decision statuses: unaffected.
- The answer field `stage: PREPARED` (`D/decision-protocol:231`, used in a followed-ROLLBACK answer `:441`) is a stage label, kept.
- Tests seeding PREPARED rows as recovery input (`distributed-transaction-coordinator.property.test.js:478,541`, `transaction-coordinator-participant-protocol.test.js:658`,
  seam S8 `:225`, harness `test/distributed/scenarios/seven-node-read-write-load-transaction-recovery.js:38,392`): unchanged inputs. Tests asserting the
  write: `distributed-transaction-coordinator.test.js:335`, `tx-metadata-pgwire-and-result-representation.test.js:323-333,389`, TEL baseline row 7.
  Hold points: leg-a A2 `:198-199`, A5 `:473-474` (sealed receipts `replicated-prepare-...` and `commit-applies-...`, `evidence/receipt.json`).
  Guards: `scenario-a-transaction-coordination-fast-path-guard.js:113,411` is a generic workflow stage label, unaffected.
- Docs: `docs/benchmarks/tx1-service-time-decomposition.md:174,267` describe the write (historical measurement record, untouched).
- What happens when the status never becomes PREPARED: the same-node sweep of a live, undecided, prepared transaction now routes on its
  attempted record, not on a label or on the commit-point flag (which an in-doubt ROLLBACK also sets, `D/decision:170,201`; review C3/S1): a transaction
  with an attempted, unresolved decision is re-sent first, then driven by whatever is recorded (`D/recovery:150-154`); none attempted (a throw before
  the decision, S4) -> ROLLBACK, as for PREPARING today. The one case that changes: PREPARED written, then a throw before C5 with `commitPointReached: false` told,
  today re-driven by label to COMMIT; now ROLLBACK, consistent with the answer.
- Durable rows of the old shape: the supported upgrade drains in-flight work first (`architecture/postgres-wire.md:370-377`); a PREPARED row met anyway
  is read like PREPARING by the authority path (above). No migration code (`tx1-single-path-alpha` `alpha-clean-break`).

## 4. Stage 2c and stage 1: settlement after the answer

**What settlement writes and why**: COMMITTED/ROLLED_BACK participant rows and the terminal status (C6 rows, C7); for a zero-participant transaction the
freeze and the decision. They make a row fully terminal so sweeps stop (`D/recovery-authority:81-88`, `D/recovery:90-92`) and the census counts it
settled. No decision reads them; participants answer from their own rows (seam D).

**Answer point** (the documented commit point is unchanged: the durable decision, `architecture/postgres-wire.md:334-337`, `D/commit-point:5-16`): a
COMMIT is answered when the decision is durable, every participant answered its bound COMMIT (applied or `replayed`) and read sessions are released,
because readers never wait on PREPARED rows (R3 1.4.5) and acknowledged state must survive recovery (`postgres-wire.md:303-304`). A fan-out failure
keeps today's deferred in-doubt answer and keeps the transaction on its session (S1, S3 unchanged). ROLLBACK: answered after the bound fan-out
(locking reads require release before the abort is observable, `architecture/postgres-locking-reads.md:127-133,159-160`: met). Zero durable participants
(stage 1): answered after the release (unbound, volatile, `PT/request:558-584`), budget checked locally first (spent -> TIMEOUT answer, ROLLBACK settled).

**Owner**: the coordinator's one settlement function, `settleTransaction(tx)`, extracted from `completeCommitDecision`/`runRollbackStage`, run under
`DurableWorkflowCoordinator.runExclusive(transactionId)` (`DW:444-475`, one execution per workflow; precedent: provisioning sweep skips
`hasInFlightExecution`, `src/query/schema-provisioning-job-owner.js:942`). Started, not awaited, when the fan-out succeeds, so the status write still
overlaps the release (witness 5C `:627-711` kept). Deferral: the coordinator's participant-persist callback (`D/coordinator:191-210`) defers rows whose
status is COMMITTED/ROLLED_BACK into `tx.pendingSettlementRows`, the way PM already elides transient statuses (`PM:582-585`); PREPARED and FAILED rows
stay inline. Settlement writes them ‖ the status (one round). Recovery re-drives call the same function and await it. One version.
- **Bound / backpressure**: a client session has at most one transaction in settlement: the answer of its next COMMIT/ROLLBACK first awaits the previous
  settlement (normally done: the next transaction's BEGIN is a round). Statement-autocommit transactions are keyed on their client session
  (`src/query/sql-query-engine-write-execution.js:236-239` will pass it). Occupancy <= 2 x sessions; lag degrades latency toward today's, never drops (R12/R13).
- **Failure / leadership change** of either table group: the CDC loop retries; if settlement still fails, the transaction is handed to the recovery owner
  exactly as a lost participant-set answer is (`recoveryDiscovered`, `D/participant-set:196-200`); the next sweep re-drives it from rows.
- **Shutdown**: no new settlement starts after `stopRecoverySweep` (`src/query/sql-query-engine-lifecycle-and-callback-dispatch.js:264`); in-flight ones
  end SHUT_DOWN and the decided rows stay owned by recovery. Quiescence answer `coordinator.whenSettled()` for tests and drains.
- **Crash between answer and settlement**: the row is decided and unsettled -> every engine's sweep re-drives it at once; participants answer `replayed`.
- **No second apply**: a participant applies a decision only from PREPARED with the matching digest, under entry id (participant, decision digest);
  a COMMITTED row answers `replayed` without proposing (`PT/request:463-477,532-539`); settlement never contacts participants.
- **Observable between answer and settlement**: the client: COMMIT OK, its writes readable at the leaders that applied them. The same session: BEGIN
  and statements at once (keys released at apply, `PT/apply:500-554`). A reader on another node: committed data (leader reads, R3 1.3). The sweep of
  another node: a decided unsettled row, re-driven (idempotent, duplicate work only if settlement lags beyond CDC lag + 1 s). Stage 1: an ACTIVE OPEN `[]` row.
- **BEGIN while settlement runs requires**: unbind the session at the answer (`endTransaction` splits: unbind, ended record, memory-reservation clear
  at the answer `D/decision-protocol:180-191`; telemetry finalize when both are done); settlement outside the session FIFO; the tx kept by id; the sweep
  skipping it while `hasInFlightExecution`.
- **Why a read-only transaction needs no durable decision before its answer**: a decision binds durable participants; it has none (`D/decision:168-170`),
  its read sessions are volatile, never validated at COMMIT and released unbound before the answer, so COMMIT and ROLLBACK have identical effects; no
  sealed text orders its decision before the answer (searched: TX1 receipts, the two Scenario A quests, `tx1-single-path-alpha`, epics, `architecture/`).

**Telemetry** (TEL catalogue `src/diagnostics/transaction-telemetry-collection.js:100-108,187-193`): delete sub-phase PREPARED_STATUS; the COMMIT/ROLLBACK
sub-phase SETTLEMENT becomes READ_RELEASE; new operation kind SETTLEMENT (`queuedToStartMs`, `runMs`), recorded on the transaction, not the session lane
(`distributed-transaction-telemetry.js:373-386` keys the running operation by session); a decision-attempt count; sample finalized when both the answer and the settlement are done;
purposes unchanged. Nothing that decides reads it (`telemetry-is-a-hint`).

## 5. Stage 3: BEGIN answered before its insert -> proof track

W10c (sealed receipt `duplicate-and-conflicting-decisions-idempotent-or-refused`): "BEGIN ... re-mints only on a primary-key collision, and refuses typed on
any other persistence error" (`test/query/partition-transaction-seam-falsifiers.test.js:97-136`); SEAM:429 "Any other persistence error is a typed
BEGIN failure after one attempt"; OD:38 "Re-mint only for a confirmed transaction-ID primary-key collision". Once BEGIN answered, PG-wire holds the id and
sends it on every statement (`src/runtime/pgwire-protocol-handler.js:687-692,702-704`): a collision can no longer re-mint, a persistence failure is told
to the next statement. That reverses the receipt (the cell equals R3 PO-4 (a)). What it would need, for the proof package: the gate `tx.registration`
(the insert promise) awaited first in `enlistParticipantsOwned` (`D/participant-set:272-318`, every participant request of every statement and of read
enlistment passes it) and in commit/rollback; a failed insert answers that statement typed `TRANSACTION_STATE_PERSIST_FAILED` and drops the transaction;
a collision answers typed (no re-mint). Gain at most one client turn. Recommendation: fold into PO-4 (same cells).

## 6. Crash and fault table (stages 1-2; "=" same outcome as today; **D** differs)

| Point | Coordinator crash | `sql_transactions-p1` leadership lost | Participant leader change | Client disconnect | Concurrent sweep |
| --- | --- | --- | --- | --- | --- |
| K1 freeze in flight | = rollback after deadline | = typed failure, recovery-held | = | = | = (deadline) |
| K2 PREPARE / evidence rows | = ROLLBACK after deadline | = (evidence group) | = UNKNOWN retried, NOT_ACTIVE -> ROLLBACK (decision now driven) | = | = |
| K3 evidence complete, decision in flight | = other engine COMMITs after deadline | **D S3**: today in doubt ~60 s, resolved by another node; now COMMIT when a leader returns, in doubt only past the deadline, then the same node resolves. **D S2**: today the fault hits PREPARED -> "not committed" + rollback; now COMMIT | = | = | = one decision, same bytes |
| K4 decided, fan-out incomplete | = any sweep re-drives at once | = | = retried to the new leader | = | = replayed |
| K5 applied, answer sent, settlement pending (new) | **D**: today no answer; now COMMIT OK, sweep settles, `replayed` | **D**: today a failed C6/C7 -> in doubt; now OK, recovery settles | = | = | = duplicate idempotent settlement |
| R1 client ROLLBACK, decision answer lost | = | **D S1**: today in doubt, sweep rolls back; now definite ROLLBACK | = | = | = |
| R2 rolled back, answered, settlement pending | **D**: today no answer; now ROLLBACK OK | **D** as K5 | = | = | = |
| RO read-only, released, answered (stage 1) | **D**: row later decided ROLLBACK (OPEN) or COMMIT (FROZEN) for an acknowledged COMMIT; no effect | **D**: today COMMIT fails; now OK | = release warn-only | = | = guarded |
| S4 evidence row refused, `commitPointReached:false` | = sweep ROLLBACK (never COMMIT) | | | | |

Every **D** is correct for one reason: the client is answered only from durable facts that recovery cannot reverse (an applied decision, or no durable
participant), and an in-doubt answer remains only when the decision itself is unknown at the deadline.

## 7. Sealed and pinned texts met

Sealed statements, checked against their quoted text: TX1 statement and constraints (`quest.json`), 8 receipts (`evidence/receipt.json` details),
OD:21-46, SEAM B/C/C'/G/S4b; fast-path `preserve-*` (3); deep-stack `preserve-*` (3); `tx1-single-path-alpha` (6); `architecture/postgres-wire.md:315-345`;
`docs/current-capabilities-and-limitations.md:198`; `postgres-locking-reads.md:136-184`; schema trigger `D/schema-enforcement:30-47` (inserts only).
Stages 1, 2a-c reverse none [V]. Stage 3 reverses W10c/SEAM:429 (5.). Pinned witnesses to supersede (R09 findings, closed records untouched):
sealed-receipt witnesses leg-a A2/A5 and the restart milestone (TX1 owner; already red, landing condition L1); TEL `production-unchanged` baseline
(`test/bootstrap/transaction-telemetry-production-baseline.js:42-88`, one file by its own header) and its catalogue lists; unsealed tests in 8.
Coordination: `locking-read-authoritative-reservations` `shared-transaction-owners` (release still precedes the answer).

## 8. Change list, in build order

| # | Stage | Files and functions | Size |
| --- | --- | --- | --- |
| 1 | 1 | `D/decision-protocol`: split `endTransaction` (answer / settled); `settleTransaction`; `startSettlement` (runExclusive, failure -> recovery owner); zero-participant branch answers after release | ~110 |
| 2 | 1 | `D/coordinator`: `commitOwned` zero-participant path (freeze moves into settlement), per-session settlement wait, `whenSettled`, `begin` option `clientSessionId`; `D/recovery`: skip `hasInFlightExecution` | ~50 |
| 3 | 1 | TEL catalogue + telemetry: READ_RELEASE, SETTLEMENT kind, finalize at settled; their witnesses | ~60 + tests |
| 4 | 1 | tests: supersede 5C `:585-625` (asserted 3 mutations at the answer; will assert 1 at the answer, the same 3 after `whenSettled`); red R1a/R1b (9) | ~120 |
| 5 | 2a | `D/decision`: attempt executor + `runRetryableControlPlaneWrite`, `attemptedDecision`, re-send instead of adopt-only; `PM:456-495` takes the attempt identity | ~80 |
| 6 | 2a | `D/recovery:134-155`: an attempted, unresolved decision is re-sent, then the recorded one is driven (routing on the attempted record); TEL decision-attempt count | ~20 |
| 7 | 2b | delete `D/decision-protocol:228-230`; constants `:72-75`, `D/coordinator-constants:32-35`; TEL drop PREPARED_STATUS | ~15 |
| 8 | 2c | `D/coordinator:191-210` deferral; `completeCommitDecision`/`runRollbackStage` answer after fan-out; settlement ‖; autocommit key `sql-query-engine-write-execution.js:236` | ~70 |
| 9 | 2 | supersede: `tx-metadata-...test.js:323-333,385-392` (6 tx mutations incl. PREPARED, preparing 2, 9 total -> 5, 1, 8 after `whenSettled`); `distributed-transaction-coordinator.test.js:335` (includes PREPARED -> excludes); `transaction-participant-set-authority.test.js:712-800` part 2 and `:937` (COMMIT rejects on a failed COMMITTED write -> COMMIT succeeds, recovery settles); TEL baseline row 7 and purposes; stage-0 witnesses read settlement facts after `whenSettled`; `measureTransactionShape` (`transaction-progress-write-witness-support.js:627-709`) counts rounds to the answer, not to quiescence; leg-a A2/A5 holds -> decision write / participant COMMIT delivery + new A5 after-answer cell (TX1 owner) | ~200 |

No durable format, schema, trigger or wire change. A preload simulation (as stage 0, `seals-and-contracts.md` section 6) enumerates every test that
reads settlement state at the answer or whose decision double throws a retryable error (now retried): census before editing.

## 9. Proof plan

Red on the stack for the named reason, through the existing fixtures (`transaction-progress-write-witness-support.js`: real engine, gateway on SQLite
with production SQL, holds, ledger, real `PartitionService` participant via `onRealParticipant`, round clock): **R1a** read-only COMMIT answered before
its freeze/decision (base: 3 mutations first); **R1b** read-only COMMIT while `sql_transactions` refuses (base: fails); **R2a** decision refused once,
then accepted -> COMMIT (base: in doubt, S3); **R2b** answer lost after apply -> re-delivered under its identity, one decision applied; **R2c** S2 on the
real participant: COMMIT, rows applied once (base: not committed + rollback); **R2d** past the deadline the same node resolves (base: probe 0.4);
**R2e** S1 client ROLLBACK definite; **R2f** no PREPARED status (purpose `preparing` = 1 per transaction, not totals); **R2g** answer precedes every
settlement write and the session commits a second transaction while the first's settlement is held; **R2h** refused settlement write -> COMMIT OK,
recovery settles, ledger one apply; **R2i** crash (hold) after the answer -> restarted coordinator settles, `replayed`, no second apply; shape probe
new_order <= 11, payment <= 10, read-only <= 1 rounds, proposals 30/25 (epic probe `scenario-a-measured-latency-and-efficiency-guard.js` rows).
Kept: TX1 seam S1, S3, S4a, S6, S7, S8, W10a, W10c; review C2 (S4 rolls back, never commits); stage-0 begin gate and real-participant scenarios;
recovery net; fast-path/deep-stack witnesses; locking-read journey. Answer-by-answer: the four TEL production scenarios and the real-participant
scenarios on base and candidate, comparing answers `{success, operation, stage, errorCode}`, end rows after `whenSettled`, participant decisions and
the mutation multiset (equal minus PREPARED). Three replicas: leg-a A2/A5 with re-pointed holds and the after-answer cell, on the lab
(`tools/focused.mjs`). Gain: telemetry export (COMMIT runMs and sub-phases, SETTLEMENT runMs, purposes, decision attempts) and `tools/ab-first-look.sh`
stack vs candidate, 3 interleaved runs per arm on one host, counting 08007 answers.

## 10. Open questions for the lead (recommendation first)

1. Stage 3: split off into the PO-4 proof package (5.). Recommend yes: it reverses W10c and buys one client turn.
2. Re-pointing the sealed-receipt witnesses A2/A5/restart milestone: recommend an R09 supersession with the TX1 owner inside L1 (their repair is owed
   anyway); if the owner counts any edit of a receipt witness as a reversal, 2b and 2c wait for that ruling, 2a and stage 1 do not.
3. Bound: per client session (recommended, no constant to invent) or a node count (needs a measured value).
4. Keep PREPARED in the durable-row reader vocabulary and as an answer stage label (recommended); retire only the in-memory routing uses.
5. ROLLBACK settles after its answer through the same owner (recommended: one settlement; aborted attempts were 29 % of execution).
6. Settlement rows ‖ status in one round instead of rows-then-status (recommended; recovery handles either order).
7. The freeze CAS is not driven to a known outcome (K1); recommend a follow-up under the same retry rule, outside this stage.
8. Findings routed, not fixed: `workflowsById` keeps every ended transaction and the 1 s sweep scans it (probe 0.4, `D/recovery:378-384`), load on the
   saturated loop R2 measured; `isRetryableControlPlaneError` fragment matching (ruling 222) also governs this retry: the decision's safety does not depend
   on it, its liveness does. Owners: TX1, control plane.
9. With 2a a client may wait up to its deadline for an in-doubt answer it gets at once today. Recommend accept (bounded, R12).
10. Named decision instances share the process-wide bound of 4096 held named writes (`WI:77`); an unresolved one is held until resolved, so a long
   `sql_transactions-p1` outage holds at most one per in-flight COMMIT (BEGIN needs the same group). Recommend accept; witness the capacity refusal.

## 11. Addendum after the lead's rulings (2026-11-28): rulings applied, freeze note, stage 2d

**Rulings applied.** Build order: stage 1, 2a, 2d, then 2b and 2c; stage 3 leaves Track 1 (no gate built). The stage's own quest record names each
superseded hold of the receipt-bound tests (A2: PREPARED status write -> decision write; A5 `afterPrepare`: same; A5 `duringFanout`: COMMITTED
participant row -> second participant's COMMIT delivery, plus a new after-answer cell; restart milestone: expected row status PREPARED -> PREPARING at
the decision hold), what each held before and holds now, and re-proves the receipt's claim on the new point; stage 1 and 2a touch none of them.
Witnesses added to 9: (r3) session A's settlement held: session B begins and commits throughout; A's next answer waits only for A's settlement
attempt, which ends (released, or failed and handed to recovery) under a stuck `sql_transactions-p1`; per session at most 2 unsettled; (r6) recovery
completes a transaction left with rows-only and with status-only settlement; (r10) at 4096 held named writes a new decision write is refused typed
(`CONTROL_PLANE_WRITE_IDENTITY_CAPACITY`, retryable, `WI:336-347`) and the decision answers in doubt, never "not committed".

**Follow-up note: the freeze CAS driven to a known outcome (outside this stage).** C2 is the other coordinator write whose refusal or lost answer ends a
COMMIT early: after the CDC loop's retries a failed freeze marks the transaction `recoveryDiscovered` and the COMMIT throws with `commitPointReached:
false` (`D/participant-set:190-201`, `D/coordinator:561-567`); recovery rolls it back after the deadline. The same rule fits it: named identity
`('sql-transaction', id, 'freeze')` over the exact CAS content, attempt = CAS + the exact owner readback that already exists (`PM:532-539`), bound =
the remaining budget. Unlike the decision, giving up is safe (no PREPARE was sent), so its terminal answer stays the typed failure. The admission CAS
(manifest append) is the same case. Gain: fewer false aborts under table faults, no round. A quest of its own under the same epic.

### 11.1 Stage 2d: ended transactions leave the coordinator's registry

**Measured** (light lane, one niced core, `scratchpad/stage2-probe/retention-cost.mjs`, P = 5; real transactions through the coordinator with
success-only doubles; the engine scan on production rows built by `buildDecisionRecord`/`participantSetTextOf`). [V]

| Retained / cached | M1: `runRecoverySweep` pass, p50 (p90) | M1 heap per ended transaction | M2: `filterEligibleRecoveryRows` pass, p50 (p90) |
| --- | --- | --- | --- |
| 1,000 | 0.10 ms (0.20) | 6.1 KB | 13.5 ms (21.8) |
| 10,000 | 0.96 ms (1.26) | 5.4 KB | 126 ms (127) |
| 100,000 | 15.3 ms (17.3) | 5.2 KB (about 510 MB) | 1,324 ms (1,430) |

Retention after N transactions: N of N (`workflowsById` 100,000, `transactionsBySession` 0). Both passes run every 1000 ms
(`D/coordinator-constants:51`). **M2 is a second mechanism, not the same one**: M1 iterates this coordinator's in-memory map (`D/recovery:378-384`,
plus `new Set(workflowsById.keys())` each pass at `:606`), about 0.15 us per entry; M2 is the engine's load step (`src/query/sql-query-engine-
transaction-recovery-methods.js:154-200`): every cached row of the three coordinator tables, cluster-wide, on every engine that activated recovery,
with a JSON parse, a re-serialisation and a sha256 per row (`readParticipantSet`, `canonicalDecisionRecord`, `PT/bytes:212-231`), about 13 us per
transaction (90 times M1), over durable rows nothing deletes (table-retention census 2026-11-11). Extrapolated [I]: at about 75,000 transactions in the
cluster M2 alone fills the 1 s interval on each engine; at the smoke campaign's size (hundreds) it is 5-13 ms per second. 2d repairs M1 (memory and
its pass); M2 needs its own stage (11.2).

**Who reads an ended entry, and for how long** [V by grep of `workflowsById`/`getWorkflowById`/`workflowsByOwnerKey` in src]:
- A late client COMMIT/ROLLBACK naming the old id: NOT this map. It reads the session's ended-transaction record (`D/coordinator:545-556`,
  `D/commit-point:86-119`, 4096 sessions, an evicted record answers unknown); held recovery obligations are matched only when recovery-owned
  (`D/recovery:189-194`). No path reads the durable row for it today.
- Replayed participant answers: not a reader; answers resolve the request that asked, and participants dedupe by their own row and entry id.
- Telemetry: by id while the transaction runs (`distributed-transaction-telemetry.js:107,342`; TEL `:323`), i.e. until settlement ends.
- The sweep's stuck filter skips terminal entries (`D/recovery:381-383`): it reads them only to skip them.
- **The deliberate reader**: the restore guard. "A row is a restart input. It cannot rewind any known workflow, including one whose terminal state has
  not reached the cache yet" (`DW:594-596`, with `knownIds` at `D/recovery:606,641-643`). Its need ends exactly when this engine's cache holds the row
  fully terminal (`D/recovery-authority:81-88`): before that, a stale cached row (decided COMMITTING, participants PREPARED) is sweep-eligible at once
  and would be re-driven (an authority read; harmless, but load on every engine for every transaction).

**Rule (exact, no timer):** a transaction leaves `workflowsById` (`DurableWorkflowCoordinator.removeWorkflow`, `DW:203-214`, existing) when it is
ended (unbound from its session, terminal stage done) AND settled (its settlement execution ended; a failed one is a recovery obligation, not ended)
AND, only on an engine with a cache, its id passes to a guard set `endedAwaitingCache` (ids only, about 0.1 KB) that the restore path consults
(`recoverFromSystemTables`: per-row `workflowsById.has(id) || endedAwaitingCache.has(id)` replaces the per-pass Set; its `loadWorkflow` returns null
for a guarded id). The engine's load step, which already classifies every cached row, releases a guarded id when it finds that row fully terminal
(`sql-query-engine-transaction-recovery-methods.js:160-167`). Without a cache (no `loadRecoveryStateForSweep`) there is no stale input and no guard.
Recovery obligations follow the same rule when their re-drive succeeds. Bound: live transactions + held obligations + guard ids = transactions whose
settlement has not reached this engine's cache (CDC lag x throughput, itself bounded by the CDC owed-obligation refusal at 4096, R1 1.1 [I]).

**What the sweep iterates:** `workflowsById` then holds only transactions that are not ended (live, settling, recovery-owned), the structure of the same
owner; the pass is O(open work), not O(history).

**Witnesses** (red on the stack where named): (a) 10,000 committed transactions with a cache that delivers their terminal rows: `workflowsById` 0 and
the guard 0 at rest, heap growth < 1 KB per transaction (red: 10,000 entries, 5.2 KB each); (b) sweep pass at 100,000 past transactions within 2x of
the pass at 1,000 (red: 150x); (c) a stale non-terminal cached row of a removed transaction is not restored and causes no authority read or
participant request; its terminal row then releases the guard; (d) a late COMMIT retry with the old id after removal answers exactly as the base
(`NO_TRANSACTION`, `commitPointReached: true` from the ended record; `{}` when the record was evicted): same path, not the map; (e) another engine
re-driving the removed transaction's decided row: every participant answers `replayed`, the ledger shows one apply; (f) a failed recovery obligation
stays in the map and is iterated; a completed one is retired.

**Change list 2d:** `D/decision-protocol` settled step calls `retireEndedTransaction` (~25); `D/recovery` guard check and pass without the per-pass Set
(~20); engine load step releases guard ids (~10); witnesses (a)-(f) (~150). No durable or wire change; DW unchanged.

### 11.2 M2, for the lead to route (recommendation)

A stage "2e" on the same branch: the engine keeps a derived index of cached coordinator-table rows that are not fully terminal, maintained by the
cache's existing synchronous change port (`onCacheApplyChange`, `src/cache/system-table-cache-observation-methods.js:452-470`) and rebuilt by one
full scan at activation; the load step reads only the index (a recomputed scheduling index, R10). It removes about 13 us per historical transaction
per second per engine; durable growth of the three tables stays with the table-retention owner. Same measurement and witnesses pattern as 2d.

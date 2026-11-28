# T-D design review (independent, 2026-11-28) and the lead's ruling

The reviewer (separate agent, Fable) could not write files; this is its report as delivered to
the lead, condensed only where marked, followed by the lead's ruling. Reviewed content:
candidate `d974dfb9a7d0d6114d95a3dabb57e12077b54a84` on `ab347e962`; `design-note.md` sha256
`aeddfa0c842fc3841f85a3633905389daa7a46a6af53d76e5e676befae9ab1ad`; `reader-census.md`
`56e9be35d963c7342d62fc9c133029d1f737bc29e586af7abde727cb743239d1`; `seals-and-contracts.md`
`6ae980dc78501ad15912b15efc97092683e51e03bd84ea9362919325f14abddc`. Run outputs and scratch
scripts: `lab/td-design-review/` (including `preload-sim.mjs`, the simulated-removal preload).

## Reviewer verdict: approve-with-conditions

Both removals are sound on durable outcome: no reader needs either write and no crash point
gives a different recorded decision. The proof apparatus is not sound yet (the guard reaches 0
under two defective implementations), the supersession list is incomplete, and one failure
edge of removal (b) changes outcome class without being stated.

### What the reviewer executed (single in-process files through the shared lock)

| Run | Result |
| --- | --- |
| Red witnesses, unchanged tree | 5 fail, 2 pass, as designed |
| Recovery net, unchanged tree | 6/6 pass |
| Guard test | 2/2 pass |
| Guard under the design's simulation (ACTIVE elided, PREPARED skipped) | metric 1 (property 10 `ROLLBACK,false`), reproducing the design |
| Guard, same plus PREPARING added to the sweep's commit set (a label-routed "B1") | **metric 0** (a wrong implementation passes) |
| Guard, red and recovery witnesses with the in-memory ACTIVE transition dropped | **metric 0, 7/7, 6/6** (a wrong implementation passes) |
| `scratch-begin-gate`: three INSERTs into one table | 1 BEGIN today and with the good removal; **3 BEGINs** with the in-memory transition dropped, and the transaction still commits with the target 8 writes |
| S1: client ROLLBACK, decision answer lost | today sweep `ROLLBACK, success true, error null`; with commit-point routing same path and success but an error text |
| S2: first `sql_transactions` write after the freeze refused, not applied | today that write is `status:PREPARED`: `commitPointReached:false`, client ROLLBACK succeeds at once. Under simulated removal it is the decision: `TRANSACTION_DECISION_IN_DOUBT`, ROLLBACK refused, the same-node sweep cannot resolve it, a second coordinator after the deadline records **COMMIT** |
| S3: decision write refused, unchanged tree | same in-doubt behaviour as S2 simulated: the edge already exists at the decision write |
| S4: one PREPARED evidence row refused, client told `commitPointReached:false`, left past budget | today the sweep rolls back; with a label-routed B1 it **commits** |
| `distributed-transaction-coordinator.test.js` | 109/109 baseline; 1 fail under faithful simulation ("emits persistence callbacks", line 335 asserts the PREPARED write) |

### Findings per attack item (condensed)

1. **Census holds, with corrections.** No reader depends on either write (reviewer's own
   search). Missed readers whose classification is unaffected:
   `src/partition/partition-participant-release-contract.js:124-139,191-202`; registry readers
   using ids only (`sql-locking-read-execution.js:337-339`,
   `sql-query-engine-lifecycle-and-callback-dispatch.js:247`,
   `managed-merge-topology-adapter.js:257`); `isOpenDecisionState` in
   `distributed-transaction-recovery-validation.js`. Misclassified:
   `test/query/distributed-transaction-coordinator.test.js:335` asserts the PREPARED write.
2. **Crash tables.** (a): recovery restores participants from the manifest and treats an
   ACTIVE row like a missing one (`distributed-transaction-recovery-authority.js:99-110`); a
   never-begun member gets a tombstone (`partition-participant-transaction-request.js:505-514`).
   **Hazard for (a):** after a participant-leader change a second BEGIN would open a fresh
   empty session (`request.js:273-297`) and earlier staged writes would be silently lost, so
   the in-memory BEGIN gate (`distributed-transaction-participant-set.js:285-305`) is
   safety-critical, not a redundancy (inferred from code, not witnessed).
   (b): the status write today absorbs every `sql_transactions-p1` fault between freeze-ack
   and its own ack with a definite, prompt rollback; after removal those faults land on the
   decision write (S2): unknown outcome for the client, PREPARED reservations held to the
   deadline, resolution only by another coordinator, as COMMIT. Legal within TX1 seam G, but
   the design note says "the edge does not exist".
3. **B1** is correct for durable outcome when routed on the commit-point fact; the commit-point
   field is also set by an in-doubt ROLLBACK (`distributed-transaction-decision.js:170,201`),
   which B1 reroutes through the commit protocol (S1). A label-routed variant is wrong (S4).
4. **Concurrency.** Nothing relies on the ACTIVE write as a fence, CAS guard or ordering
   barrier; coalescing is per participant key. The statement-time backpressure contact with
   `sql_transaction_participants-p1` moves to COMMIT (inferred).
5. **Seals: list incomplete** (see C5).
6. **Witnesses** reach the real recovery owner and production SQL on one SQLite store but the
   participant is a double that only answers success
   (`test/test-helpers/participant-protocol-double.js`), so they cannot show a lost session or
   a wrong re-BEGIN. An in-process participant-leader witness is possible:
   `discardParticipantSessions` is already used in
   `test/query/scenario-a-transaction-coordination-fast-path.test.js:553-641`.
7. **Guard** reaches 0 without the properties holding, two ways (table above). It starts
   nothing. Its property 4 pins totals 8/11/7, the pattern that left the fast-path guard red
   on main after `49e9a4b75`.
8. **History and similar systems.** `8897efeca` (2026-11-24, no quest) coalesced status writes
   and, with `5f84f0eff`, left two TX1 witnesses red on main unnoticed. The fast-path quest
   needed a second attempt for a TX1 witness outside its guard; the deep-stack quest's first
   verification was rejected for uncleaned prepared row keys.
   `physical-scenario-a-review-repair/log.ndjson` entry 48 records enrollment writes to
   `sql_transaction_participants-p1` with 12 of 31 deliveries lost, which supports (a).
   CockroachDB, TiKV and YugabyteDB keep no per-participant active row and no "prepared"
   coordinator status; all three retry the commit-record write idempotently and clear
   abandoned work by heartbeat or TTL in seconds (from memory). That exposes S2/S3: Lagrange's
   live coordinator never retries a failed decision write, and others wait 60 s.
9. **Sequencing.** Telemetry export first. That quest is sealed with a constraint
   `production-unchanged` (gateway mutation sequence and purposes identical to `ab347e962`) and
   a catalogued COMMIT sub-phase `PREPARED_STATUS`; T-D must supersede the pinned sequence
   fixture, the purpose counts and re-measure its red on the new base.

### Reviewer's conditions before sealing

- **C1** witness and guard property: exactly one BEGIN per participant across several writes
  to one table, a read-then-write promotion, and an AUTHORITATIVE read enlistment followed by
  a write.
- **C2** negative control: a live undecided transaction past budget with no commit point is
  rolled back by the sweep. (b only)
- **C3** correct B1's description, add the in-doubt ROLLBACK sweep witness (S1). (b only)
- **C4** state the (b) failure edge with S2/S3, add its witness, get the lead's explicit
  acceptance; route the pre-existing defect (a readably absent decision is never retried or
  resolved by the same node) to the TX1 owner. (b only)
- **C5** complete the supersession list and confirm it by one lab run of the transaction test
  cone under a retained simulated-removal preload. Additions: `distributed-transaction-coordinator.test.js:335`
  (b only); the telemetry quest's pinned sequence fixture; the open epic `es6-owner-safety`,
  whose receipt binds `scenario-a-transaction-coordination-fast-path.test.js` by digest
  (`solve/epics/es6-owner-safety/evidence/receipt.json:6`, already diverged on main); the
  `locking-read-authoritative-reservations` constraint `shared-transaction-owners`.
  Correction: leg-a is named in the TX1 receipt's commands, not digest-bound; only the restart
  witness is digest-bound, and that receipt already fails its digest check on main.
- **C6** name the fate of what the removal leaves callerless
  (`DurableWorkflowCoordinator.upsertParticipant` has one caller; the throwing override in
  `managed-workflow-record-coordinator.js:539`; the ACTIVE branch of
  `resolveParticipantRowPersistPurpose`; deleting in `src/workflow/` is another owner's path),
  and cover the other AUTHORITATIVE enlist callers in the transition record
  (`sql-query-engine-select-execution.js:80-85`, `sql-query-engine-global-index-tx1.js:445`,
  `sql-query-engine.js:379`).

### Reviewer's conditions before landing

- **L1** TX1 leg-a A5 and the restart milestone are red on main; their repair lands first and
  a native three-replica crash-boundary run passes on the candidate.
- **L2** the closed fast-path guard measures 2 on main; its red is repaired by its owner first.
- **L3** the telemetry export has landed and T-D is re-measured on that base.

### Non-blocking findings (selection)

- Fixtures seed a transaction-level PREPARED that no producer would write.
- No witness for "manifest appended, BEGIN not delivered".
- The physical before/after should count 08007 outcomes.
- For the lead, outside T-D: every engine re-scans every cached `sql_transactions` row each
  1000 ms with no retention (`sql-query-engine-transaction-recovery-methods.js:154-200`).

## Lead's ruling (2026-11-28)

1. **Removal (a), the ACTIVE participant row, goes ahead**, under conditions C1, C5 (the parts
   that concern it) and C6, and landing conditions L1-L3. Expected: new_order 19 -> 14
   sequential consensus rounds and 36 -> 31 proposals; payment 17 -> 13 and 30 -> 26.
2. **Removal (b), the `status = PREPARED` write, is NOT part of this quest.** It saves one
   round of nineteen, and it turns a class of faults on the transaction table (for example a
   leader change of `sql_transactions-p1` between freeze and decision) from a prompt, definite
   rollback into an unknown outcome for the client that holds prepared reservations until the
   deadline and is resolved only by another coordinator. On a network that is flaky by
   decision (the lab) that trade is wrong today. It becomes right once a refused decision
   write is retried idempotently or resolved by the same node, which is the pre-existing
   defect S3 shows. Recorded as a proposal for the TX1 owner with the reviewer's S1-S4
   measurements; B1 and conditions C2-C4 travel with it.
3. The quest is re-drafted for (a) only before it is sealed: statement, constraints, guard
   properties, red witnesses and the design note's crash tables; the (b) material moves to
   `evidence/deferred-prepared-status-removal.md` as the proposal's record.
4. The guard must not be satisfiable by an implementation that drops the in-memory BEGIN gate
   (C1), and its count properties are expressed against the purposes that remain (no absolute
   totals that rot when an unrelated write is batched or removed).

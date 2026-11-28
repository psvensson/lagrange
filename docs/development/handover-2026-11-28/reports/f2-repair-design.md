# F2 repair design (INCOMPLETE: written at wind-down, 2026-11-28)

Defect F2 of the stage-3 proof package (model invariant iii, data loss): a transaction commits without the statements a participant staged before it lost its volatile session, when a second copy of that participant's BEGIN is processed after the loss: the copy opens an EMPTY session, PREPARE succeeds on it, COMMIT answers ok. Witnessed on main with the real participant by `lab/stage3-proof/witness/redelivered-begin-empty-session.test.mjs` (E2: three inserts answered ok, COMMIT ok, only `s3` applied; E3: COMMIT ok, nothing applied; controls E0, E1) [V there, `out/witness-redelivered-begin-main.tap`]. Nothing below was traced or run by me in this session unless marked [V]; everything else is [I] from the proof package and must be re-verified.

## 1. The defect in the real code: UNFINISHED

Not traced in this session. To do: BEGIN handling at the participant (`src/partition/partition-participant-transaction-request.js`, the BEGIN branch near `:266-297` per the proof package) and whether it refuses a BEGIN for an id/epoch it already saw; session loss at a leader change (`src/partition/partition-service-raft-lifecycle-wiring.js:119-132`, `discardParticipantSessions` in `PT/session.js`); PREPARE over a session (`PT/request.js:425-449`, `PT/apply.js:313-375`): what the PREPARE command carries (operations text built from the session, never compared with anything the coordinator sent); the coordinator's begin gate (`markParticipantsBegun`, `src/query/distributed/distributed-transaction-participant-set.js:304-309` [V: the comment there says a second BEGIN "would open an empty one and drop the writes staged before"]), which protects only against the coordinator itself re-sending BEGIN, not against a transport copy.
Re-delivery precondition: [V by the proof package's citation] `test/query/transaction-review-adversarial.test.js:572-653` asserts BEGIN is re-delivered after a 5 s MESSAGE_TIMEOUT. NOT reproduced through the real router in process: not attempted. Whether a timed-out copy can be processed after a later statement (a stalled former leader regaining leadership) is [I].

## 2. The class (every way a session is re-opened empty or partially): UNFINISHED

Candidates to trace, none checked: (a) session expiry by the participant's hold sweep (60 s) followed by any re-BEGIN; (b) the sibling-BEGIN-failure path the earlier verification recorded; (c) a coordinator retry of BEGIN or of a statement after an unknown outcome (`executeParticipantOperationWithRetry`, `D/protocol.js:491-543`); (d) a duplicate statement delivery (double-applied or applied into a new session); (e) a leader change between two statements with the statement re-sent to the new leader.

## 3. The repair (direction chosen; cost and wire fields unverified)

- PREPARE carries, per participant, what the coordinator had acknowledged for it: the count of acknowledged statements and a running digest of their identities (statement entry ids, or a hash chain over the statement texts and parameters as sent). The model's repair ("PREPARE names the staged statements") removes every invariant-iii violation at 2 and 3 participants (`lab/stage3-proof/out/model-*-repair.txt`) [V there].
- The participant computes the same over its session before it proposes PREPARE, and also in the apply (every replica, deterministic); a mismatch is a typed refusal (a new cause, e.g. `SESSION_CONTENT_MISMATCH`), never a success; the PREPARE command records the expected digest so the apply checks it.
- The coordinator treats the refusal like any PREPARE refusal: ROLLBACK decision, answer `commitPointReached:false` (true: nothing can commit), retryable for the client. Never COMMIT ok with a write missing.
- Cost: one integer and one 32-byte digest per participant on PREPARE; no extra round; the coordinator updates the digest when each statement is acknowledged (already in memory).
- Alternatives, not yet weighed in detail: (i) a session incarnation returned by BEGIN and required on every later request and on PREPARE: catches re-opened sessions (a-c, e) but not a lost or duplicated statement inside one incarnation (d); (ii) refusing a BEGIN for a transaction id the participant already saw in this term: needs a durable or term-scoped memory of ids, does not survive the leader change that causes the loss, and does not catch (d). The content digest covers all five and is checked where the decision becomes durable; (i) could be added for an earlier, clearer refusal, but would be a second mechanism for the same fact (rule R11), so the content check alone is chosen [I, to confirm after section 2].

## 4. Crash and interleaving cells tied to the model's states: UNFINISHED

## 5. Sealed or pinned texts it meets: UNFINISHED

To check: TX1 seam (participant binding rule, PREPARE command shape), `solve/quests/tx1-single-path-alpha` "no duplicate ... path", the participant command canonical bytes (`PT/bytes.js`), leg-A three-replica tests, the determinism self-check.

## 6. Red witnesses and proof plan: UNFINISHED

Carry `redelivered-begin-empty-session.test.mjs` E0-E3 into the repository beside `test/query/transaction-redundant-progress-writes.test.js` on `onRealParticipant` (now able to start a second engine and control the clock, see `reports/po2-design.md` section 10); E2 and E3 red on main for the stated reason (COMMIT ok, rows missing); add one leg-A three-replica case (session re-opened after a leader change refuses PREPARE); one model run of the repair variant against the code's actual check.

## Open questions

1. Can the real transport deliver a BEGIN copy after a later statement of the same transaction (section 1)?
2. Which statement identity is stable across the coordinator's statement retries (entry id vs. text)?
3. Does any read-only or locking-read participant stage nothing yet hold something a digest must cover?

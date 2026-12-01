---
audience: evidence
recorded: 2026-12-01
quest: transaction-path-telemetry-export
---

# Transition record: transaction-path-telemetry-export

The shape as implemented and reconciled at `6339d2b19` (stage 6 rulings 211/240/247 plus
post-seal supersessions `db97b9596`, `8ab28309d`, `e10914d15`, `e79a52bca`, `0ff056532`,
`c76636a99`, `f4058b0a6`). Base
`ab347e9625a64ed24b7700b8f958bd54d8e3db06`; seal `86d4d392b716b015e9335b0d658e99212ea3d865`
(its `src` is byte-identical to the base). Rule set `docs/steering/rules.md` (last_reviewed
2026-11-26). Rulings: the lead's rulings 1-9 and 48-57 (D1-D13), the stage-3 answers Q1-Q4,
and the stage-4 rulings after the verifier's report (B1-B4, R1-R4). Every `path:line` is in
the reconciled tree at `6339d2b19` unless it names the base. [V] = read in code or measured;
[I] = inferred. Outputs are in the coordination directory under
`lab/tb-telemetry-export-stage1/` (red baseline) and `lab/tb-telemetry-export-stage4/`.

## 0. Red baseline (N3)

- At the seal, the guard measured **9** on the unchanged tree, each witness failing at the
  export after its scenario had run (`lab/tb-telemetry-export-stage1/`). [V]
- With the final witnesses on an export of the seal commit, the guard still measures **9**,
  one failed import per property (`lab/tb-telemetry-export-stage5/base-red-guard.json`): W1
  stops at its node fixture ("Cannot find module .../src/admin/admin-transaction-telemetry-
  answer.js"), W2-W9, N1 and N2 at the collection contract they load first ("Cannot find
  module .../src/diagnostics/transaction-telemetry-collection.js"). Since stage 3 the node
  fixture binds the answer builder as production does, and since stage 4 the witnesses take
  the vocabulary from the contract, so W1-W4 are red before driving the path, not after. [V]
- The contract modules are loaded on demand with literal specifiers and destructured
  bindings (`test/diagnostics/transaction-telemetry-witness-node.js`, ruling 211 C3): the
  product's exports are the one definition the witnesses use (the unused-export ratchet sees
  them), and on a tree without them the import rejects inside each dependent witness, so the
  sealed guard counts nine failures instead of crashing. The stage-4 existence pre-check was
  redundant and is gone. [V]

## 1. Producer and consumer symbols

### New producers

- `src/diagnostics/telemetry-histogram.js`: the fixed base-2 histogram (23 buckets, upper
  bounds 2^k us for k = 4..25 plus overflow), snapshots and bucket-wise deltas, the one
  telemetry clock (`readTelemetryClockMs`), the time origin, `takeTelemetryEpoch`, and the
  most-recent ring (`createTelemetryRing`, `appendTelemetryRing`, `readTelemetryRingSince`,
  `retainedTelemetryRingValues`).
- `src/diagnostics/transaction-telemetry-collection.js`: the vocabulary (sections,
  availability, operation kinds, sub-phases, request operations and outcomes, purposes,
  `TRANSACTION_WITHOUT_SAMPLE_REASON`, failure refusal, node and window states, cursor
  parameters and refusals), the one catalogue (40 entries: 33 coordinator, 7 delivery, after
  `e10914d15` removed `PREPARED_STATUS` and Wave 1 A2 `0ff056532` retired `statementOutcome`),
  the answer validator, `deriveTransactionTelemetryWindow` and `collectTransactionTelemetry`.
- `src/query/distributed/distributed-transaction-telemetry.js`: the coordinator section.
  Every recording is an imported function taking the coordinator and the transaction or its
  ID (stage 4, B2); the coordinator carries one method, the section read
  `readTransactionTelemetrySection` (`:642`).
- `src/query/query-executor-delivery-telemetry.js`: the executor's own section (D2): one
  record per `executeOnPartition` call that built a request, histograms by operation, a ring
  of 16384 records that carry a transaction identity, the read-time index and join.
- `src/admin/admin-transaction-telemetry-answer.js`: `createTransactionTelemetryAnswerBuilder
  ({nodeId, bootIncarnation})`, whose build returns `{answer, body}` (the answer and its
  serialized text, within the bound) or a typed cursor refusal, and
  `parseTransactionTelemetryCursor(query)`.
- `mergeTransactionTelemetryPages(pages)` and `TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES` in the
  collection module; `noteTransactionRestored(tx)` in the coordinator section, called where
  recovery restores a transaction (`distributed-transaction-recovery.js:742`).
- `ADMIN_ROUTE.TRANSACTION_DIAGNOSTICS` (`admin-constants.js:23`), the route
  (`admin-websocket-api-base.js:432-434`) and `handleTransactionDiagnostics`
  (`admin-websocket-diagnostics-route-methods.js:287-326`); the builder is bound in
  `startAdminRuntimeComposition` (`entrypoint-runtime-admin-composition.js:621-626`) with the
  boot incarnation `lagrange-runtime-startup.js` reserves and passes at both calls (D3).

### Changed producers (observation points)

| Boundary | Site | What is recorded |
|---|---|---|
| B2 lane wait, B4 run time | `runTransactionOperation` (`distributed-transaction-statement.js:151-168`): queue stamp at the call, start inside the existing `.then`, settle inside the existing `.finally`; kinds named by the callers, RECOVERY at `distributed-transaction-recovery.js:282,368` (D1) | `queuedToStartMs.<kind>`, `runMs.<kind>`, the sample's operations |
| Statement counts | the WRITE and READ operations' settle, or the finalize when the statement itself ended the transaction (`distributed-transaction-telemetry.js:230-236,340-348`) | `writeStatementCount/Ms`, `readStatementCount/Ms` |
| Terminal sub-phases | FREEZE `distributed-transaction-participant-set.js:357`; PREPARE_FANOUT `decision-protocol.js:365`; DECISION `:333`; COMMIT_FANOUT `:589`; ROLLBACK_FANOUT `:693`; SETTLEMENT `:261,517,538,562,613,668,713` (`PREPARED_STATUS` removed by `e10914d15`) | `commitSubPhaseMs.*`, `rollbackSubPhaseMs.*`, unattributed remainders |
| Failure (D11) | `noteRolledBackCommitFailure` (`decision-protocol.js:193-201`), called once before the rollback fan-out (`:489`) | `failure {stage, refusalCause, errorCode}`, first failure kept |
| B5 requests | `executeOnPartition` (`query-executor-partition-delivery.js:116-117,434,792`) | `participantRequestMs.<operation>`, the request ring |
| B5 retry backoff | `distributed-transaction-protocol.js:537-540`, around the existing sleep | `participantRetryBackoffMs` |
| B8 purposes handed | `setTransactionStatus(tx, status, purpose)` (`protocol.js:292-300`); `executeParticipantStage(..., {persistPurpose})` (`protocol.js:426`); admission (`participant-set.js:299`); registration on `createTransactionTelemetry` (`telemetry.js:285`), while unhanded row-write purpose slots start at `TRANSACTION_METADATA_PURPOSE_HANDOFF.NO_PURPOSE_HANDED` (ruling 240: a default never names a purpose nobody handed) | the handle's status and participant write purposes |
| B8 submissions | `coordinator.js:174,192` (workflow persistence callbacks), `:467,510`, `records.js:165`, `participant-set.js:175`, `decision-protocol.js:281`; elision `persistence-methods.js:547` | `submissionCountByPurpose` |
| B8 persistence | `persistence-methods.js:316,567,604,653`, `participant-set.js:185,187`, `decision-protocol.js:289` | `metadataPersistMs.<purpose>`, the handle's `persistMsByPurpose` |
| B8 readbacks | `readDistributedTransactionRow` (`persistence-methods.js:516`) | `metadataReadbackCount` |

### Removed symbols and their consumers

- Removed: `transactionBreakdownsById`, `lastTransactionBreakdown`, `getLastTransactionBreakdown`
  (D9), `getTransactionTelemetrySummary`, `noteMetadataRead`/`metadataReads` (no producer),
  `resolveNowMs`, the purpose inference from status in the telemetry and both persistence
  classifiers (D8), `beginMs`, `prepareConcurrency`, `commitConcurrency`.
- Consumers migrated to the export through `test/diagnostics/transaction-telemetry-sample-reader.js`:
  `scenario-a-transaction-coordination-fast-path.test.js`, `scenario-a-deep-stack-throughput-
  and-latency.test.js`, `transaction-participant-set-authority.test.js`,
  `tx-metadata-pgwire-and-result-representation.test.js`, and the tracer check
  (`checkTransactionBreakdownTracer`, `:272-318`) of
  `scripts/checks/scenario-a-transaction-coordination-fast-path-guard.js` (R09 supersession of
  closed quest `scenario-a-transaction-coordination-fast-path`: the tracer check asserts
  `createTransactionTelemetryAnswerBuilder`, `collectTransactionTelemetry`,
  `transactionSampleOf` and `metadataSubmissionCountOf` instead of the deleted breakdown
  accessors; the closed quest and epic remain untouched). No reader of a removed symbol
  remains (verifier, item 5). [V]
- Signatures changed: `runTransactionOperation(sessionId, kind, operation)`,
  `setTransactionStatus(tx, status, purpose)`, `executeParticipantStage` option
  `persistPurpose`. Every `.call`/`.apply` consumer in `test/` and `scripts/` of a changed
  function was checked: `executeParticipantOperationWithRetry` and `abortTimedOutTransaction`
  (`distributed-transaction-wait-bound-spent.test.js`, partial owner), `resolveParticipantCommitMiss`
  (`partition-transaction-seam-falsifiers.test.js`, unchanged), `executeOnPartition`
  (`cdc-owner-fact-receiver-read-point.test.js`, a real executor). The partial owner records
  nothing because its transaction has no telemetry handle; its subtests 1 and 2 pass again
  and subtest 3 fails exactly as on main. [V]

## 2. Owner-defined shape

```text
GET /api/admin/diagnostics/transactions?sinceSequence=N[&bootIncarnation=B&telemetryEpoch=E]

200 {schemaVersion: 1, nodeId, bootIncarnation, capturedAtEpochMs, capturedAtMonotonicMs,
     timeOriginEpochMs, answerBuildMs, sinceSequence,
     sections: {coordinator: CoordinatorSection, delivery: DeliverySection}}
400 {error}  sinceSequence not a non-negative integer, or above 0 without both B and E
409 {error, reason: OTHER_BOOT_INCARNATION | OTHER_TELEMETRY_EPOCH | AHEAD_OF_RING,
     bootIncarnation, telemetryEpoch}  a cursor this window did not issue
503 {error}  no answer builder bound, or the build threw (as the sibling routes answer)

Section = {availability: {state: 'unavailable', reason: 'NOT_COMPOSED'}}   (no SQL engine)
CoordinatorSection = {availability: {state: 'measured'}, telemetryEpoch, observationCount,
  observations: {<catalogue id>: {count, sumMs, bucketCounts[23]} | {count}},
  samples: {capacity: 512, firstRetainedSequence, lastCompletionSequence, droppedCount,
            nextSinceSequence, moreFollows,
            entries: Sample[] (completionSequence > sinceSequence, ascending; a page)},
  withoutSample: {capacity: 128, droppedCount, entries: WithoutSample[] (all retained)}}
DeliverySection = {availability, telemetryEpoch, observationCount, observations,
  requests: {capacity: 16384, retainedCount, droppedCount}}

Sample = {completionSequence, identity: {sessionId, transactionId, transactionEpoch,
  truncated?, truncatedBytes?}, startedAtMonotonicMs, outcome, failure?, participantCount,
  operations: Operation[] (<= 64), operationsOmittedCount, writeStatementCount,
  writeStatementsMs, readStatementCount, readStatementsMs, metadata: Metadata,
  accounting: {totalMs, attributedMs, betweenOperationsMs, unattributedMs},
  observationCount, participantRequests: Requests}
WithoutSample = {completionSequence, identity, startedAtMonotonicMs, outcome, failure?,
  reason: 'RECOVERED_FROM_ROWS', metadata: Metadata, observationCount,
  participantRequests: Requests}
Operation = {kind, startOffsetMs, waitBehindOtherWorkMs, runMs, subPhases: [{phase, ms}],
  commitUnattributedMs (COMMIT) | rollbackUnattributedMs (ROLLBACK)}
Metadata = {submissionCountByPurpose{6}, persistMsByPurpose{6}, readbackCount,
  skippedParticipantSetMutationCount}
Requests = {state: 'measured', entries: [{partitionId, truncated?, truncatedBytes?,
  operation, startOffsetMs, ms, attempts, outcome}]} |
  {state: 'truncated', droppedCount, entries: [...]} |
  {state: 'unavailable', reason: 'EVICTED'}
```

- Kinds: BEGIN, WRITE, READ, COMMIT, ROLLBACK, RECOVERY (RECOVERY has histograms, never a
  sample operation). ENLIST is not a kind (D4); `enlistParticipants` runs as WRITE.
- **COMMIT sub-phases.** `TRANSACTION_SUB_PHASE` defines six values: FREEZE, PREPARE_FANOUT,
  DECISION, COMMIT_FANOUT, ROLLBACK_FANOUT, SETTLEMENT. A committed COMMIT runs five: FREEZE,
  PREPARE_FANOUT, DECISION, COMMIT_FANOUT, SETTLEMENT; a COMMIT that decides ROLLBACK runs
  ROLLBACK_FANOUT in place of COMMIT_FANOUT. History: the stage-1 draft listed eight (with
  PREPARING_STATUS and COMMITTING_STATUS, which are atomic with freeze and decision in
  `sql_transactions`, not separate phases); stage 4/6 had seven (including PREPARED_STATUS);
  post-seal commit `e10914d15` removed PREPARED_STATUS after PO-2 carried PREPARE evidence
  inside the decision record instead of writing a separate PREPARED participant status. [V]
- ROLLBACK sub-phases (D10): FREEZE, DECISION, ROLLBACK_FANOUT, SETTLEMENT.
- A phase that did not run is absent; an operation's time beyond its phases is its
  unattributed remainder, so no time vanishes.
- Request outcomes: ACCEPTED (`executeOnPartition` returned `success === true`), FAILED,
  THROWN. A call that never built a request is no participant request.
- **No NO_TRANSACTION_IDENTITY (Q2).** Ruling 49 named it; Q2 ruled that
  `PARTICIPANT_REQUESTS_UNAVAILABLE_REASON` defines only `{EVICTED}`. A sample's requests are
  joined by `transactionId`, and every request built for a transactional call carries one
  (control requests and stamped statements); records without one (autocommit statements,
  non-transactional reads) are counted in the histograms but never retained in the ring. So a
  sample's requests can be missing only because the ring evicted a record that may belong to
  it, which is EVICTED. [V]
- **Failure** (D11, Q3, B1): `{stage, refusalCause, errorCode}`. `stage` is the stage the
  failure was decided in: the stage a preparing drive reached, or, when COMMIT re-drives a
  ROLLBACK recorded earlier with no preparation, the transaction's stage at that moment
  (ROLLING_BACK after a client ROLLBACK whose fan-out failed). It is recorded before the
  rollback fan-out can end the transaction; the COMMIT answer's own `stage` is still computed
  after the rollback (`stage: preparation?.stage ?? tx.status`, answering `ROLLED_BACK`),
  exactly where the base computes it (`decision-protocol.js:489-503`; B1). Both sides of B1
  are pinned simultaneously in `test/bootstrap/transaction-telemetry-production-defaults.test.js`
  (client COMMIT answer `stage === 'ROLLED_BACK'` + `pgwire-transaction-outcome.js` mapping,
  and exported sample `failure.stage === 'ROLLING_BACK'`). The first failure stays: a later
  drive of the same recorded decision does not replace it (S6). [V]
- **Purposes.** `TRANSACTION_METADATA_PERSIST_PURPOSE` defines six entries: `registration`,
  `participantAdmission`, `manifestFreeze`, `preparing`, `decisionAndCommitting`, `settlement`.
  Wave 1 A2 (`0ff056532`, `scenario-a-observational-bookkeeping-detachment`) deleted
  transactional `sql_write_operations` observational bookkeeping and retired `statementOutcome`
  from the coordinator telemetry contract, and Wave 2 A1/A6 (`c76636a99`) retired it from
  harness telemetry ingestion. Each submission's purpose is named by its site or handed by its
  caller right before the workflow coordinator writes the row (D8). For FAILED participant rows
  the handed purpose differs from what the base classifier computed: the base mapped every
  status other than ACTIVE, PREPARING/PREPARED and COMMITTED/ROLLED_BACK to the retired
  `statementOutcome`; the export takes the purpose of the stage that wrote the row
  (`preparing` for the PREPARE stage, `settlement` for COMMIT and ROLLBACK stages). This is
  telemetry only: the purposes are read nowhere outside the telemetry module (verifier,
  item 1), and in all ten comparison scenarios every product observation is identical to the
  base while the per-purpose counts differ only in S3, S6, S7 and S8 and sum to the gateway
  mutation count (`lab/tb-telemetry-export-stage4/cmp/diff.txt`). [V]
- **Transactions without a sample** (B4, F5). A transaction restored from rows has no BEGIN
  on this node, so no lane operations or accounting. Recovery gives it a handle without a
  sample when it restores it (`noteTransactionRestored`, called in `recoverFromSystemTables`,
  `distributed-transaction-recovery.js:742`; `distributed-transaction-telemetry.js:316-323`);
  its metadata writes are recorded at node level and in its handle; at its end it is counted
  in `completedWithoutSampleCount.RECOVERED_FROM_ROWS` and joins the `withoutSample` ring.
  Its participant request records are attributed to that entry by the same read-time join as a
  sample's, not left as orphans: the executor's section has no route to the coordinator
  (D2), so it cannot know at record time that a transaction has no sample, and attributing
  at read time keeps the record readable as that transaction's request. The entry's
  `startedAtMonotonicMs` is the moment recovery restored it, before every request it can
  make, so its requests read EVICTED whenever a record that may be one of them left the
  ring: the rule is exact for it as for samples. End-to-end `recoverFromSystemTables` +
  `runRecoverySweep` on a real `SQLQueryEngine` for both recorded `COMMIT` and recorded
  `ROLLBACK` is witnessed through `GET /api/admin/diagnostics/transactions` in
  `test/diagnostics/transaction-telemetry-without-sample-ring.test.js`. [V]
- Catalogue: 40 entries (33 coordinator, 7 delivery), each `{id, section, kind, unit, owner,
  witness}` and driven above zero by its witness (W9): `queuedToStartMs.*` and `runMs.*`
  (6 kinds each, W2/W3/W4), `commitSubPhaseMs.*` (6), `commitUnattributedMs` (1),
  `rollbackSubPhaseMs.*` (4), `rollbackUnattributedMs` (1), `participantRetryBackoffMs` (1),
  `metadataPersistMs.*` (6), `metadataReadbackCount` (1),
  `completedWithoutSampleCount.RECOVERED_FROM_ROWS` (1, W4), and the delivery section's
  `participantRequestMs.*` (7). [V]
- Node collection entry: ANSWERED (answer), UNREACHABLE (errorCode), TIMED_OUT (deadlineMs;
  the request is aborted), HTTP_REFUSED (httpStatus, and the cursor refusal's reason when
  the node named one), MALFORMED (reason, including NODE_ID_MISMATCH). One entry per node,
  in the order asked; a node entry with `sinceSequence` above 0 must name its window.

## 3. Identity and generation

- `bootIncarnation` is the durable per-boot reservation, handed by the composition to the
  builder (D3). The admin API's own `bootIncarnation` option was not removed: it remains at
  `admin-websocket-api-base.js:143-144`, read only by load-lane admission
  (`admin-websocket-load-lane-admission.js:476-477`); production does not pass it
  (`entrypoint-runtime-admin-composition.js:173-193`), and the telemetry never reads it.
- Each section has a `telemetryEpoch` taken when its store is created. The window identity
  is (`bootIncarnation`, the coordinator section's `telemetryEpoch`): a changed epoch is
  INCOMPARABLE like a restart (D13), and a cursor above 0 must name the window it was read
  in, or the route refuses it with its typed reason instead of answering an empty page.
- Sample identity is the existing `sessionId`, `transactionId` and `transactionEpoch`; no new
  tagging. Joining a client attempt's connection to its `sessionId` needs the successor
  quest's wire records (D6).

## 4. Ordering

- One session's operations run serially on its FIFO lane. Two figures, two names (F7):
  - node level, `queuedToStartMs.<kind>` = `startedAt - queuedAt`: the whole time from an
    operation's call to the lane starting it, including any wait behind the same
    transaction's previous operation. Read by W4 (RECOVERY), W9 coverage and the window
    delta; it answers "how long do operations of this kind queue on a lane".
  - per sample operation, `waitBehindOtherWorkMs` = `startedAt - max(queuedAt, previous
    operation's end)`: only the wait behind work other than the transaction's own previous
    operation (a recovery re-drive, for instance); the time behind its own previous
    operation is that operation's `runMs`. Read by the validator's accounting, W2, W3 and
    W4 (`operationContaining`, the accounting identity, the recovery-hold lower bound) and
    N1; it answers "how much of this transaction's time was spent waiting for others".
  `runMs = endedAt - startedAt`, `betweenOperationsMs = sum of max(0, queuedAt - previous
  end)`. The transaction starts at its BEGIN's call, so BEGIN's wait is inside `totalMs`.
- `totalMs = sum(waitBehindOtherWorkMs) + sum(runMs) + betweenOperationsMs + unattributedMs` within
  0.5 ms; terminal `runMs = sum(subPhases) + the unattributed remainder`. Metadata
  persistence overlaps and stays outside the identity. The identity holds by construction
  (the remainder is computed); the witnesses therefore also bound each part from outside:
  fan-out phases span their held participant requests, every terminal phase is above zero,
  and the wait behind a recovery re-drive is at least the recovery hold.
- The operation running at the finalize ends there; when it is a statement that ended its
  transaction (a wait-cycle victim) it is counted then, not lost.
- `completionSequence` is monotonic per store from 1; `droppedCount = max(0,
  firstRetainedSequence - sinceSequence - 1)`. Each answer is one node's local view.

## 5. Absent versus unavailable

- No SQL engine: both sections `{state: 'unavailable', reason: 'NOT_COMPOSED'}` (HTTP 200).
- `count: 0` in a measured section means the event did not happen in this window; that
  reading holds because every entry is driven by its witness (W9, N2).
- Evicted request records: the sample's requests are `unavailable / EVICTED`.
- A transaction restored from rows: no sample, a typed `withoutSample` entry and count.
- An open or in-doubt transaction has no sample until it ends; the export counts no open
  transactions (not in scope).

## 6. Durable commit

Not applicable: telemetry is volatile, never persisted, and adds no durable write. The
production-defaults probe (`test/bootstrap/transaction-telemetry-production-defaults.test.js`)
proves, for five one-participant scenarios (committed write, rolled-back write, refused
PREPARE, client ROLLBACK whose fan-out fails followed by COMMIT, and RECOVERED_COMMIT), that
the gateway mutation sequence, the router delivery sequence, the answer fields a client reads,
the host timers armed through the globals or `node:timers`, async hook creations, the promises
the scenario causes, metrics tags and the decision trace equal the pinned baseline
(`test/bootstrap/transaction-telemetry-production-baseline.js`), plus a dedicated B1 dual
regression witness pinning client `COMMIT` `stage === 'ROLLED_BACK'` (and PG-wire
`pgwire-transaction-outcome.js` projection) simultaneously with telemetry
`failure.stage === 'ROLLING_BACK'`. Raft journal writes are not observed (participants answer
through a recording router); their identity follows by inference only: no file under
`src/raft`, `src/partition`, `src/control-plane`, `src/transport` or `src/workflow` changes
in this quest, and the delivery sequence into them is identical.

### Post-seal baseline and contract supersessions (R09)

Subsequent OLTP/TX1 changes intentionally altered the transaction persistence sequence and
therefore superseded the one shared fixture
`test/bootstrap/transaction-telemetry-production-baseline.js` (and the affected telemetry
catalogue entries) without reinterpreting this quest's seal:

- `db97b9596`: integrated T-D (no ACTIVE participant row), Lever 1 (coordinator-row CDC
  propagation stop), and PO-2 (PREPARE evidence carried in the decision record) on
  `bench/control-20261128` (`53c813219`).
- `8ab28309d`: PO-1 deferred ordinary write participant-set persistence until manifest freeze.
- `e10914d15`: combined PO-1 deferred participant admission with COMMIT bookkeeping reduction
  and removed `PREPARED_STATUS` from `TRANSACTION_SUB_PHASE` (7 to 6 sub-phases; 6 to 5 for a
  committed COMMIT; 42 to 41 catalogue entries).
- `e79a52bca`: Final Wave B transaction recovery, TX1 PO-2 witnesses and workflow ownership
  alignment (re-measured baseline `promiseCreations`).
- `0ff056532`: Wave 1 A2 (`scenario-a-observational-bookkeeping-detachment`) deleted
  transactional `sql_write_operations` observational bookkeeping and retired
  `TRANSACTION_METADATA_PERSIST_PURPOSE.STATEMENT_OUTCOME` (7 to 6 purposes; 41 to 40
  catalogue entries; harness ingestion retirement completed in Wave 2 A1/A6 `c76636a99`).
- `f4058b0a6`: Wave 2 A2R (`scenario-a-read-only-obligation-lifecycle`) deferred
  `sql_transactions` registration to first authoritative enlistment for read-only transactions
  (preserving `COMMIT_ONE_WRITE` mutations, deliveries, answers, decision trace and purpose
  counts; re-measured baseline `promiseCreations`).

## 7. Bounds

- Rings: 512 samples of at most 64 operations, 128 transactions without a sample, 16384
  request records; 23 buckets per histogram; 40 node observations. Evictions are counted
  (`droppedCount`, `operationsOmittedCount`, EVICTED).
- Retained memory at full rings (2026-11-28): the verifier measured about 9.5 MB with
  new_order-like samples (47 operations, 55 requests each) and 11 MB at 64 operations; the
  stage-1 comments said 2 MB and 1.5 MB, and ruling 6 accepted about 3 MB. Per ring, measured
  here: sample ring 6.0 MB (47 operations) and 7.6 MB (64 operations), request ring 3.2 MB,
  `withoutSample` ring 0.1 MB. The comments now state these numbers.
- **The whole-answer bound is enforced (F2, ruling 247).** The whole serialized answer never
  exceeds `TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES` (8 MiB):
  - Identifier strings (`sessionId`, `transactionId`, `partitionId`) longer than 256 UTF-8
    bytes (`TRANSACTION_TELEMETRY_IDENTIFIER_MAX_BYTES`) are truncated at a UTF-8 character
    boundary and report `truncated: true` and `truncatedBytes` on their `identity` or request
    entry.
  - The builder always includes the node-level sections (5,400 bytes with empty rings) and
    the `withoutSample` ring, reserving enough budget for the first sample's non-request
    skeleton when at least one sample is retained. Joined `participantRequests` on
    `withoutSample` entries and on the first sample of a page are bounded to the remaining
    byte budget and report `{state: 'truncated', droppedCount, entries}` when any joined
    requests are omitted to stay within 8 MiB. Further samples follow in completion order
    while their full entries fit without truncating their requests, at least one sample per
    answer.
  - `samples.nextSinceSequence` is the last sample returned; `samples.moreFollows` is true
    exactly when that is before `samples.lastCompletionSequence`, which stays as the ring's
    position for information. Every reader continues from `nextSinceSequence` while
    `moreFollows`: the collector (which merges a node's pages with
    `mergeTransactionTelemetryPages`), the sample reader, the witnesses' `cursorAfter` and the
    documents. The validator checks both fields against the entries, as well as the identifier
    byte bound and `participantRequests` truncation state.
  - The size is exact, not estimated: each part is serialized once (the node-level sections,
    the without-sample ring, each sample) and the body is assembled from those texts with the
    numbers not known before the choice counted at the longest JSON text of a finite number;
    the route sends that body unchanged, equal to `JSON.stringify(answer)` (checked). Cost of
    a full answer: 25 to 42 ms warm, 57 ms cold, to build and serialize, against 12 to 30 ms
    build plus about 24 ms serialization before; samples beyond the page are read but not
    joined or serialized.
  - With distinct production-shaped ids, the largest sample the rings can hold (64 operations,
    all 16384 request records joined) answers in about 3.29 MB with the whole without-sample
    ring and zero truncated requests. When the same transaction identity completes as a sample
    and is restored multiple times with 16384 requests (which would otherwise reach 9.6 MB),
    or when an embedded caller supplies 70,000-character session ids across 128 restored
    transactions (which would otherwise reach 9.1 MB), the serialized answer stays within
    8 MiB and reports the typed truncation state.
  - Cursor semantics stay exact: samples evicted between two pages are counted in the next
    page's `droppedCount`; a cursor of another window answers 409 as before, and one beyond
    the last completion answers 409 `AHEAD_OF_RING`.
  - Witnessed in `test/admin/transaction-diagnostics-payload-bounds.test.js` with
    production-shaped ids (`tbl-<uuid>-p<n>`): a full ring is read in two answers through the
    route and through the collector, no sample lost or duplicated; a wrap between pages
    reports 10 dropped; one maximal sample fits without truncation; a without-sample ring
    holding every request is in every page; and both adversarial cases (duplicate transaction
    id restored twice with 16384 requests, and 128 restored transactions with 70,000-character
    session ids) stay within 8 MiB and report their typed truncation states. Planted defects
    that ignore the bound or continue from `lastCompletionSequence` turn it red.
- The 128-entry bound of the `withoutSample` ring is witnessed by
  `test/diagnostics/transaction-telemetry-without-sample-ring.test.js`: 168 restored
  transactions end, the answer keeps the newest 128 in completion order with
  `droppedCount` 40, and the counter counts 168 (F1; the verifier's unbounded-ring plant
  fails it). The same file witnesses F5 (below) and end-to-end `recoverFromSystemTables` +
  `runRecoverySweep` on a real `SQLQueryEngine` for both recorded `COMMIT` and recorded
  `ROLLBACK` through `GET /api/admin/diagnostics/transactions`.
- Cost per one-write commit: 50 clock reads against 29 on the base, 43 sample observations;
  `recordTelemetryHistogram` about 6 ns and a clock read about 22 ns (stage 3). No
  recording sits in a loop over rows.

## 7a. Limits (stated, not changed)

- **F3, serialization and the event-loop stall.** The route builds and serializes its
  answer synchronously on the node's main thread. A full answer (8 MiB) stalls the event
  loop for 25 to 42 ms warm and 57 ms cold, plus a few milliseconds to send, in which the
  node serves nothing else; reading the whole worst-case ring takes two answers. A poll with
  a cursor carries only the new samples and costs proportionally less. The caller-side
  validator (about 45 ms at the worst case) runs on the caller, not on the node.
- **F5, a without-sample entry's start: closed.** Recovery gives a restored transaction its
  handle when it restores it, so the entry's start precedes every request it can make and the
  EVICTED rule is exact. Correction of the stage-5 statement: on today's paths no restored
  transaction sends a request before its first telemetry observation (a status hand-off or a
  metadata write precedes every participant stage, measured for COMMITTING and PREPARED
  restored transactions), so the TRANSACTION_OUTCOME example was not a reachable path; the
  restore-time handle makes the rule hold by construction for any path. The case is
  witnessed at unit level: a restored transaction's request precedes its first metadata
  write, the request ring evicts it, and the entry reads EVICTED; with the start at the
  first observation (a planted defect) the same test is red. The production-defaults probe's
  RECOVERED_COMMIT scenario shows that the restore-time handle changes nothing else: its
  mutations, deliveries, answer, timers and promise count equal the base.
- **F6, node-level persistence and readbacks.** `metadataPersistMs.*` and
  `metadataReadbackCount` are recorded through a transaction's handle, so they count only
  writes and readbacks of transactions this node's coordinator holds; a write for a
  transaction it no longer or never held is not counted.

## 8. Wake and cleanup

No timer, await, promise link or async hook in the product path (probe: armed timers and the
scenario's promise count equal the base). Per-transaction state lives on the transaction's
handle and is released with the transaction; the finalize appends the sample or the entry and
the rings overwrite the oldest. The sections live and die with their owners. The collection
function, caller-side only, owns its deadline and aborts each pending request when it passes.

## Findings for other owners (R17)

- The closed epic's fast-path probe is red at 2 on the base (priority-1 since `49e9a4b75`,
  priority-5 since `1caf39d24`) and is run nowhere outside its seal; this quest supersedes
  only its tracer check (R09) and leaves the other two results identical.
- `bindTransactionToPartition` (`sql-query-engine.js:378-386`) has no caller (D4).
- Navigability on main: `query-executor-partition-delivery.js` `executeOnPartition` carries
  two findings over its baseline (`owner_port_feature_detection` from `5e1e92600`,
  `two_source_fallback_reads` from `7dcff733c`); not repaired here.
- `scripts/checks/code-navigability-fallback-classification.json` and
  `data/fallback-census/census.json` keep entries for the rewritten telemetry module.

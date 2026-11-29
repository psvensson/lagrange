# Explicit transaction telemetry identity: bounded direct repair

## Scope recorded before implementation

- Date: 2026-11-29; rule-set revision: 5.
- Base: `9798519af93c4f9e16fe27532a5e6e9222863785`.
- Authority: integration owner assignment within the requested OLTP continuation
  to repair the demonstrated telemetry identity contradiction. The integration
  owner retains independent review, generated metadata and publication.
- Writable paths: `test/distributed/harness/raw-observation-transaction-telemetry-join.js`,
  the focused `test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js`,
  and this `solve/changes/telemetry-identity-20261129/` record/evidence directory.
- Loaded instructions: `AGENTS.md`, steering rules/router and rule-set, Quest
  workflow, test regression/fixture/harness/proof policies, code style,
  operational ground truth, harness-fidelity and owner-interaction templates.
- Exclusions: transaction execution, telemetry producer schema, identity
  generation, sample retention, warmup partitioning, join ordering/algorithm,
  metric formulas, publication admission, cloud runs and performance claims.
  No commit, push or generated metadata changes are part of this assignment.

## Defect, unchanged contract and direct route

`joinClientRequestsToServerTelemetry` routes direct transaction matches, exact
session alignment and deterministic session-group alignment through
`isCompatibleAttemptSample`. The predicate currently checks outcome and statement
counts but omits known identity. A missing transaction sample can consequently
join a different transaction on the same session; even a direct transaction match
can join a sample from a conflicting explicit session. A later group alignment
can also match a known client session to a different server session.

This is a local defect with an unchanged identity contract and one discriminating
red/green cycle. Explicit identities cannot contradict one another. Absent client
identity retains the existing sequence/group behavior; this repair does not
redesign that behavior or claim that inferred alignment establishes identity.
The direct route applies. The fix belongs in the existing shared compatibility
predicate, so all existing matching and ambiguity paths receive one decision.

## Transition and binding record

1. **Producers/consumers:** `buildBenchmarkAttemptRecord` retains nonempty
   `transactionId`/`sessionId` emitted by the client attempt capture. Coordinator
   `createTransactionTelemetry` and `finalizeTransactionTelemetry`, through
   `distributedTransactionTelemetryReadMethods` and the admin answer builder,
   emit server sample `identity.transactionId`/`identity.sessionId`.
   `joinClientRequestsToServerTelemetry` consumes these in trial summaries via
   `raw-observation-transaction-telemetry.js`.
2. **Shape:** use the existing attempt builder, request fixture and accounting
   validator. Server witnesses use the real telemetry producer and admin reader,
   then validate the answer with `validateTransactionTelemetryAnswer`. No
   duplicate sample schema or invented authority field is introduced.
3. **Identity:** a nonempty client and server value for the same identity field
   must be equal. An explicit conflicting value must never become an exact or
   ambiguous compatible match through a later alignment route.
4. **Ordering:** retain completion sorting, final-attempt request identity
   selection, session trailing alignment, sample single-use and ambiguity rules.
   Known identity constrains compatibility before any of these routes assigns a
   sample. No time budget or deadline changes.
5. **Absence/unavailability:** keep existing behavior where an identity is absent;
   lack of an ID is not a conflicting ID. The current explicit `unmatched` and
   `ambiguous` outcomes remain. No missing evidence becomes a fabricated ID.
6. **Durable commit:** not applicable to this offline evidence join; no product
   commit or persistence point changes.
7. **Retained obligations:** no runtime resource or recovery obligation changes.
   Sample single-use and unmatched accounting remain with the existing join.
8. **Wake/cleanup:** no asynchronous work is added. The join remains one pure
   synchronous pass sequence over retained observations.

## Proof fixed before repair

- Add a focused witness before changing the join source and run through
  `npm run test:file -- <focused-test>` on the base implementation.
- Hold outcome and read/write counts compatible while exercising known wrong
  transaction in the same session, known wrong session with the same transaction,
  and known wrong session through group alignment. Preserve the failing assertions.
- In the same suite prove matching explicit IDs still join, and absent client
  identities retain established group matching. Prove contradiction does not
  reappear as compatible ambiguity.
- Run the focused test, existing warm-cluster research session suite, ESLint and
  scoped required new-file complexity checks after repair. Retain outputs here.
- Evidence ceiling: real offline producer/consumer and canonical answer/record
  shape, in-process. No network, SQL execution, cloud-host or speedup claim.

## Independent review

Pending integration owner review of the complete candidate and evidence.

## Attempt 1: red witness before source edit

Command:
`npm run test:file -- test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js`.
The join implementation still matches base `9798519af93c4f9e16fe27532a5e6e9222863785`.
The classified runner exited 1. All four contradiction cases reached the named
behavioral assertion and reported actual `exactJoinedAttempts: 1`, expected `0`.
The matching-ID positive and all three absent-client-ID controls passed.
No import, setup, answer-validation or accounting-validation error occurred.
Full output: `identity-conflict-red.txt`.

The witness confirms that the existing shared predicate is the first divergent
decision: matching counts/outcome admit explicitly contradictory identities
through each of the direct, session and group paths. Repair that predicate only.

## Independent integration review

Reviewer: `subagent:/root`, APPROVE. Reviewed the canonical compatibility predicate,
candidate identity normalization, all matching routes and remaining-ambiguity
classification, plus the complete eight-case witness. Every assignment path
uses the same predicate, and the producer's absent identity remains `null`.
Contradictory identities now remain unmatched; positive matches retain the exact
sample. No execution, persistence, latency formula or historical absence behavior
changes. Independently reran the focused classified suite: 8/8 pass.

Approved content hashes: source
`e6faf2226e7e3862dd8f0d43aeab5ee5f7085d07640d99ea85d6e800a925dd24`;
focused test `25cef65c4d56dfd5e68fd438f1afec8b8998b2aa9e09ef9b4b26a9f2ce0efda4`.
The approval is for the contradiction repair only; an ID-absent historical
sequence association is not independently established transaction identity.

## Integration audit correction

The first pre-commit invocation rejected the new test's ambient `find` call.
The test now imports `arrayFind` from the existing captured-intrinsics owner;
its fixture and eight assertions are unchanged. Source approval is unaffected.
The amended test will receive renewed independent proof review, and the complete
pre-commit gate will be rerun without a bypass.

Renewed independent approval: `subagent:/root/scenario_b_readiness` inspected
the captured-intrinsic delta and independently reran both amended harness files
(12/12 pass). Telemetry witness SHA-256:
`61cbcac4340712f191a598ea2289ecaffdaa8da919990a5327a8bf8af1819834`.
The join source is unchanged from the approved content.

## Attempt 1: repair and green evidence

The shared compatibility predicate now rejects unequal nonempty transaction IDs
or unequal nonempty session IDs before checking outcome/counts. The same guard
therefore constrains all three existing assignment paths and the remaining
ambiguity classifier. Missing identity is still not contradiction. No matching
order, session alignment, sample selection or summary formula changed.

Measured on the unchanged base plus the scoped source/test changes:

| Check | Result | Retained output |
| --- | --- | --- |
| Classified focused join and existing warm-cluster session suites | 2 files pass, 22 test cases (8 focused + 14 existing), 0 failures | `identity-conflict-green.txt` |
| ESLint on both scoped JavaScript files | Exit 0, no diagnostics | `eslint.txt` |
| Strict new-file cyclomatic complexity | 0 violations, threshold 12 | `complexity.txt` |
| Strict new-file cognitive complexity | 0 violations, threshold 20 | `cognitive-complexity.txt` |
| Scoped cyclomatic/cognitive ratchets on both files | 0 violations in each | `scoped-metrics.txt` |
| File-size check against base `9798519af` | Exit 0; join 870 lines, focused test 128 lines | `file-size.txt` |
| Scoped `git diff --check` | Exit 0, no diagnostics | Recorded here; no output |

Commands for the checks above are, respectively:

```sh
npm run test:file -- test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js test/distributed/harness/__tests__/warm-cluster-research-session.test.js
./node_modules/.bin/eslint test/distributed/harness/raw-observation-transaction-telemetry-join.js test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js
npm run test:complexity:scoped:strict -- test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js
npm run test:complexity:cognitive:scoped:strict -- test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js
npm run test:metrics:scoped -- test/distributed/harness/raw-observation-transaction-telemetry-join.js test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js
node scripts/check-file-size-thresholds.js --base 9798519af93c4f9e16fe27532a5e6e9222863785 test/distributed/harness/raw-observation-transaction-telemetry-join.js test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js
git diff --check -- test/distributed/harness/raw-observation-transaction-telemetry-join.js test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js solve/changes/telemetry-identity-20261129
```

Candidate SHA-256 fingerprints for review:

- Join source: `e6faf2226e7e3862dd8f0d43aeab5ee5f7085d07640d99ea85d6e800a925dd24`.
- Focused test: `25cef65c4d56dfd5e68fd438f1afec8b8998b2aa9e09ef9b4b26a9f2ce0efda4`.

The bounded regression is repaired. Independent review and integration remain
with the integration owner; no commit, push, cloud execution or generated
test-selection metadata was performed by this worker.

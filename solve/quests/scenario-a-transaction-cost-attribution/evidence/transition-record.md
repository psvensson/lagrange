# A1 Harness-Fidelity Transition Record: Exact Attempt Join & Typed Resource-Read Unavailability

## 1. Claim, Scope, And Provenance

- **Quest:** `scenario-a-transaction-cost-attribution` (A1), epic `scenario-a-sustained-throughput-and-latency`.
- **Worktree / Base HEAD:** `work/scenario-a-a1-join-20261201` at `30842fd826ac7b8dd9d3f21918e2fe87cda6e233`.
- **Rule-Set Revision:** `5` (`docs/steering/rule-set.json`).
- **Independent Design Review:** `subagent:352a772e-3e58-450c-85d5-bb44aa95efaa` (`APPROVE_WITH_MODIFICATIONS` -- single-path exact-only join deleting both heuristic matchers and preserving the canonical 3-state `JOIN_STATE`, server `transactionId` uniqueness, non-veto of exact `transactionId` matches without client counts, coordinator non-substitution on unavailable coordinator resource diagnostics, strategy-level resource diagnostics retention for all-unavailable trials, run-record validation of `node.resourceDiagnostics`, and retention of `preWindowResourceDiagnostics`).
- **Loaded Instruction Sources:** `AGENTS.md`, `docs/steering/rules.md`, `docs/steering/router.md`, `docs/steering/workflow-guidelines/solver-quests.md`, `docs/development/quest-subagents.md`, `docs/development/quest-validators.md`, `docs/development/solver-runbook.md`, `docs/development/verification-templates/harness-fidelity.md`, `docs/development/verification-templates/design-note-template.md`, `solve/specs/scenario-a-sustained-throughput-and-latency/requirements.md`, `solve/epics/scenario-a-sustained-throughput-and-latency.md`, `solve/quests/scenario-a-transaction-cost-attribution/quest.json`, `solve/quests/scenario-a-transaction-cost-attribution/log.ndjson`, `solve/changes/telemetry-identity-20261129/review.md`.

### Bounded Repair Claim vs Full A1 Quest Acceptance

This transition covers **two deterministic harness-fidelity defects** in the raw-observation transaction telemetry owner:

1. **Non-exact join mislabelling (`test/distributed/harness/raw-observation-transaction-telemetry-join.js`):**
   - `matchByExactSessionId` and `matchByDeterministicSessionGroups` (falling back to `matchesHeuristicKindCounts`) previously paired attempts lacking `transactionId` by trailing session position or session-group score and marked them `JOIN_STATE.EXACT` via `assignJoinedPair`.
   - Consequently, heuristic/positional pairings inflated `exactJoinedAttempts`, `joinedAttempts`, `exactJoinedRequests`, `joinedRequests`, and `joinedAttemptsByOutcome`, and entered `joinedPairs`, which feeds `summarizeJoinedByOperationKind` (`raw-observation-transaction-telemetry.js`) attribution sums (`byOperationKind`).
   - Additionally, `matchByDirectTransactionId` took the first server sample on duplicate server `transactionId`s rather than excluding non-unique `transactionId`s from `EXACT`, and `isCompatibleAttemptSample` could let `matchesHeuristicKindCounts` veto an exact `transactionId` match when `!candidate.hasCounts`.
   - This violated `solve/specs/scenario-a-sustained-throughput-and-latency/requirements.md:145-147` ("Join using exact request, attempt, session, tx and node/boot identity; incomplete joins are unavailable, never estimates") and steering rules R07/R11.
2. **Silent untyped resource-read failure (`test/distributed/harness/raw-observation-transaction-telemetry.js`):**
   - `fetchNodeResourceDiagnostics` returned untyped `null` on `res?.status !== HTTP_OK || !latest?.process` and on `catch { return null; }`.
   - `capturePreWindowNodeCursor` discarded the pre-window resource-read outcome, `indexPostResourceDiagnostics` and `attachOptionalResourceDiagnostics` dropped `null` entries, `summarizeTrialResourceDiagnostics` omitted unavailable results, `summarizeStrategyTransactionTelemetry` skipped unavailable trials, and `validateTransactionTelemetryObservation` did not validate `node.resourceDiagnostics`.
   - This violated steering rules R07 (named semantic outcome) and R11 (unavailability is an explicit, typed outcome, never a silent catch default).

**Separate Acceptance Claims (R19):** Repairing these two deterministic harness defects satisfies only `canonical-workload-and-exact-attempt-join` and `resource-diagnostics-typed-unavailability`. The four remaining measurement/server-counter receipts (`per-class-critical-path-and-replicated-work-census`, `actual-rpc-fsync-and-replay-counters`, `instrumentation-cost-and-outcome-accounting`, `low-load-and-concurrency-baseline`) and `independent-attribution-review` remain honestly failing (`--not-yet-measured` / `--check-verification`) until their server counter exports, lab baseline runs, and independent review are completed.

**Out-of-Scope Finding Retained (R17):** The suspected stale `transactionId` capture on reused `pg` connections in `test/distributed/harness/benchmark-oltp-attempt-capture.js` (lines 132, 188, 302-308, 343) is explicitly excluded because that file is concurrently modified by the active Scenario B Q3 writer (forbidden file). It remains recorded as an open finding in `log.ndjson` (2026-12-01T06:16:12.111Z) and must be verified/repaired separately once Scenario B Q3 settles.

---

## 2. Complete Consumer Census (Verified via Repository Grep)

### Consumers of `joinClientRequestsToServerTelemetry`, `joinSummary`, `joinedPairs`, and `byOperationKind`

| File | Consumed Symbols / Fields | Impact of Repair |
| --- | --- | --- |
| `test/distributed/harness/raw-observation-transaction-telemetry-join.js` | Producer of exported `JOIN_STATE`, `buildJoinSummary`, `joinedPairs`, `candidates` | Single-path exact-only matching (`matchByDirectTransactionId` -> `classifyRemainingUnmatchedCandidates`); both heuristic/positional matchers deleted; `joinSummary` schema unchanged. |
| `test/distributed/harness/raw-observation-transaction-telemetry.js` | Imports `joinClientRequestsToServerTelemetry`; passes `joined.joinedPairs` to `summarizeJoinedByOperationKind` (`byOperationKind`); aggregates `joinSummary` in `sumJoinSummaries` | `byOperationKind` automatically excludes non-exact pairs; `sumJoinSummaries` requires zero schema changes because canonical 3-state `JOIN_STATE` is preserved. |
| `test/distributed/harness/raw-observation-metrics.js` | Passes `summarizeTrialTransactionTelemetry` / `summarizeStrategyTransactionTelemetry` through onto trial and strategy reports (`research-session-summary.json`) | Pass-through only; newly emitted reports carry exact-only `exactJoinedAttempts`/`joinedRequests`/`byOperationKind` with non-exact compatible attempts counted in `ambiguousAttempts`/`ambiguousRequests`. |
| `test/distributed/harness/comparative-landing-tables.js` | Reads `s.exactJoinedAttempts` and `s.totalClientAttempts` from static `data/tidb-comparison/gcp-warm-session-measurements.json` | Renders historical summaries verbatim; historical numbers stay forensic/historical and are not directly comparable with post-repair exact-only counts. |
| `data/tidb-comparison/gcp-warm-session-measurements.json`, `data/tidb-comparison/multi-system-matrix.json` | Historical recorded scalar `exactJoinedAttempts` | Historical artifacts; untouched. |
| `test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js` | Tests `JOIN_STATE`, `joinSummary`, `joinedPairs`, `candidates` | Two superseded absent-`transactionId` expectations updated to `AMBIGUOUS`; duplicate server `transactionId` and no-counts direct `transactionId` tests added. |
| `test/distributed/harness/__tests__/warm-cluster-research-session.test.js` | Section 5B test (lines 1102-1343) and Repairs 1-4 test (lines 1345-1467) | Section 5B fixture updated (+2 lines) to attach matching wire `att.sessionId`/`att.transactionId` so end-to-end trial/strategy aggregation exercises real wire-identified joins; `assert.deepEqual(tt1.joinSummary, ...)` needs zero schema changes. |
| `test/distributed/harness/__tests__/comparative-research-publication.test.js` | Fixture with `exactJoinedAttempts: null, totalClientAttempts: null` | Unaffected. |

### Consumers of `fetchNodeResourceDiagnostics` and `resourceDiagnostics` (Transaction Telemetry)

| File | Consumed Symbols / Fields | Impact of Repair |
| --- | --- | --- |
| `test/distributed/harness/raw-observation-transaction-telemetry.js` | Sole producer, validator, and trial/strategy aggregator of transaction-telemetry `resourceDiagnostics` and `postMeasurementResourceDiagnostics` | All sites updated atomically to preserve typed `status: 'measured' | 'unavailable'` and `state`, retain `preWindowResourceDiagnostics`, prevent follower substitution when coordinator is unavailable, preserve unavailable strategy summaries, and validate `node.resourceDiagnostics`. |
| `test/distributed/harness/benchmark-scenario-a-run.js` | Calls `captureWindowAlignedPreMeasurementCursor` and `captureWindowAlignedPostMeasurementDiagnostics` and passes the result opaquely | Opaque pass-through; gains typed unavailability visibility with zero edits needed. |
| `test/distributed/harness/raw-observation-research-fields.js` | Calls `validateTransactionTelemetryObservation` inside `validateResearchSessionRunFields` | Automatically enforces typed `node.resourceDiagnostics` via `validateRunRecord`. |
| `test/distributed/harness/__tests__/warm-cluster-research-session.test.js` | Asserts `alignedWindow.postMeasurementResourceDiagnostics['10.0.0.1'].sampleIntervalMs === 82800` on healthy 200 response | Stays green (healthy payload still carries `sampleIntervalMs: 82800`, plus `status: 'measured'`, `state: 'ANSWERED'`). |
| `data/` | Zero occurrences of `resourceDiagnostics` | No historical data migration needed. |

---

## 3. Contract-First Transition Record Checklist

### 3.1 Producer and Consumer Symbols

- **Join unit:**
  - Producers: client attempt records via `buildBenchmarkAttemptRecord` (`test/distributed/harness/benchmark-operation-outcome.js`), carrying `sessionId`, `transactionId`, `timeline`, `outcome`; server telemetry samples via `createTransactionTelemetry` / `finalizeTransactionTelemetry` (`src/query/distributed/distributed-transaction-telemetry.js`) exported through `src/diagnostics/transaction-telemetry-collection.js` carrying `identity: {sessionId, transactionId, transactionEpoch}`, `outcome`, `writeStatementCount`, `readStatementCount`, `operations`, `metadata`, `accounting`.
  - Canonical join owner: `joinClientRequestsToServerTelemetry` and exported `JOIN_STATE` in `test/distributed/harness/raw-observation-transaction-telemetry-join.js`.
  - Consumers: `summarizeTrialTransactionTelemetry`, `summarizeJoinedByOperationKind`, `sumJoinSummaries`, `summarizeStrategyTransactionTelemetry` in `test/distributed/harness/raw-observation-transaction-telemetry.js`, surfaced through `raw-observation-metrics.js`.
- **Resource-read unit:**
  - Producer: node admin HTTP endpoint `GET /api/admin/diagnostics/services` (`src/entrypoint-runtime-admin-composition.js` -> `diagnostics.resources.latest`).
  - Canonical collector/validator/summarizer owner: `fetchNodeResourceDiagnostics`, `capturePreWindowNodeCursor`, `captureWindowAlignedPostMeasurementDiagnostics`, `attachOptionalResourceDiagnostics`, `validateTransactionTelemetryObservation`, `summarizeTrialResourceDiagnostics`, `aggregateStrategyResourceDiagnostics`, `summarizeStrategyTransactionTelemetry` in `test/distributed/harness/raw-observation-transaction-telemetry.js`.
  - Consumers: `benchmark-scenario-a-run.js` (opaque pass-through), `raw-observation-research-fields.js` / `raw-observation-record.js` (`validateRunRecord`), `raw-observation-metrics.js`.

### 3.2 Owner-Defined Shape

- **`JOIN_STATE` (canonical 3-state enum exported by `raw-observation-transaction-telemetry-join.js`):**
  ```js
  const JOIN_STATE = Object.freeze({
    EXACT: 'exact',
    AMBIGUOUS: 'ambiguous',
    UNMATCHED: 'unmatched',
  });
  ```
- **`joinSummary` shape (unchanged schema):**
  - Preserves exact partition invariants:
    - `exactJoinedAttempts + ambiguousAttempts + unmatchedAttempts === totalClientAttempts`
    - `exactJoinedRequests + ambiguousRequests + unmatchedRequests === totalFinalAttemptRequests`
    - `joinedAttempts === exactJoinedAttempts`
    - `joinedRequests === exactJoinedRequests`
    - `joinedPairs.length === exactJoinedAttempts`
    - `joinedAttemptsByOutcome.committed + joinedAttemptsByOutcome.rolledBack === exactJoinedAttempts`
- **Per-node `resourceDiagnostics` shape (owned by `raw-observation-transaction-telemetry.js`, reusing `TRANSACTION_TELEMETRY_STATUS` and `TRANSACTION_TELEMETRY_NODE_STATE`):**
  - Measured: `{status: 'measured', state: 'ANSWERED', sampleId, sampleIntervalMs, eventLoopDelayMs, eventLoopUtilizationPercent, mainThreadCpuPercent, processCpuCores, hostCpuUtilizationPercent, writeBytesDelta, writeBytesPerSec}`.
  - Unavailable: `{status: 'unavailable', state: 'UNAVAILABLE' | 'HTTP_REFUSED' | 'TIMED_OUT' | 'MALFORMED' | 'UNREACHABLE', ...(httpStatus?), ...(reason?), ...(error?)}`.
  - Validated when present on `observations.transactionTelemetry.nodes[i].resourceDiagnostics` by `validateTransactionTelemetryObservation`.
- **Pre-window cursor (`capturePreWindowNodeCursor`):**
  - When `collectServiceDiagnostics: true`, retains `preWindowResourceDiagnostics` with the exact typed outcome above.
- **Trial `resourceDiagnostics` summary shape (`summarizeTrialResourceDiagnostics`):**
  - Identifies `coordinator` across **all** `withDiag` nodes by highest `sampleCount` (never excluding an unavailable coordinator in favor of a follower).
  - When `coordinator.resourceDiagnostics.status !== 'measured'`, all five `coordinator*` metric fields (`coordinatorSampleIntervalMs`, `coordinatorEventLoopDelayMs`, `coordinatorEventLoopUtilizationPercent`, `coordinatorMainThreadCpuPercent`, `coordinatorWriteBytesDelta`) are explicitly `null`.
  - Computes `clusterMeanEventLoopDelayMs` and `clusterMeanEventLoopUtilizationPercent` strictly over `measured` nodes.
  - Reports `status: measuredNodes.length > 0 ? 'measured' : 'unavailable'`, `unavailableNodeCount`, and all `nodes` (both measured and unavailable).
- **Strategy `resourceDiagnostics` summary shape (`aggregateStrategyResourceDiagnostics` / `summarizeStrategyTransactionTelemetry`):**
  - Consumes all `telemetries` (including `txTelemetry.status === 'unavailable'` trials) and is emitted on both the `measured.length === 0` and `measured.length > 0` branches.
  - Reports `status: measuredEntries.length > 0 ? 'measured' : 'unavailable'` and `unavailableTrialCount`; computes means/medians strictly over `measuredEntries` (or `null` when all trials are unavailable).

### 3.3 Identity and Generation

- **Join unit:**
  - Exact join authority requires a **unique** non-warmup server sample with `sample.identity.transactionId === candidate.transactionId`, matching `outcome`, and no conflicting explicit `sessionId` (`hasConflictingIdentity`).
  - Duplicate non-warmup server `transactionId`s are excluded from `EXACT` and fall through to `AMBIGUOUS`.
  - An exact wire `transactionId` match without client statement counts (`!candidate.hasCounts`) is never vetoed by `matchesHeuristicKindCounts`.
  - `sessionId`, `serverConnectionId`, and `workerId` alone never establish `EXACT` transaction identity; compatible ID-absent attempts classify as `AMBIGUOUS`.
- **Resource-read unit:**
  - Keyed by node `address` and `nodeId` from pre/post-window role descriptors; preserves `httpStatus`, `reason`, and `error` per node.

### 3.4 Ordering

- **Join unit (R11 single execution path):**
  1. Sort server samples by `(startedAtMonotonicMs, completionSequence)`.
  2. `matchByDirectTransactionId`: index non-warmup server samples with unique `transactionId` -> match compatible candidates carrying `transactionId` as `JOIN_STATE.EXACT` -> claim `usedSamples` and `joinedByAttemptKey`.
  3. `classifyRemainingUnmatchedCandidates`: classify remaining candidates against unused non-warmup samples using `isCompatibleAttemptSample` -> `JOIN_STATE.AMBIGUOUS` (if any compatible sample exists) or `JOIN_STATE.UNMATCHED`.
  4. `partitionWarmupAndMeasurementSamples`: unchanged warmup/measurement partitioning.
- **Resource-read unit:**
  - Pre-window priming read precedes the measurement window and retains `preWindowResourceDiagnostics` on the pre-window cursor; post-window read runs after the measurement window.

### 3.5 Absent Versus Unavailable

- **Join unit:**
  - Missing `transactionId` is never a contradiction (`hasConflictingIdentity` returns `false`) and never promoted to `EXACT`: compatible ID-absent attempts become `AMBIGUOUS` (excluded from `joinedPairs` and `byOperationKind` sums), and incompatible/sample-less attempts become `UNMATCHED`.
- **Resource-read unit:**
  - Absent collection (`collectServiceDiagnostics: false` with no window-aligned diagnostics) remains omitted / `null`.
  - Failed collection (thrown error, timeout, HTTP 404/5xx, or HTTP 200 missing `diagnostics.resources.latest.process`) produces an explicit `{status: 'unavailable', state, ...}` outcome retained across pre-window cursor, `postMeasurementResourceDiagnostics`, `nodes[i].resourceDiagnostics`, trial summary, and strategy summary.

### 3.6 Durable Commit

- Not applicable: both modules are offline/harness observation collectors and summarizers. No product persistence point is modified.

### 3.7 Retained Obligations

- No runtime lease, permit, transaction record, or recovery obligation changes. Sample single-use accounting (`usedSamples`) and `withoutSampleCount` visibility are preserved.

### 3.8 Canonical Wake and Cleanup

- **Join unit:** Pure synchronous single-pass identity match + ambiguity classification over retained observations.
- **Resource-read unit:** Reuses existing `fetchHttpJson` / `defaultLocalFetchHttpJson` timeout and `AbortController` cleanup (`finally { clearTimeout(timer); }`).

---

## 4. Applied Repair Summary (Phase 2)

1. **`test/distributed/harness/raw-observation-transaction-telemetry-join.js`:**
   - Deleted legacy heuristic/positional matchers and helpers (`resolveClientSessionKey`, `compareCandidateOrder`, `alignGroupToTrailingSamples`, `groupUnmatchedCandidatesByKey`, `groupUnmatchedSamplesBySession`, `buildCompatibleSessionAlignment`, `matchByExactSessionId`, `isUniquelyBestPairing`, `collectCompatibleSessionPairings`, `matchByDeterministicSessionGroups`) and unused `sessionGroupKey` / `arrayEvery`.
   - Exported canonical 3-state `JOIN_STATE`.
   - Added `indexUniqueNonWarmupSamplesByTxId` so duplicate non-warmup server `transactionId`s are excluded from `EXACT` and fall through to `AMBIGUOUS`.
   - Added `hasMatchingTransactionId` in `isCompatibleAttemptSample` so an exact wire `transactionId` match without client counts (`!candidate.hasCounts`) is not vetoed by `matchesHeuristicKindCounts`.
2. **`test/distributed/harness/raw-observation-transaction-telemetry.js`:**
   - Added `VALID_TELEMETRY_NODE_STATES` and `validateNodeResourceDiagnostics` called from `validateTransactionTelemetryObservation`.
   - Updated `fetchNodeResourceDiagnostics` to return `{status: 'measured', state: 'ANSWERED', ...}` on valid 200 responses and `{status: 'unavailable', state, ...}` on non-200, malformed, 404, timeout, and thrown errors (zero `return null`).
   - Updated `capturePreWindowNodeCursor` to retain `preWindowResourceDiagnostics` when `collectServiceDiagnostics` is true.
   - Updated `summarizeTrialResourceDiagnostics` to select `coordinator` across all `withDiag` nodes, emit `null` for `coordinator*` metrics when coordinator is unavailable (never substituting a follower), compute `clusterMean*` strictly over `measured` nodes, and emit `status`, `unavailableNodeCount`, and all `nodes`.
   - Updated `aggregateStrategyResourceDiagnostics` and `summarizeStrategyTransactionTelemetry` to consume all `telemetries` and retain `resourceDiagnostics` even when `measured.length === 0`.

---

## 5. Superseded Test Expectations (R09)

No sealed or closed Quest record is weakened or reinterpreted:

1. **`test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js` (lines 136-156):**
   - Origin: Direct change `solve/changes/telemetry-identity-20261129/review.md` (not a sealed Quest; its reviewer explicitly noted at lines 115-116 that ID-absent sequence association is not established transaction identity).
   - `{transactionId: 'transaction-1'}` retains `exactJoinedAttempts: 1` (`JOIN_STATE.EXACT`).
   - `{}` and `{sessionId: 'session-1'}` superseded to assert `exactJoinedAttempts: 0`, `ambiguousAttempts: 1`, `joinedPairs.length: 0`, `candidates[0].joinState === JOIN_STATE.AMBIGUOUS`.
2. **`test/distributed/harness/__tests__/warm-cluster-research-session.test.js` (Section 5B, lines 1206-1210):**
   - Added matching wire `att.sessionId` and `att.transactionId` (+2 lines; 1492/1500 lines) onto Section 5B's mock client attempts so Section 5B exercises real wire-identified joins across trial/strategy aggregation with unchanged `joinSummary` assertions.

---

## 6. Risks

- **Downstream research report field semantics:** Post-repair runs whose client attempts lack wire `transactionId` (including any run affected by the deferred `benchmark-oltp-attempt-capture.js` stale-txId issue) will report `exactJoinedAttempts: 0` and non-zero `ambiguousAttempts` (or `unmatchedAttempts` on stale-ID contradiction). Historical rows in `data/tidb-comparison/gcp-warm-session-measurements.json` remain untouched forensic records and cannot be compared directly to post-repair exact join counts.
- **File-size headroom:** `warm-cluster-research-session.test.js` is 1492 lines (threshold 1500); `raw-observation-transaction-telemetry-join.js` shrank from 870 to 717 lines; `raw-observation-transaction-telemetry.js` is ~1420 lines (threshold 1500).

---

## 7. Writable Path List (Exact)

- `test/distributed/harness/raw-observation-transaction-telemetry-join.js`
- `test/distributed/harness/raw-observation-transaction-telemetry.js`
- `test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js`
- `test/distributed/harness/__tests__/raw-observation-transaction-telemetry.test.js`
- `test/distributed/harness/__tests__/warm-cluster-research-session.test.js`
- `scripts/quest-evidence/scenario-a-transaction-cost-attribution.js`
- `solve/quests/scenario-a-transaction-cost-attribution/evidence/`
- `test/shards/primary-classes.json`
- `test/shards/resource-classes.json`
- `test/shards/subsystem-classes.json`

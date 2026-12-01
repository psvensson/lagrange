#!/usr/bin/env node
/**
 * Evidence producer for the scenario-a-transaction-cost-attribution (A1) Quest.
 *
 * Deterministic harness-fidelity receipts run anchored subtest patterns against
 * focused unit witnesses in test/distributed/harness/__tests__/. Receipts that
 * require server-side counter exports or physical-lab / warm-cluster runs fail
 * honestly via --not-yet-measured until their retained evidence exists;
 * independent-attribution-review reads the Quest log through the shared
 * verification check.
 */
import {runQuestEvidenceHarness} from './harness-runtime.js';
import {CHECK_VERIFICATION_FLAG, exitWithQuestVerification} from './verification-check.js';

const QUEST_ID = 'scenario-a-transaction-cost-attribution';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;
const SCRIPT = `scripts/quest-evidence/${QUEST_ID}.js`;
const JOIN_WITNESS =
  'test/distributed/harness/__tests__/raw-observation-transaction-telemetry-join.test.js';
const RESOURCE_WITNESS =
  'test/distributed/harness/__tests__/raw-observation-transaction-telemetry.test.js';
const NOT_YET_MEASURED_FLAG = '--not-yet-measured';
const EXIT_NOT_MEASURED = 1;
const EXIT_UNKNOWN_RECEIPT = 2;

const NOT_YET_MEASURED = Object.freeze({
  'per-class-critical-path-and-replicated-work-census':
    'Requires live 5-class Scenario A baseline run plus missing participant-side RPC service ' +
    'spans/target-leader identity, per-table metadata mutation counts, and per-transaction CDC ' +
    'fanout telemetry',
  'actual-rpc-fsync-and-replay-counters':
    'Requires exporting Raft getDurableSyncStats through node diagnostics, separating/exporting ' +
    'SQLite stage/prepare/apply execution counts (and fixing fastReplayedOperations), and ' +
    'measuring under real multi-node execution',
  'instrumentation-cost-and-outcome-accounting':
    'Requires paired identical-workload lab/warm-cluster measurement comparing lightweight ' +
    'aggregate counters against bounded detailed sampling without disabling audit/accounting',
  'low-load-and-concurrency-baseline':
    'Requires physical 3-host lab / warm-cluster baseline across low-load and concurrency points ' +
    'with exact wire transaction-ID joins (and resolution of deferred benchmark-oltp-attempt-' +
    'capture.js stale-txId investigation after Scenario B Q3)',
});

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) {
  exitWithQuestVerification(QUEST_ID);
}

const notMeasuredIndex = process.argv.indexOf(NOT_YET_MEASURED_FLAG);
if (notMeasuredIndex >= 0) {
  const id = process.argv[notMeasuredIndex + 1];
  if (!Object.hasOwn(NOT_YET_MEASURED, id)) {
    process.stderr.write(`${id}: not a not-yet-measured receipt of ${QUEST_ID}\n`);
    process.exit(EXIT_UNKNOWN_RECEIPT);
  }
  process.stderr.write(`${id}: not yet measured (${NOT_YET_MEASURED[id]})\n`);
  process.exit(EXIT_NOT_MEASURED);
}

const receipts = Object.freeze([
  Object.freeze({
    id: 'canonical-workload-and-exact-attempt-join',
    testFile: JOIN_WITNESS,
    testNamePattern: '^canonical-workload-and-exact-attempt-join: .*$',
    expectedTests: 6,
    detail: 'Single-path exact transactionId join: only unique direct transactionId identity ' +
      'matches join as exact and enter attribution sums; positional/count-heuristic ID-absent ' +
      'attempts and duplicate server transactionIds classify as ambiguous; wire transactionId ' +
      'positive controls (with and without client counts) and identity-contradiction negative ' +
      'control remain intact',
  }),
  Object.freeze({
    id: 'resource-diagnostics-typed-unavailability',
    testFile: RESOURCE_WITNESS,
    testNamePattern: '^resource-diagnostics-typed-unavailability: .*$',
    expectedTests: 6,
    detail: 'Node resource-diagnostics fetch failures (thrown transport error, HTTP 404/503, ' +
      'timeout, malformed payload) produce explicit typed unavailable outcomes across pre/post ' +
      'window capture, run-record validation, trial summaries (never substituting follower ' +
      'metrics for an unavailable coordinator), and strategy aggregation while healthy 200 ' +
      'responses retain measured metrics',
  }),
  ...Object.keys(NOT_YET_MEASURED).map((id) => Object.freeze({
    id,
    command: `node ${SCRIPT} ${NOT_YET_MEASURED_FLAG} ${id}`,
    detail: `not yet measured: ${NOT_YET_MEASURED[id]}`,
  })),
  Object.freeze({
    id: 'independent-attribution-review',
    command: `node ${SCRIPT} ${CHECK_VERIFICATION_FLAG}`,
    detail: 'An approving independent subagent verification recorded in log.ndjson newer ' +
      'than the last attempt',
  }),
]);

runQuestEvidenceHarness({
  questId: QUEST_ID,
  outputFile: OUTPUT_FILE,
  receipts,
});

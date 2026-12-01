#!/usr/bin/env node
/**
 * Evidence harness for Quest scenario-a-raft-durability-and-scheduling-efficiency (A6).
 *
 * Runs every declared deterministic control and census witness through the
 * shared harness runtime, checks independent verification in log.ndjson, and
 * keeps lab/measurement-dependent receipts honestly failing until retained
 * physical-lab evidence is produced and evaluated.
 */
import {runQuestEvidenceHarness} from './harness-runtime.js';
import {CHECK_VERIFICATION_FLAG, exitWithQuestVerification} from './verification-check.js';

const QUEST_ID = 'scenario-a-raft-durability-and-scheduling-efficiency';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;
const SCRIPT = `scripts/quest-evidence/${QUEST_ID}.js`;
const NOT_YET_MEASURED_FLAG = '--not-yet-measured';
const EXIT_NOT_MEASURED = 1;
const EXIT_UNKNOWN_RECEIPT = 2;

const NOT_YET_MEASURED = Object.freeze({
  'measured-batching-or-scheduling-reduction':
    'Requires physical 3-host lab Scenario A census measurement using the ' +
    'host Raft durability census and raft_ready_persist watchdog sync section, ' +
    'followed by either a measured reduction or an evidence-based rule-out ' +
    '(solve/specs/scenario-a-sustained-throughput-and-latency/requirements.md §3).',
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
    id: 'actual-ready-entry-sync-and-queue-census',
    testFile: 'test/raft/raft-rs-backend/raft-durability-census.test.js',
    detail: 'Host-level Raft durability & scheduling census exported via ' +
      'ResourceDiagnosticsSampler (GET /api/admin/diagnostics/services) and ' +
      'raft_ready_persist watchdog sync section match durable-commit-observer ' +
      'truth across Ready kinds, proposal batching, follower inbound bursts, ' +
      'apply slices, and explicit WAL checkpoints.',
  }),
  Object.freeze({
    id: 'measured-batching-or-scheduling-reduction',
    command: `node ${SCRIPT} ${NOT_YET_MEASURED_FLAG} measured-batching-or-scheduling-reduction`,
    detail: `not yet measured: ${NOT_YET_MEASURED['measured-batching-or-scheduling-reduction']}`,
  }),
  Object.freeze({
    id: 'ready-durability-ordering-and-failure-controls',
    testFile: 'test/raft/raft-rs-backend/durable-commit-sync.test.js',
    detail: 'Synced-before-send ordering, FULL vs NORMAL vs empty Ready commit ' +
      'durability, snapshot FULL commit, rollback/restore on throw, nested refusal, ' +
      'and lifecycle FULL commits remain intact.',
  }),
  Object.freeze({
    id: 'bounded-fairness-and-generation-fences',
    testFile: 'test/raft/raft-rs-backend/inbound-drain-owned-timer.test.js',
    detail: 'Shared-clock inbound drain 32/64/16ms bounds, FIFO rotation, ' +
      'foreground timer interleaving, and runtime-replacement generation fences ' +
      'remain intact.',
  }),
  Object.freeze({
    id: 'native-restart-and-foreground-progress',
    testFile: 'test/raft/raft-rs-backend/restart-from-durable-record.test.js',
    detail: 'Native restart reconstructs exact durable Raft state from disk ' +
      'without cache/service leakage and preserves the restore-path import-closure fence.',
  }),
  Object.freeze({
    id: 'independent-raft-review',
    command: `node ${SCRIPT} ${CHECK_VERIFICATION_FLAG}`,
    detail: 'An approving independent subagent verification recorded in log.ndjson ' +
      'newer than the last attempt.',
  }),
]);

runQuestEvidenceHarness({
  questId: QUEST_ID,
  outputFile: OUTPUT_FILE,
  receipts,
});

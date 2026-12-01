#!/usr/bin/env node
// Evidence harness for Quest scenario-a-conflict-footprint-and-retry-cost (A5C).
// Re-executes the focused PK-prefix span conflict footprint witnesses and checks
// the solve store for an approving independent verification.

import {runQuestEvidenceHarness} from './harness-runtime.js';
import {
  CHECK_VERIFICATION_FLAG,
  exitIfNotYetMeasured,
  exitWithQuestVerification,
} from './verification-check.js';

const QUEST_ID = 'scenario-a-conflict-footprint-and-retry-cost';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;
const WITNESS = 'test/partition/scenario-a-conflict-footprint-and-retry-cost.test.js';
const NOT_YET_MEASURED = Object.freeze({});

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) {
  exitWithQuestVerification(QUEST_ID);
}
exitIfNotYetMeasured(QUEST_ID, NOT_YET_MEASURED);

const receipts = Object.freeze([
  Object.freeze({
    id: 'conflicts-attributed-to-exact-dependency',
    testFile: WITNESS,
    testNamePattern: '^conflicts-attributed-to-exact-dependency: .*$',
    expectedTests: 1,
    detail: 'Attributes exact PK keys, canonical PK-prefix spans for DELIVERY_MARK_LINES, ' +
      'DELIVERY_OLDEST_NEW_ORDER, and DELIVERY_LINES, and unscoped partition-wide footprints ' +
      'through real PartitionService sessions.',
  }),
  Object.freeze({
    id: 'disjoint-rows-progress-true-conflicts-refused',
    testFile: WITNESS,
    testNamePattern: '^disjoint-rows-progress-true-conflicts-refused: .*$',
    expectedTests: 1,
    detail: 'Proves disjoint delivery/new_order transactions commit cleanly in both orders ' +
      'while true exact-key, prefix-overlap, phantom, and unscoped conflicts stay refused (40001).',
  }),
  Object.freeze({
    id: 'generation-and-range-safety',
    testFile: WITNESS,
    testNamePattern: '^generation-and-range-safety: .*$',
    expectedTests: 1,
    detail: 'Verifies file-backed reopen hydration of PREPARED prefix spans and v2 generation ' +
      'history, non-leading range/PK-mutation safety, and fail-closed validationText decoding.',
  }),
  Object.freeze({
    id: 'retry-and-reservation-lifetime-controls',
    testFile: WITNESS,
    testNamePattern: '^retry-and-reservation-lifetime-controls: .*$',
    expectedTests: 1,
    detail: 'Enforces the 64-tuple footprint bound, rollback claim release, FIFO wakeup of ' +
      'overlapping waiters, immediate progress of disjoint writers, and idle history pruning.',
  }),
  Object.freeze({
    id: 'real-attempt-amplification-reduction',
    testFile: WITNESS,
    testNamePattern: '^real-attempt-amplification-reduction: .*$',
    expectedTests: 1,
    detail: 'Measures true conflicts, disjoint false conflicts, total attempts, retry elapsed, ' +
      'and committed completions separately across concurrent multi-district delivery+new_order.',
  }),
  Object.freeze({
    id: 'independent-conflict-review',
    command: `node scripts/quest-evidence/${QUEST_ID}.js ${CHECK_VERIFICATION_FLAG}`,
    detail: 'An approving subagent verification newer than the last attempt, ' +
      'read through the solve store owner.',
  }),
]);

runQuestEvidenceHarness({questId: QUEST_ID, outputFile: OUTPUT_FILE, receipts});

#!/usr/bin/env node
import {runQuestEvidenceHarness} from './harness-runtime.js';
import {
  CHECK_VERIFICATION_FLAG,
  exitWithQuestVerification,
} from './verification-check.js';

const QUEST_ID = 'scenario-b-native-nested-call-custody';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;
const WITNESS = 'test/service/scenario-b-native-nested-call-custody.test.js';

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) {
  exitWithQuestVerification(QUEST_ID);
}

const receipts = Object.freeze([
  Object.freeze({
    detail:
      'A partition-level executing WASI Call Cell discovers child selector ' +
      'keys from its actual batch rows, initiates declared multi-hop nested ' +
      'calls via WIT call-bounded through CallCellInvoker, consumes reduced ' +
      'child results, and records full parent/child custody trace metadata.',
    expectedTests: 1,
    id: 'native-child-origin-and-reduced-result',
    testFile: WITNESS,
    testNamePattern: '^R1 .*$',
  }),
  Object.freeze({
    detail:
      'Shared request-wide nested call count, depth, cycle, duplicate-branch, ' +
      'outbound policy, argument validation, partial byte, and deadline ' +
      'budgets compose across parent and child hops without resetting.',
    expectedTests: 1,
    id: 'shared-budget-policy-and-deadline',
    testFile: WITNESS,
    testNamePattern: '^R2 .*$',
  }),
  Object.freeze({
    detail:
      'Shard-qualified parent/child causal identities, parameter digest ' +
      'fences, tenant/generation authority, independent shard-local SQLite ' +
      'WAL read views, and keyed direct-call replay hold end to end.',
    expectedTests: 1,
    id: 'identity-read-view-and-replay',
    testFile: WITNESS,
    testNamePattern: '^R3 .*$',
  }),
  Object.freeze({
    detail:
      'Warm component slot pools make progress when all initial slots are ' +
      'occupied by parents waiting on descendant host calls, scale down ' +
      'cleanly after completion, and fail closed with BUDGET_EXHAUSTED ' +
      'when parent-hold reserve capacity is exhausted.',
    expectedTests: 1,
    id: 'pool-progress-under-saturation',
    testFile: WITNESS,
    testNamePattern: '^R4 .*$',
  }),
  Object.freeze({
    detail:
      'Child failure, child deadline expiry, parent cancellation, late ' +
      'responses, route/fence staleness, and runtime shutdown deterministically ' +
      'abort in-flight descendants, fence paged progress, and release buffers.',
    expectedTests: 1,
    id: 'failure-cancel-and-cleanup',
    testFile: WITNESS,
    testNamePattern: '^R5 .*$',
  }),
  Object.freeze({
    command:
      `node scripts/quest-evidence/${QUEST_ID}.js ${CHECK_VERIFICATION_FLAG}`,
    detail:
      'An approving independent subagent verification newer than the last ' +
      'attempt, read through the solve store owner.',
    id: 'independent-owner-review',
  }),
]);

runQuestEvidenceHarness({
  outputFile: OUTPUT_FILE,
  questId: QUEST_ID,
  receipts,
});

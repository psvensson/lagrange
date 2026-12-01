#!/usr/bin/env node
// Evidence harness for Quest scenario-a-observational-bookkeeping-detachment (A2).
// Declares all six requiredReceipts from quest.json and re-executes their
// focused witnesses through harness-runtime.js.

import {runQuestEvidenceHarness} from './harness-runtime.js';
import {CHECK_VERIFICATION_FLAG, exitWithQuestVerification} from './verification-check.js';

const QUEST_ID = 'scenario-a-observational-bookkeeping-detachment';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;
const WITNESS_FILE = 'test/query/scenario-a-observational-bookkeeping-detachment.test.js';

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) {
  exitWithQuestVerification(QUEST_ID);
}

const receipts = Object.freeze([
  Object.freeze({
    id: 'producer-consumer-and-authority-census',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2-Census: .*$',
    expectedTests: 1,
    detail: 'Proves sql_write_operations has zero authoritative production readers while sql_transactions remains authoritative for recovery.',
  }),
  Object.freeze({
    id: 'delayed-failed-telemetry-does-not-block-business-result',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2-W1(a|b|c).*$',
    expectedTests: 3,
    detail: 'Proves held or rejected sql_write_operations persistence never delays or breaks exact COMMIT or ROLLBACK answers.',
  }),
  Object.freeze({
    id: 'bounded-backpressure-drain-and-loss-accounting',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2-W2(a|b).*$',
    expectedTests: 2,
    detail: 'Proves write-statement admission and shutdown do not block behind held transactional sql_write_operations bookkeeping while non-transactional failed-write tracking retains bounded shutdown drain.',
  }),
  Object.freeze({
    id: 'durable-decision-and-recovery-controls',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2-Control-C[1-4].*$',
    expectedTests: 4,
    detail: 'Proves held decision and manifest-freeze updates still block COMMIT, crash recovery preserves exact outcomes, and routine transactions emit zero logs-p1 mutations.',
  }),
  Object.freeze({
    id: 'replicated-mutation-reduction',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2-W3[a-c]: .*$',
    expectedTests: 3,
    detail: 'Proves NEW_ORDER, PAYMENT, and 35-write transactions emit zero replicated sql_write_operations proposals while preserving registration, manifestFreeze, and decision proposals.',
  }),
  Object.freeze({
    id: 'independent-transaction-review',
    command: `node scripts/quest-evidence/${QUEST_ID}.js ${CHECK_VERIFICATION_FLAG}`,
    detail: 'An approving independent subagent verification newer than the last attempt.',
  }),
]);

runQuestEvidenceHarness({questId: QUEST_ID, outputFile: OUTPUT_FILE, receipts});

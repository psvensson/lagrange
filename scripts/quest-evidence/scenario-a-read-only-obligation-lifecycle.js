#!/usr/bin/env node
// Evidence harness for Quest scenario-a-read-only-obligation-lifecycle (A2R).
// Declares all six requiredReceipts from quest.json and re-executes their
// focused witnesses through harness-runtime.js.

import {runQuestEvidenceHarness} from './harness-runtime.js';
import {CHECK_VERIFICATION_FLAG, exitWithQuestVerification} from './verification-check.js';

const QUEST_ID = 'scenario-a-read-only-obligation-lifecycle';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;
const WITNESS_FILE = 'test/query/scenario-a-read-only-obligation-lifecycle.test.js';

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) {
  exitWithQuestVerification(QUEST_ID);
}

const receipts = Object.freeze([
  Object.freeze({
    id: 'read-only-durable-obligation-census',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2R-Census: .*$',
    expectedTests: 1,
    detail: 'Proves pure read-only transactions hold zero durable participant obligations and emit zero sql_transactions mutations while writes and locking reads retain durable obligations.',
  }),
  Object.freeze({
    id: 'reduced-read-only-replicated-work',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2R-W1[a-c]: .*$',
    expectedTests: 3,
    detail: 'Proves order_status, stock_level, empty BEGIN/COMMIT, and read-only ROLLBACK execute with zero coordinator-table proposals, zero consensus rounds, and bounded coordinator workflow eviction.',
  }),
  Object.freeze({
    id: 'read-to-write-and-locking-promotion-fence',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2R-Control-P([1-4]|1-Explicit): .*$',
    expectedTests: 5,
    detail: 'Proves SELECT FOR UPDATE (durableBeforePrepare), read-to-write promotion (preserving BEGIN-minted epoch and begin gate), direct AUTHORITATIVE enlistment, concurrent single-flight registration deduplication, and NEW_ORDER/PAYMENT write shapes preserve durable registration, manifest freeze, and decision fences.',
  }),
  Object.freeze({
    id: 'isolation-and-public-outcome-parity',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2R-Control-I[1-2]: .*$',
    expectedTests: 2,
    detail: 'Proves exact public COMMIT/ROLLBACK/telemetry parity, expired-budget TIMEOUT fail-closed behavior, real-participant isolation, and immediate volatile read-only session release across COMMIT, ROLLBACK, cancel, and closeSession.',
  }),
  Object.freeze({
    id: 'failure-release-and-recovery',
    testFile: WITNESS_FILE,
    testNamePattern: '^A2R-Control-F[1-4]: .*$',
    expectedTests: 4,
    detail: 'Proves closed/aborted BEGIN disposal, unwired persistence refusal, crash/restart and expired-budget sweep cleanup, deferred registration ID-collision/persistence-failure fail-closed abort without re-minting, and advancedTransactionRow promotion handoff without commit-point poisoning.',
  }),
  Object.freeze({
    id: 'independent-lifecycle-review',
    command: `node scripts/quest-evidence/${QUEST_ID}.js ${CHECK_VERIFICATION_FLAG}`,
    detail: 'An approving independent subagent verification newer than the last attempt.',
  }),
]);

runQuestEvidenceHarness({questId: QUEST_ID, outputFile: OUTPUT_FILE, receipts});

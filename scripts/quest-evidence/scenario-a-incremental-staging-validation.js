#!/usr/bin/env node
// Evidence harness for Quest scenario-a-incremental-staging-validation (A5S).
// Re-executes the focused staging validation witnesses and checks the solve
// store for an approving independent verification.

import {runQuestEvidenceHarness} from './harness-runtime.js';
import {CHECK_VERIFICATION_FLAG, exitWithQuestVerification} from './verification-check.js';

const QUEST_ID = 'scenario-a-incremental-staging-validation';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;
const WITNESS = 'test/partition/scenario-a-incremental-staging-validation.test.js';

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) {
  exitWithQuestVerification(QUEST_ID);
}

const receipts = Object.freeze([
  Object.freeze({
    id: 'actual-stage-prepare-apply-execution-census',
    testFile: WITNESS,
    testNamePattern: '^actual-stage-prepare-apply-execution-census: .*$',
    expectedTests: 1,
    detail: 'Counts real better-sqlite3 Statement executions across staging, PREPARE dry run, ' +
      'and COMMIT apply; verifies fastReplayedOperations fidelity against observed compiled runs ' +
      'and reports staged-SQL AST re-parse counts for A1.',
  }),
  Object.freeze({
    id: 'nonquadratic-or-measured-replay-reduction',
    testFile: WITNESS,
    testNamePattern: '^nonquadratic-or-measured-replay-reduction: .*$',
    expectedTests: 1,
    detail: 'Proves staging SQLite executions stay linear (<= 2N + c) for N=10 disjoint stock ' +
      'updates and read+update loops with interleaved disjoint commits.',
  }),
  Object.freeze({
    id: 'dependent-and-disjoint-read-own-writes',
    testFile: WITNESS,
    testNamePattern: '^dependent-and-disjoint-read-own-writes: .*$',
    expectedTests: 1,
    detail: 'Preserves read-your-own-writes on dependent rows and advances ' +
      'lastValidatedGeneration after successful replayed reads.',
  }),
  Object.freeze({
    id: 'schema-generation-and-replay-divergence',
    testFile: WITNESS,
    testNamePattern: '^schema-generation-and-replay-divergence: .*$',
    expectedTests: 1,
    detail: 'Interleaved conflicting commits, schema changes, and unscoped commits force ' +
      'canonical full replay and preserve STALE_READ and REPLAY_DIVERGED.',
  }),
  Object.freeze({
    id: 'bounded-resource-and-recovery-proof',
    testFile: WITNESS,
    testNamePattern: '^bounded-resource-and-recovery-proof: .*$',
    expectedTests: 1,
    detail: 'Bounded generation history eviction falls back to full replay, staging replay ' +
      'bounds hold, and file-backed SQLite reopen commits linearly.',
  }),
  Object.freeze({
    id: 'independent-staging-review',
    command: `node scripts/quest-evidence/${QUEST_ID}.js ${CHECK_VERIFICATION_FLAG}`,
    detail: 'An approving subagent verification newer than the last attempt, ' +
      'read through the solve store owner.',
  }),
]);

runQuestEvidenceHarness({questId: QUEST_ID, outputFile: OUTPUT_FILE, receipts});

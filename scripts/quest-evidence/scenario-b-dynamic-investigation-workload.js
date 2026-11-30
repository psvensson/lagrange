#!/usr/bin/env node
import {runQuestEvidenceHarness} from './harness-runtime.js';
import {CHECK_VERIFICATION_FLAG, exitWithQuestVerification} from './verification-check.js';

const QUEST_ID = 'scenario-b-dynamic-investigation-workload';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) exitWithQuestVerification(QUEST_ID);

const WITNESS =
  'test/distributed/harness/__tests__/scenario-b-dynamic-investigation-workload.test.js';

const receipts = Object.freeze([
  Object.freeze({
    id: 'frozen-v2-workload-manifest',
    testFile: WITNESS,
    testNamePattern: '^frozen-v2-workload-manifest:.*$',
    expectedTests: 1,
    detail: 'Preserves historical v1 shallow profile digests and freezes the v2 dynamic ' +
      'investigation profiles (b0-smoke, b1-primary, b2-large, b3-extended), streaming ' +
      'chunk generator, and root-only caller request contract.',
  }),
  Object.freeze({
    id: 'oracle-discriminates-wrong-child-and-dedup',
    testFile: WITNESS,
    testNamePattern: '^oracle-discriminates-wrong-child-and-dedup:.*$',
    expectedTests: 1,
    detail: 'Independent dynamic investigation oracle derives bounded graph decisions and ' +
      'rejects mutated rows, wrong child keys, wrong depth, duplicate branches, cycles, ' +
      'and request-cell-only fan-out.',
  }),
  Object.freeze({
    id: 'four-shapes-and-deep-graph-coverage',
    testFile: WITNESS,
    testNamePattern: '^four-shapes-and-deep-graph-coverage:.*$',
    expectedTests: 1,
    detail: 'Covers all 4 preserved shallow control shapes plus 4 deep multi-hop investigation ' +
      'shapes (depths 1..5) through compiled WASM partition Call Cells and engages >=5 of ' +
      '7 nodes on complex requests and all 7 nodes across the workload.',
  }),
  Object.freeze({
    id: 'comparator-semantics-and-negative-controls',
    testFile: WITNESS,
    testNamePattern: '^comparator-semantics-and-negative-controls:.*$',
    expectedTests: 1,
    detail: 'Proves semantic equivalence across SQL, stored-procedure, Valkey, and colocated ' +
      'comparators on v2 dynamic requests plus negative controls where single-round SQL or ' +
      'cache lookups win on shallow shapes.',
  }),
  Object.freeze({
    id: 'observed-storage-readback',
    testFile: WITNESS,
    testNamePattern: '^observed-storage-readback:.*$',
    expectedTests: 1,
    detail: 'Verifies SQL and Valkey logical-CDC storage readback content hashes for v2 ' +
      'datasets and rejects row-count-preserving payload mutations.',
  }),
  Object.freeze({
    id: 'independent-harness-review',
    command: `node scripts/quest-evidence/${QUEST_ID}.js ${CHECK_VERIFICATION_FLAG}`,
    detail: 'Independent harness review approval recorded in quest log.',
  }),
]);

runQuestEvidenceHarness({questId: QUEST_ID, outputFile: OUTPUT_FILE, receipts});

#!/usr/bin/env node
/**
 * Quest evidence harness for scenario-a-statement-rpc-and-locking-read-efficiency (A3).
 *
 * Re-executes every declared requiredReceipt in quest.json through harness-runtime.js:
 * - Deterministic measuring witnesses and controls in
 *   test/index-management/global-index-tx1-write-rpc-efficiency.test.js
 * - Evidence-dependent physical-lab / PG-wire public protocol proof check
 * - Independent owner verification check via scripts/quest-evidence/verification-check.js
 */

import fs from 'node:fs';
import path from 'node:path';
import {execGit} from '../checks/git-invocation.js';
import {runQuestEvidenceHarness} from './harness-runtime.js';
import {
  CHECK_VERIFICATION_FLAG,
  NOT_YET_MEASURED_FLAG,
  exitIfNotYetMeasured,
  exitWithQuestVerification,
} from './verification-check.js';

const QUEST_ID = 'scenario-a-statement-rpc-and-locking-read-efficiency';
const EVIDENCE_DIR = `solve/quests/${QUEST_ID}/evidence`;
const OUTPUT_FILE = `${EVIDENCE_DIR}/receipt.json`;
const PUBLIC_PROOF_FILE = `${EVIDENCE_DIR}/public-protocol-proof.json`;
const WITNESS_TEST = 'test/index-management/global-index-tx1-write-rpc-efficiency.test.js';
const CHECK_PUBLIC_PROOF_FLAG = '--check-public-protocol-proof';
const PUBLIC_PROOF_SCHEMA = 'scenario-a-public-protocol-proof/1';
const STATUS_PASS = 'pass';
const UTF8 = 'utf8';
const GIT_REV_PARSE_ARGS = Object.freeze(['rev-parse', 'HEAD']);
const EXPECTED_SINGLE_TEST = 1;
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const MISSING_PUBLIC_PROOF_MSG =
  `Missing retained public-protocol proof artifact: ${PUBLIC_PROOF_FILE} ` +
  '(requires physical 3-host lab / PG-wire Scenario A execution by integration owner).\n';
const NOT_YET_MEASURED = Object.freeze({
  'actual-distributed-rpc-reduction':
    'Step 1 (DELIVERY_SET_CARRIER non-indexed UPDATE updateBaseReads=0) passes in ' +
    `${WITNESS_TEST}; Step 2 (Q2-A stagedRowImage eliminating ORDER_INSERT ` +
    'post-write base readback, currently insertBaseReads=1 vs target 0) is ' +
    'deferred to Wave 3.',
});

function resolveHeadSha() {
  return execGit(GIT_REV_PARSE_ARGS, {encoding: UTF8}).trim();
}

function exitWithPublicProtocolProofCheck() {
  const fullPath = path.resolve(process.cwd(), PUBLIC_PROOF_FILE);
  if (!fs.existsSync(fullPath)) {
    process.stderr.write(MISSING_PUBLIC_PROOF_MSG);
    process.exit(EXIT_FAILED);
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(fullPath, UTF8));
  } catch (err) {
    process.stderr.write(`Malformed ${PUBLIC_PROOF_FILE}: ${err.message}\n`);
    process.exit(EXIT_FAILED);
  }
  const headSha = resolveHeadSha();
  const valid =
    data?.schema === PUBLIC_PROOF_SCHEMA &&
    data?.status === STATUS_PASS &&
    data?.headSha === headSha &&
    Array.isArray(data?.observations) &&
    data.observations.length > 0;
  process.stdout.write(`${JSON.stringify({
    valid,
    schema: data?.schema ?? null,
    status: data?.status ?? null,
    headSha: data?.headSha ?? null,
    expectedHeadSha: headSha,
    observationCount: Array.isArray(data?.observations) ? data.observations.length : 0,
  })}\n`);
  process.exit(valid ? EXIT_OK : EXIT_FAILED);
}

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) {
  exitWithQuestVerification(QUEST_ID);
}
if (process.argv.includes(CHECK_PUBLIC_PROOF_FLAG)) {
  exitWithPublicProtocolProofCheck();
}
exitIfNotYetMeasured(QUEST_ID, NOT_YET_MEASURED);

const SELF_COMMAND = `node scripts/quest-evidence/${QUEST_ID}.js`;

const RECEIPTS = Object.freeze([
  Object.freeze({
    id: 'statement-rpc-graph-and-first-divergence',
    testFile: WITNESS_TEST,
    testNamePattern: '^R1 statement-rpc-graph-and-first-divergence:.*$',
    expectedTests: EXPECTED_SINGLE_TEST,
    detail: 'Measures complete-table system reads per transactional write on indexed orders vs unindexed control when catalog generation is unchanged.',
  }),
  Object.freeze({
    id: 'locking-read-selection-reservation-parity',
    testFile: WITNESS_TEST,
    testNamePattern: '^R4 locking-read-selection-reservation-parity:.*$',
    expectedTests: EXPECTED_SINGLE_TEST,
    detail: 'Verifies Scenario A adapter remains in snapshot-write-conflict mode stripping FOR UPDATE and retains the ruled-out locking-read fusion finding.',
  }),
  Object.freeze({
    id: 'actual-distributed-rpc-reduction',
    command: `${SELF_COMMAND} ${NOT_YET_MEASURED_FLAG} actual-distributed-rpc-reduction`,
    detail: `not yet measured: ${NOT_YET_MEASURED['actual-distributed-rpc-reduction']}`,
  }),
  Object.freeze({
    id: 'stale-route-generation-and-conflict-controls',
    testFile: WITNESS_TEST,
    testNamePattern: '^R3 stale-route-generation-and-conflict-controls:.*$',
    expectedTests: EXPECTED_SINGLE_TEST,
    detail: 'Verifies peer concurrent CREATE GLOBAL INDEX (CDC-converged and lagging-cache negative control) and indexed-column UPDATE/ROLLBACK atomicity.',
  }),
  Object.freeze({
    id: 'same-workload-and-public-protocol-proof',
    command: `${SELF_COMMAND} ${CHECK_PUBLIC_PROOF_FLAG}`,
    detail: 'Requires retained physical-lab / PG-wire Scenario A proof artifact bound to exact candidate HEAD.',
  }),
  Object.freeze({
    id: 'independent-owner-review',
    command: `${SELF_COMMAND} ${CHECK_VERIFICATION_FLAG}`,
    detail: 'Requires approving independent subagent verification recorded after the last attempt.',
  }),
]);

runQuestEvidenceHarness({
  questId: QUEST_ID,
  outputFile: OUTPUT_FILE,
  receipts: RECEIPTS,
});

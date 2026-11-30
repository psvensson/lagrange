#!/usr/bin/env node
// Evidence harness for Quest scenario-b-budgeted-seven-node-campaign (Q4).
// Receipts 1-5 execute the five focused subtests in
// test/distributed/harness/__tests__/scenario-b-budgeted-seven-node-campaign.test.js.
// Receipt 6 verifies the offline 7-node dry-run CLI entrypoint and checks for
// an approving independent subagent verification newer than the last attempt.

import {runQuestEvidenceHarness} from './harness-runtime.js';
import {CHECK_VERIFICATION_FLAG, exitWithQuestVerification} from './verification-check.js';

const QUEST_ID = 'scenario-b-budgeted-seven-node-campaign';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;
const WITNESS_FILE =
  'test/distributed/harness/__tests__/scenario-b-budgeted-seven-node-campaign.test.js';

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) exitWithQuestVerification(QUEST_ID);

const DRY_RUN_CMD =
  'node docs/benchmarks/cloud/run-comparative-benchmarks.mjs ' +
  '--execution-target gcp --targets lagrange-7node-rf3,tidb-tikv ' +
  '--hosts 10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.4,10.0.0.5,10.0.0.6,10.0.0.7,10.0.0.9 ' +
  '--dry-run > /dev/null';

const receipts = Object.freeze([
  Object.freeze({
    id: 'seven-node-profile-and-unique-identity',
    testFile: WITNESS_FILE,
    testNamePattern:
      '^R1 seven-node RF=3 profile registers a unique target identity and deployer ' +
      'without renaming three-node or five-node configurations$',
    expectedTests: 1,
    detail:
      'Registers lagrange-7node-rf3 (7 data hosts, RF=3, matched 7-VM budget) and its ' +
      'deployer without altering 3-node or 5-node identities or the 14-config baseline list.',
  }),
  Object.freeze({
    id: 'whole-topology-price-and-vm-hour-preflight',
    testFile: WITNESS_FILE,
    testNamePattern:
      '^R2 whole-topology price and VM-hour preflight plans per-role counts dated ' +
      'regional pricing all lifecycle phases and offline dry-run JSON$',
    expectedTests: 1,
    detail:
      'Computes per-role counts, e2-standard-4 Finland pricing, disk/network upper bounds, ' +
      'all lifecycle phases, 0 automatic billable retries, and offline --dry-run JSON.',
  }),
  Object.freeze({
    id: 'refuse-unapproved-or-overbudget-plan',
    testFile: WITNESS_FILE,
    testNamePattern:
      '^R3 spend admission guard fails closed before any provider call on missing approval ' +
      'mutated plan digest expired approval over-budget cost VM-hours lifetime quota or ' +
      'auto-retry spending$',
    expectedTests: 1,
    detail:
      'Refuses missing approval, mutated planDigest, expired approval, over-budget USD/VM-hours/' +
      'lifetime, missing price/quota inputs, and automatic billable retries.',
  }),
  Object.freeze({
    id: 'provider-expiry-contract-consumed',
    testFile: WITNESS_FILE,
    testNamePattern:
      '^R4 eight-VM provision-gcp.sh and budget preflight consume the shared gcp-vm-lifetime ' +
      'contract for every created VM and refuse missing or malformed bounds before any ' +
      'gcloud call$',
    expectedTests: 1,
    detail:
      'Consumes test/distributed/harness/gcp-vm-lifetime.js across all 8 VMs (7 data + 1 client) ' +
      'in provision-gcp.sh and preflight, preserving 6-VM defaults.',
  }),
  Object.freeze({
    id: 'partial-creation-and-cleanup-controls',
    testFile: WITNESS_FILE,
    testNamePattern:
      '^R5 teardown and project-scoped cleanup controls close all eight VMs or partially ' +
      'created subsets without deleting unrelated project resources and fail closed on ' +
      'lingering resources$',
    expectedTests: 1,
    detail:
      'Tears down full and partial 8-VM creations and firewall rules while leaving unrelated ' +
      'project resources untouched and failing closed on lingering instances.',
  }),
  Object.freeze({
    id: 'offline-dry-run-and-independent-review',
    command:
      `${DRY_RUN_CMD} && node scripts/quest-evidence/${QUEST_ID}.js ${CHECK_VERIFICATION_FLAG}`,
    detail:
      'Offline 7-node dry-run plan and approving independent subagent verification newer than ' +
      'the last attempt.',
  }),
]);

runQuestEvidenceHarness({questId: QUEST_ID, outputFile: OUTPUT_FILE, receipts});

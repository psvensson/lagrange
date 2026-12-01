#!/usr/bin/env node
import {runQuestEvidenceHarness} from './harness-runtime.js';
import {CHECK_VERIFICATION_FLAG, exitWithQuestVerification} from './verification-check.js';

const QUEST_ID = 'scenario-b-native-public-path-lab-proof';
const OUTPUT_FILE = `solve/quests/${QUEST_ID}/evidence/receipt.json`;

if (process.argv.includes(CHECK_VERIFICATION_FLAG)) exitWithQuestVerification(QUEST_ID);

const WITNESS =
  'test/distributed/harness/__tests__/scenario-b-native-public-path-lab-proof.test.js';

const receipts = Object.freeze([
  Object.freeze({
    id: 'exact-artifact-and-real-deployment-identity',
    testFile: WITNESS,
    testNamePattern: '^exact-artifact-and-real-deployment-identity:.*$',
    expectedTests: 1,
    detail: 'Verifies exact compiled service artifact/manifest digests, package IDs, ' +
      'real 64-hex container IDs, OCI image digests, and 3 distinct physical lab hosts.',
  }),
  Object.freeze({
    id: 'native-public-ingress-and-nested-trace',
    testFile: WITNESS,
    testNamePattern: '^native-public-ingress-and-nested-trace:.*$',
    expectedTests: 1,
    detail: 'Proves public HTTP POST /risk/decision ingress invokes compiled partition Call ' +
      'Cells that issue nested callBounded child calls from call-cell world and match the oracle.',
  }),
  Object.freeze({
    id: 'observed-distinct-partition-owners',
    testFile: WITNESS,
    testNamePattern: '^observed-distinct-partition-owners:.*$',
    expectedTests: 1,
    detail: 'Verifies RF=3 partition replica placement and distinct partition leaders across ' +
      'the 3 physical lab nodes for all 8 Scenario B tables.',
  }),
  Object.freeze({
    id: 'correctness-readback-and-failure-controls',
    testFile: WITNESS,
    testNamePattern: '^correctness-readback-and-failure-controls:.*$',
    expectedTests: 1,
    detail: 'Verifies Lagrange table-state provisioning, multi-row batch loading, before/after ' +
      'storage readback checksums, zero unresolved requests, and adversarial failure controls.',
  }),
  Object.freeze({
    id: 'canonical-evidence-admission',
    testFile: WITNESS,
    testNamePattern: '^canonical-evidence-admission:.*$',
    expectedTests: 1,
    detail: 'Verifies canonical v2 header/run admission to VALID_OBSERVED with 3-node B0 ' +
      'scoped strictly as a correctness pre-gate and comparator/fixture spoofing rejected.',
  }),
  Object.freeze({
    id: 'lab-resource-closure',
    testFile: WITNESS,
    testNamePattern: '^lab-resource-closure:.*$',
    expectedTests: 1,
    detail: 'Verifies physical lab thermal headroom gate, host lock acquisition/release, ' +
      'and complete container/network cleanup across all 3 lab machines.',
  }),
]);

runQuestEvidenceHarness({questId: QUEST_ID, outputFile: OUTPUT_FILE, receipts});

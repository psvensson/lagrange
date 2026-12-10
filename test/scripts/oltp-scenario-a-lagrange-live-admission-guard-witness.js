import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
  LAGRANGE_SCENARIO_A_FORMATION_REQUIREMENT,
} from '../distributed/harness/oltp-scenario-a-lagrange-proof-plan.js';
import {
  buildLagrangeScenarioALiveAdmission,
} from '../distributed/harness/oltp-scenario-a-lagrange-live-admission.js';
import {
  OLTP_SCENARIO_A_PROOF_CASES,
} from '../distributed/harness/oltp-scenario-a-proof-cases.js';
import {
  OLTP_SCENARIO_A_REQUIRED_SYSTEM_PROOF_IDS,
} from '../distributed/harness/oltp-scenario-a-semantic-gate.js';

const CORE_HEAD_SHA = 'a'.repeat(40);
const SRC_FINGERPRINT = 'c'.repeat(16);
const ARTIFACT_SHA256 = 'b'.repeat(64);
const SCENARIO_FILES = Object.freeze([
  'test/distributed/scenarios/scenario-a-visibility-lagrange.js',
  'test/distributed/scenarios/scenario-a-new-order-contention-lagrange.js',
  'test/distributed/scenarios/scenario-a-payment-lagrange.js',
  'test/distributed/scenarios/scenario-a-order-status-lagrange.js',
  'test/distributed/scenarios/scenario-a-delivery-lagrange.js',
  'test/distributed/scenarios/scenario-a-stock-level-lagrange.js',
  'test/distributed/scenarios/scenario-a-failure-atomicity-lagrange.js',
  'test/distributed/scenarios/scenario-a-retryable-conflict-lagrange.js',
  'test/distributed/scenarios/scenario-a-durability-lagrange.js',
]);

function certification(overrides = {}) {
  return {
    ...LAGRANGE_SCENARIO_A_FORMATION_REQUIREMENT,
    status: 'passed',
    coreHeadSha: CORE_HEAD_SHA,
    srcFingerprint: SRC_FINGERPRINT,
    artifactSha256: ARTIFACT_SHA256,
    ...overrides,
  };
}

assert.throws(
  () => buildLagrangeScenarioALiveAdmission({proofCaseId: 'payment'}),
  /requires passed formation certification/u,
);
assert.throws(
  () => buildLagrangeScenarioALiveAdmission({
    proofCaseId: 'unknown-case',
    formationCertification: certification(),
  }),
  /unknown Lagrange Scenario A proof case/u,
);
assert.throws(
  () => buildLagrangeScenarioALiveAdmission({
    proofCaseId: 'payment',
    formationCertification: certification(),
    executionPath: 'internal-sql',
  }),
  /unsupported Lagrange Scenario A live admission option executionPath/u,
);
assert.throws(
  () => buildLagrangeScenarioALiveAdmission({
    proofCaseId: 'payment',
    formationCertification: certification(),
    retryCount: 100,
  }),
  /unsupported Lagrange Scenario A live admission option retryCount/u,
);
assert.throws(
  () => buildLagrangeScenarioALiveAdmission({
    proofCaseId: 'payment',
    formationCertification: certification({srcFingerprint: 'bad'}),
  }),
  /srcFingerprint must be 16 hex characters/u,
);

const firstPayment = buildLagrangeScenarioALiveAdmission({
  proofCaseId: 'payment',
  formationCertification: certification(),
});
const secondPayment = buildLagrangeScenarioALiveAdmission({
  proofCaseId: 'payment',
  formationCertification: certification(),
});
assert.deepEqual(firstPayment, secondPayment);
assert.match(firstPayment.admissionSha256, /^[0-9a-f]{64}$/u);
assert.equal(firstPayment.requiredCoreHeadSha, CORE_HEAD_SHA);
assert.equal(firstPayment.requiredSrcFingerprint, SRC_FINGERPRINT);
assert.equal(firstPayment.publicExecutionContract.serviceId, 'sys-postgres-wire');
assert.equal(firstPayment.publicExecutionContract.protocol, 'postgresql');
assert.equal(firstPayment.publicExecutionContract.executionPath, 'public-sql');
assert.equal(firstPayment.publicExecutionContract.adapter, 'lagrange-oltp-adapter');
assert.equal(
  firstPayment.publicExecutionContract.transactionExecutor,
  'oltp-baseline-transaction-executor',
);
assert.equal(
  firstPayment.publicExecutionContract.retryOwner,
  'oltp-paired-retry-owner',
);
assert.equal(
  firstPayment.publicExecutionContract.lockingReadMode,
  'snapshot-write-conflict',
);
assert.equal(Object.hasOwn(firstPayment, 'comparable'), false);
assert.equal(Object.isFrozen(firstPayment), true);
assert.equal(Object.isFrozen(firstPayment.formationCertification), true);
assert.equal(Object.isFrozen(firstPayment.publicExecutionContract), true);

const admissions = OLTP_SCENARIO_A_PROOF_CASES.map(({id}) =>
  buildLagrangeScenarioALiveAdmission({
    proofCaseId: id,
    formationCertification: certification(),
  }));
assert.equal(admissions.length, 9);
assert.equal(new Set(admissions.map(({admissionSha256}) => admissionSha256)).size, 9);
const allProofIds = admissions.flatMap(({proofIds}) => proofIds).sort();
assert.equal(new Set(allProofIds).size, allProofIds.length);
assert.deepEqual(allProofIds, OLTP_SCENARIO_A_REQUIRED_SYSTEM_PROOF_IDS);
for (const admission of admissions) {
  assert.equal(admission.requiredCoreHeadSha, CORE_HEAD_SHA);
  assert.equal(admission.requiredSrcFingerprint, SRC_FINGERPRINT);
  assert.equal(admission.formationCertification.artifactSha256, ARTIFACT_SHA256);
  assert.equal(admission.publicExecutionContract.serviceId, 'sys-postgres-wire');
  assert.equal(admission.publicExecutionContract.executionPath, 'public-sql');
}

const SHARED_SCENARIO_OWNER =
  'test/distributed/scenarios/scenario-a-lagrange-shared.js';

function isStrictlyOrdered(positions) {
  let previous = -1;
  for (const position of positions) {
    if (position <= previous) return false;
    previous = position;
  }
  return true;
}

function sharedOwnerDeficit() {
  const source = readFileSync(SHARED_SCENARIO_OWNER, 'utf8');
  const preStartFnAt = source.indexOf('async function runScenarioPreStart(');
  const prepareFnAt = source.indexOf(
    'async function prepareAdmittedScenarioContext(');
  const executeFnAt = source.indexOf('async function executeScenarioRun(');
  const preStartOk = isStrictlyOrdered([
    preStartFnAt,
    source.indexOf('await loadScenarioAdmission(', preStartFnAt),
    source.indexOf('await buildLagrangeScenarioARuntimePreflight(admission)', preStartFnAt),
    prepareFnAt,
  ]);
  const prepareOk = isStrictlyOrdered([
    prepareFnAt,
    source.indexOf('await loadScenarioAdmission(', prepareFnAt),
    source.indexOf('preflight.admissionSha256', prepareFnAt),
    source.indexOf('await buildLagrangeScenarioARuntimePreflight(admission)', prepareFnAt),
    source.indexOf('preflight.runtimePreflightSha256', prepareFnAt),
    source.indexOf('prepareLagrangeScenarioAPublicPgContext', prepareFnAt),
    executeFnAt,
  ]);
  const executeOk = isStrictlyOrdered([
    executeFnAt,
    source.indexOf('await prepareAdmittedScenarioContext(', executeFnAt),
    source.indexOf('await execute(', executeFnAt),
  ]);
  return (preStartOk && prepareOk && executeOk) ? 0 : 1;
}

function scenarioFileDeficit(filePath) {
  const source = readFileSync(filePath, 'utf8');
  const sharedImportAt = source.indexOf('from \'./scenario-a-lagrange-shared.js\'');
  const preStartFnAt = source.indexOf('async function preStart(');
  const runFnAt = source.indexOf('async function run(');
  const exportAt = source.indexOf('export {', runFnAt);
  const ordered = isStrictlyOrdered([
    sharedImportAt,
    preStartFnAt,
    source.indexOf('runScenarioPreStart(', preStartFnAt),
    runFnAt,
    source.indexOf('executeScenarioRun(', runFnAt),
    exportAt,
  ]);
  const exportedBlock = exportAt >= 0 ? source.slice(exportAt) : '';
  return (ordered && /\bpreStart\b/u.test(exportedBlock) &&
    /\brun\b/u.test(exportedBlock)) ? 0 : 1;
}

// R27: Quest measurement inspects the runner's committed ordering; the
// dedicated scenario-a-prestart-admission.test.js independently exercises the seam.
function preStartBoundaryDeficit() {
  const source = readFileSync('test/distributed/run-runtime-helpers.js', 'utf8');
  const loadAt = source.indexOf('const scenarioModule = await loadScenarioModule(scenario.path);');
  const preStartAt = source.indexOf('await scenarioModule.preStart()');
  const constructAt = source.indexOf('cluster = clusterFactory(');
  const runnerDeficit = loadAt >= 0 && preStartAt > loadAt && preStartAt < constructAt ?
    0 : 1;
  let scenarioDeficits = sharedOwnerDeficit();
  for (const filePath of SCENARIO_FILES) {
    scenarioDeficits += scenarioFileDeficit(filePath);
  }
  return runnerDeficit + scenarioDeficits;
}

function evaluateLagrangeScenarioALiveAdmissionGuard() {
  const metric = preStartBoundaryDeficit();
  const status = metric === 0 ? 'PASS' : 'FAIL';
  return Object.freeze({
    metric,
    summary: `oltp-scenario-a-lagrange-live-admission-guard: ${status} ` +
      JSON.stringify({
        admissions: admissions.length,
        proofIds: allProofIds.length,
        deficit: metric,
      }),
  });
}

export {evaluateLagrangeScenarioALiveAdmissionGuard};

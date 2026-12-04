// Drive the installed scenario checks through the real runner, certification
// writer and archive reader. Only the five nodes and their observations are fixtures.
import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readPhysicalResult} from '../../../../scripts/checks/nightly-physical.js';
import {buildScenarioEntry} from '../report-writer.js';
import {resolveRunExitCode} from '../scenario-outcome.js';
import {assertParity, assertWasmFidelity, expectedAccountSummary, generateDatasetRows}
  from '../../scenarios/public-path-baseline-helpers.js';

const SCENARIO = 'public-path-multinode-baseline';
const SIZE = 5;
const arrayMap = Function.call.bind(Array.prototype.map);

function measuredMismatch() {
  const rows = generateDatasetRows();
  const responses = arrayMap([101, 202], (accountId) =>
    ({accountId, body: expectedAccountSummary(rows, accountId, 2)}));
  responses[0].body.totalCents += 1;
  assertParity({rows, responses, partitionCount: 2});
}

export async function verifyNightlyFormationArchives(t, runFixture, sha) {
  const run = async (plan = {}, options = {}) => {
    const work = await mkdtemp(join(tmpdir(), 'nightly-formation-'));
    t.after(() => rm(work, {recursive: true, force: true}));
    const observed = await runFixture({scenarioName: SCENARIO, ...plan}, {work, ...options});
    const status = resolveRunExitCode(observed);
    return {work, result: () => readPhysicalResult(work, sha, SIZE, status)};
  };
  const positive = await run();
  assert.equal(positive.result().reason, 'invalid-evidence', 'recovery is still outstanding');
  const visibility = {acknowledgedWriteCount: 5, verified: true, lossDetected: false,
    durableWitnessVerified: true, oracleBlind: false, reachableNodeCount: SIZE};
  const recovery = buildScenarioEntry('rolling-restart', {passed: true, clusterSize: SIZE,
    details: {restartedNodes: ['n1', 'n2', 'n3', 'n4'], acknowledgedWriteVisibility: visibility}});
  await writeFile(join(positive.work, 'rolling-restart.report.json'),
    JSON.stringify({scenarios: [recovery]}));
  assert.equal(positive.result().reason, 'validated-physical-evidence');
  assert.equal(readPhysicalResult(positive.work, sha, SIZE, null).reason, 'invalid-evidence');

  const failedRecovery = buildScenarioEntry('rolling-restart', {passed: false, clusterSize: SIZE,
    error: 'guest unavailable'});
  await writeFile(join(positive.work, 'rolling-restart.report.json'),
    JSON.stringify({scenarios: [failedRecovery]}));
  assert.equal(positive.result().reason, 'unclassified-physical-failure');

  const parity = await run({scenario: measuredMismatch});
  assert.equal(parity.result().reason, 'observed-physical-failure');
  const foreign = 'b'.repeat(40);
  assert.equal(readPhysicalResult(parity.work, foreign, SIZE, 1).reason, 'invalid-evidence');
  const differentBuild = await run({scenario: measuredMismatch}, {request: {
    commitIdentity: {headSha: foreign}}});
  assert.equal(differentBuild.result().reason, 'invalid-evidence');
  const wrongImage = await run({scenario: measuredMismatch, nodeImageMissing: 'n3'});
  assert.equal(wrongImage.result().reason, 'invalid-evidence');
  const fidelity = await run({scenario: () => assertWasmFidelity({
    runtimeKindRows: [{runtime_kind: 'native_js'}]})});
  assert.equal(fidelity.result().reason, 'observed-physical-failure');
  const infra = await run({scenario: () => {
    throw new Error('test transport unavailable');
  }});
  assert.equal(infra.result().reason, 'unclassified-physical-failure');
  const vacuous = await run({scenario: () => assertParity({rows: [], responses: []})});
  assert.equal(vacuous.result().reason, 'unclassified-physical-failure');
  const insufficient = await run({}, {machines: 4});
  assert.equal(insufficient.result().reason, 'not-admitted');
  const root = join(parity.work, 'certification', sha);
  const [stamp] = await readdir(root);
  await writeFile(join(root, stamp, 'report-entry.json'), '{}');
  assert.equal(parity.result().reason, 'invalid-evidence');
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

import {execGit, spawnGit} from '../../scripts/checks/git-invocation.js';
import {HISTORICAL_RECEIPT_TAGS} from './historical-receipt-fixtures.js';
import {nightlyCheckRoster} from '../../scripts/checks/nightly-static-models.js';
import {THERMAL_STATE} from '../../scripts/checks/wait-for-thermal-headroom.js';
import {PROOF, buildReceipt, buildTagBody} from '../../scripts/proof-authority.js';
import {
  freezeNightlyAdmission, readNightlyAdmission,
} from '../../scripts/nightly-lab-admission.js';
import {closeNightlyObservation} from '../../scripts/nightly-lab-observation.js';
import {
  readNightlyConvergenceProbes, recordNightlyConvergenceProbes,
} from '../../scripts/lab/nightly-execution.js';
import {
  planNightlyCatchUp, probeNightlyWorkerStates, runNightlyCatchUp, runNightlyCatchUpCli,
  runNightlyControllerCatchUp,
} from '../../scripts/lab/nightly-catchup.js';
import {
  classifyNightlyObservationExecution, retryNightlyDelivery,
} from '../../scripts/solve/nightly-admission-status.js';
import {
  CONVERGENCE_PROBE_DISPOSITION, NIGHTLY_CATCHUP_DECISION, NIGHTLY_CATCHUP_REASON,
  NIGHTLY_CITATION_STATUS, NIGHTLY_COVERAGE_STATUS_SCHEMA, NIGHTLY_DELIVERY_DISPOSITION,
  NIGHTLY_DELIVERY_RETRY_SCHEMA, NIGHTLY_DELIVERY_STAGE, NIGHTLY_DISPOSITION,
  NIGHTLY_FRESHNESS_STATE, NIGHTLY_INVESTIGATION_REASON, NIGHTLY_OUTSTANDING_CHANGES_REASON,
  NIGHTLY_PHASE_DISPOSITION, NIGHTLY_SUMMARY_SCHEMA,
  NIGHTLY_WARNING_REASON, NIGHTLY_WITNESS_STATE,
} from '../../scripts/solve/nightly-coverage-constants.js';
import {
  loadCanonicalConvergenceProbes, summarizeOutstandingChanges, summarizeProofFreshness,
} from '../../scripts/solve/nightly-proof-freshness.js';
import {
  buildNightlySummary, formatNightlySummary,
} from '../../scripts/solve/nightly-coverage-summary.js';
import {
  expectedStockholmDates, formatNightlyCoverageStatus, readNightlyCoverageStatus,
  runNightlyCoverageStatusCli,
} from '../../scripts/solve/nightly-coverage-status.js';
import {
  publishNightlyEvidence, readNightlyDeliveryState, recordNightlyDeliveryState,
} from '../../scripts/solve/nightly-evidence.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const EXPECTED_PROBES = Object.freeze([
  'test/integration/message-group-multi-join-formation.integration.test.js',
  'test/integration/node-join-convergence-slo.integration.test.js',
  'test/integration/user-table-metadata-fanout.integration.test.js',
]);
const BASE_URL = 'https://github.com/psvensson/lagrange/releases/download/solve-evidence/';

function validV1Receipt(proofId, sha, completedAt, retryCount = 0) {
  const qualification = Array.from({length: retryCount}, (_, i) => ({
    file: `test/unit/retry-${i}.test.js`,
    attempts: [
      {attempt: 1, ok: false, assertions: 1, reasons: ['flaky']},
      {attempt: 2, ok: true, assertions: 1, reasons: []},
    ],
  }));
  const execution = {
    reportDigest: 'a'.repeat(64), producer: {kind: 'local-corpus', id: 'fixture-1'},
    summary: {planned: 1, executed: 1, assertions: 10, runs: 1, commands: [{label: 'local-corpus', exitStatus: 0}], reusedProofs: [], passedOnRetry: retryCount},
    ...(retryCount > 0 ? {qualification} : {}),
  };
  const identity = proofId === PROOF.RELEASE_FULL ?
    {algorithm: 'release-proof-identity-v2-sha256-content-v1', digest: 'b'.repeat(64)} : null;
  return buildReceipt({proofId, sha, completedAt, identity, execution});
}

function makeFleet() {
  return [1, 2, 3, 4, 5].map((index) => ({
    name: `lab-${index}`,
    address: `192.168.1.${index}`,
    guestAddress: `192.168.1.${index + 100}`,
    roles: index === 1 ? ['corpus', 'static', 'models', 'physical'] : ['physical'],
  }));
}

function healthyStates(workers) {
  return Object.fromEntries(workers.map((worker) => [worker.name, {
    reachable: true,
    busy: false,
    telemetry: {state: THERMAL_STATE.OK, cpuCelsius: 48, nvmeCelsius: 36},
  }]));
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'step5-nightly-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const admissions = path.join(root, 'admissions');
  const observations = path.join(root, 'observations');
  const custody = path.join(root, 'custody');
  const locks = path.join(root, 'locks');
  for (const dir of [admissions, observations, custody, locks]) {
    fs.mkdirSync(dir, {mode: 0o700});
  }
  const approval = path.join(root, 'reviewed-main-sha');
  fs.writeFileSync(approval, `${SHA_A}\n`, {mode: 0o600});
  const uid = process.getuid();
  return {root, admissions, observations, custody, locks, approval, uid};
}

function completePhases(corpusReason = 'validated-corpus-execution') {
  return {
    corpus: {outcome: 'complete', reason: corpusReason},
    static: {outcome: 'complete', reason: 'validated-static-evidence'},
    models: {outcome: 'complete', reason: 'validated-model-evidence'},
    physical: {outcome: 'complete', reason: 'validated-physical-evidence'},
    cleanup: {outcome: 'complete', reason: 'resources-released'},
  };
}

function writePhaseFiles(observations, date, sha, phases) {
  const runDir = path.join(observations, 'runs', date);
  fs.mkdirSync(runDir, {recursive: true, mode: 0o700});
  for (const phase of ['corpus', 'static', 'models', 'physical']) {
    const verdict = phases[phase];
    const row = {sha, verdict, cleanup: phases.cleanup, elapsedMs: 42};
    if (['static', 'models'].includes(phase) &&
        (verdict.outcome === 'complete' || verdict.outcome === 'failure')) {
      const roster = nightlyCheckRoster({phase, sha});
      const checks = roster.map((id, idx) => (verdict.outcome === 'failure' && idx === 0 ?
        {id, outcome: 'failure', reason: verdict.reason} :
        {id, outcome: 'complete', reason: `validated-${phase === 'models' ? 'model' : 'static'}-evidence`}));
      row.progress = {phase, sha, planned: roster.length, outstanding: 0, checks};
    }
    fs.writeFileSync(path.join(runDir, `${phase}-phase.json`), JSON.stringify(row), {mode: 0o600});
  }
  if (phases.corpus.reason === 'validated-corpus-execution') {
    const file = 'test/unit/sample.test.js';
    const report = {
      candidate: {sha},
      planned: [file],
      runs: [{
        checkout: {head: sha},
        planned: [file],
        elapsedMs: 12,
        results: [{file, ok: true, attempts: [{attempt: 1, ok: true}]}],
      }],
    };
    fs.writeFileSync(path.join(runDir, 'corpus-report.json'),
      JSON.stringify(report), {mode: 0o600});
  }
}

function seedClosedNight(fx, {
  date, sha = SHA_A, admittedAt, observedAt, phases, withProbes = false,
}) {
  fs.writeFileSync(fx.approval, `${sha}\n`, {mode: 0o600});
  const admission = freezeNightlyAdmission({
    directory: fx.admissions, approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid,
    mainSha: () => sha, now: () => new Date(admittedAt),
  });
  const observation = closeNightlyObservation({
    directory: fx.observations, admission, ownerUid: fx.uid, observedAt, phases,
  });
  writePhaseFiles(fx.observations, date, sha, phases);
  if (withProbes) {
    recordNightlyConvergenceProbes({
      directory: fx.observations, date, sha, observedAt, ownerUid: fx.uid,
      probes: EXPECTED_PROBES.map((probePath) => ({
        path: probePath,
        disposition: CONVERGENCE_PROBE_DISPOSITION.PASSED,
        reason: 'observed-probe-pass',
        elapsedMs: 150,
        attempts: 1,
        firstFailure: null,
      })),
    });
  }
  return {admission, observation};
}

function createFakeGh() {
  const uploaded = new Map();
  const calls = [];
  let failNextUpload = false;
  return {
    calls,
    setFailNextUpload(value) {
      failNextUpload = value;
    },
    uploadCount() {
      return calls.filter((line) => line.startsWith('release upload ')).length;
    },
    run(args) {
      calls.push(args.join(' '));
      const [verb, action] = args;
      if (verb === 'release' && action === 'upload') {
        if (failNextUpload) {
          failNextUpload = false;
          throw new Error('simulated GitHub upload outage ghp_secret12345678901234567890');
        }
        const staged = args[3];
        uploaded.set(path.basename(staged), fs.readFileSync(staged));
        return '';
      }
      if (verb === 'release' && action === 'download') {
        const name = args[args.indexOf('--pattern') + 1];
        const dir = args[args.indexOf('--dir') + 1];
        fs.writeFileSync(path.join(dir, name), uploaded.get(name));
        return '';
      }
      if (verb === 'release' && action === 'view') {
        const assets = [...uploaded.keys()].map((name) => ({name, url: BASE_URL + name}));
        return JSON.stringify({assets});
      }
      throw new Error(`unexpected gh invocation: ${args.join(' ')}`);
    },
  };
}

async function createFakeStatusServer(t, sha) {
  const history = [];
  let failPost = false;
  const resource = `https://api.github.com/repos/psvensson/lagrange/statuses/${sha}`;
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      const statuses = history.slice(-1);
      res.end(JSON.stringify({sha, statuses, total_count: statuses.length}));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (failPost) {
      res.destroy();
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    history.push(body);
    res.writeHead(201);
    res.end(JSON.stringify({...body, url: resource}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const request = (url, options) =>
    fetch(`http://127.0.0.1:${server.address().port}/`, options);
  return {
    history,
    request,
    setFailPost(value) {
      failPost = value;
    },
  };
}

test('case 1: slept-through midnight catches up inside 00:00-06:00 Stockholm and refuses after close without cloud fallback',
  async (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const workers = makeFleet();
    const states = healthyStates(workers);
    // 02:15 CET (UTC+1) on 2026-12-18: slept past 00:00 trigger, still inside window.
    const inWindow = '2026-12-18T01:15:00.000Z';
    let observedCalls = 0;
    const admitted = await runNightlyCatchUp({
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      now: () => new Date(inWindow), mainSha: () => SHA_A, workers, workerStates: states,
      observe: async ({admission}) => {
        observedCalls += 1;
        return closeNightlyObservation({
          directory: fx.observations, admission, ownerUid: fx.uid,
          observedAt: '2026-12-18T01:45:00.000Z', phases: completePhases(),
        });
      },
    });
    assert.equal(admitted.decision, NIGHTLY_CATCHUP_DECISION.ADMIT);
    assert.equal(admitted.reason, NIGHTLY_CATCHUP_REASON.SLEPT_THROUGH_MIDNIGHT);
    assert.equal(admitted.admitted, true);
    assert.equal(admitted.executed, true);
    assert.equal(admitted.paidCloudExecutionStarted, false);
    assert.equal(admitted.plan.paidCloudExecutionPermitted, false);
    assert.equal(observedCalls, 1);
    assert.equal(readNightlyAdmission(fx.admissions, '2026-12-18', fx.uid).sha, SHA_A);

    // After 06:00 Stockholm (winter, spring DST, fall DST) refuses window-closed and never starts cloud.
    for (const closedInstant of [
      '2026-12-19T05:00:00.000Z',
      '2026-03-29T04:00:00.000Z',
      '2026-10-25T05:00:00.000Z',
    ]) {
      const refused = await runNightlyCatchUp({
        directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
        approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
        now: () => new Date(closedInstant),
        mainSha: () => assert.fail('closed window must refuse before querying canonical main'),
        workers, workerStates: states,
        observe: () => assert.fail('closed window must never execute'),
      });
      assert.equal(refused.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
      assert.equal(refused.reason, NIGHTLY_CATCHUP_REASON.WINDOW_CLOSED);
      assert.equal(refused.admitted, false);
      assert.equal(refused.paidCloudExecutionStarted, false);
      assert.equal(refused.plan.paidCloudExecutionPermitted, false);
    }

    // Backfilling a prior calendar date while inside today's window is also refused as window-closed.
    const backfill = await runNightlyCatchUp({
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      now: () => new Date('2026-12-19T01:00:00.000Z'), targetDate: '2026-12-17',
      mainSha: () => SHA_A, workers, workerStates: states,
    });
    assert.equal(backfill.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
    assert.equal(backfill.reason, NIGHTLY_CATCHUP_REASON.WINDOW_CLOSED);

    // Unapproved main SHA is refused even inside the window.
    const unapproved = await runNightlyCatchUp({
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      now: () => new Date('2026-12-19T01:00:00.000Z'), mainSha: () => SHA_B,
      workers, workerStates: states,
    });
    assert.equal(unapproved.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
    assert.equal(unapproved.reason, NIGHTLY_CATCHUP_REASON.UNAPPROVED_SOURCE);
    assert.equal(fs.existsSync(path.join(fx.admissions, '2026-12-19.json')), false);
  });

test('case 2: replay of already-admitted and already-completed nights reuses validated evidence without duplication',
  async (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const workers = makeFleet();
    const states = healthyStates(workers);
    const date = '2026-12-18';
    const {admission, observation} = seedClosedNight(fx, {
      date, sha: SHA_A, admittedAt: '2026-12-18T00:05:00.000Z',
      observedAt: '2026-12-18T00:35:00.000Z',
      phases: completePhases('validated-corpus-proof'),
      withProbes: true,
    });
    // Move approval & canonical main to SHA_B; replay must preserve SHA_A and reuse observation.
    fs.writeFileSync(fx.approval, `${SHA_B}\n`, {mode: 0o600});
    const replay = await runNightlyCatchUp({
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      now: () => new Date('2026-12-18T02:00:00.000Z'),
      mainSha: () => assert.fail('replay must not re-query canonical main'),
      workers, workerStates: states,
      observe: () => assert.fail('replay must not re-execute completed night'),
    });
    assert.equal(replay.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(replay.reason, NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED);
    assert.equal(replay.admitted, false);
    assert.equal(replay.executed, false);
    assert.equal(replay.duplicatePrevented, true);
    assert.deepEqual(replay.admission, admission);
    assert.deepEqual(replay.observation, observation);

    const summary = buildNightlySummary({
      date, admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, checkCustody: false, now: () => new Date('2026-12-18T03:00:00.000Z'),
    });
    assert.equal(summary.schema, NIGHTLY_SUMMARY_SCHEMA);
    assert.equal(summary.executionDisposition, NIGHTLY_DISPOSITION.VALID_REUSE);
    assert.equal(summary.disposition, NIGHTLY_DISPOSITION.VALID_REUSE);
    assert.equal(summary.phases.corpus.disposition, NIGHTLY_PHASE_DISPOSITION.VALID_REUSE);
    assert.equal(summary.phases.corpus.reusedProof, true);

    // Already admitted without closed observation yet also prevents duplicate admission.
    const pendingDate = '2026-12-19';
    fs.writeFileSync(fx.approval, `${SHA_B}\n`, {mode: 0o600});
    freezeNightlyAdmission({
      directory: fx.admissions, approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid,
      mainSha: () => SHA_B, now: () => new Date(`${pendingDate}T00:10:00.000Z`),
    });
    const pendingReplay = await runNightlyCatchUp({
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      now: () => new Date(`${pendingDate}T01:30:00.000Z`), mainSha: () => SHA_B,
      workers, workerStates: states,
      observe: () => assert.fail('pending admission replay must not create duplicate admission'),
    });
    assert.equal(pendingReplay.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(pendingReplay.reason, NIGHTLY_CATCHUP_REASON.ALREADY_ADMITTED);
    assert.equal(pendingReplay.duplicatePrevented, true);
    assert.equal(pendingReplay.admitted, false);
  });

test('case 3: busy fleet produces typed busy-fleet and unavailable-staff dispositions with outstanding phase',
  async (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const workers = makeFleet();
    const busyStates = Object.fromEntries(workers.map((worker) => [worker.name, {
      reachable: true,
      busy: true,
      telemetry: {state: THERMAL_STATE.OK, cpuCelsius: 55, nvmeCelsius: 40},
    }]));
    const refused = await runNightlyCatchUp({
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      now: () => new Date('2026-12-18T01:00:00.000Z'), mainSha: () => SHA_A,
      workers, workerStates: busyStates,
    });
    assert.equal(refused.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
    assert.equal(refused.reason, NIGHTLY_CATCHUP_REASON.BUSY_FLEET);
    assert.deepEqual(refused.plan.busyWorkers, workers.map((w) => w.name));
    assert.ok(refused.plan.conditions.includes(NIGHTLY_CATCHUP_REASON.BUSY_FLEET));
    assert.equal(fs.existsSync(path.join(fx.admissions, '2026-12-18.json')), false);

    // Observed worker-busy phase remains outstanding with unavailable-staff disposition.
    const phases = {
      ...completePhases(),
      corpus: {outcome: 'error', reason: 'worker-busy'},
    };
    seedClosedNight(fx, {
      date: '2026-12-18', sha: SHA_A, admittedAt: '2026-12-18T00:05:00.000Z',
      observedAt: '2026-12-18T00:25:00.000Z', phases,
    });
    const summary = buildNightlySummary({
      date: '2026-12-18', admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, checkCustody: false, now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(summary.executionDisposition, NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF);
    assert.equal(summary.disposition, NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF);
    assert.equal(summary.phases.corpus.disposition, NIGHTLY_PHASE_DISPOSITION.UNAVAILABLE_STAFF);
    assert.equal(summary.phases.corpus.outstanding, true);
    assert.equal(summary.phases.corpus.complete, false);
  });

test('case 4: missing telemetry and thermal loss produce typed refusals and never silently pass', () => {
  const workers = [{name: 'lab-1', address: '192.168.1.1', roles: ['corpus', 'static']}];
  const base = {
    now: new Date('2026-12-18T01:00:00.000Z'),
    approvedSha: SHA_A,
    canonicalMainSha: SHA_A,
    workers,
  };
  const missingCases = [
    null,
    {},
    {'lab-1': {reachable: true, busy: false, telemetry: null}},
    {'lab-1': {reachable: true, busy: false,
      telemetry: {state: THERMAL_STATE.UNMEASURABLE, cpuCelsius: null, nvmeCelsius: null}}},
    {'lab-1': {reachable: true, busy: false,
      telemetry: {state: THERMAL_STATE.OK, cpuCelsius: 48, nvmeCelsius: null}}},
    {'lab-1': {reachable: false, busy: false,
      telemetry: {state: THERMAL_STATE.OK, cpuCelsius: 48, nvmeCelsius: 35}}},
  ];
  for (const workerStates of missingCases) {
    const plan = planNightlyCatchUp({...base, workerStates});
    assert.equal(plan.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
    assert.equal(plan.reason, NIGHTLY_CATCHUP_REASON.MISSING_TELEMETRY);
    assert.deepEqual(plan.missingTelemetryWorkers, ['lab-1']);
    assert.ok(plan.conditions.includes(NIGHTLY_CATCHUP_REASON.MISSING_TELEMETRY));
  }
  const hot = planNightlyCatchUp({
    ...base,
    workerStates: {'lab-1': {reachable: true, busy: false,
      telemetry: {state: THERMAL_STATE.HOLD, cpuCelsius: 88, nvmeCelsius: 66}}},
  });
  assert.equal(hot.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
  assert.equal(hot.reason, NIGHTLY_CATCHUP_REASON.THERMAL_UNAVAILABLE);
  assert.deepEqual(hot.hotWorkers, ['lab-1']);
});

test('case 5: unstaffed roles remain explicitly outstanding and are never marked complete', (t) => {
  if (process.platform !== 'linux') return;
  const fx = makeFixture(t);
  const partialFleet = [
    {name: 'lab-1', address: '192.168.1.1', roles: ['static']},
    {name: 'lab-2', address: '192.168.1.2', guestAddress: '192.168.1.102', roles: ['physical']},
  ];
  const strictPlan = planNightlyCatchUp({
    now: new Date('2026-12-18T01:00:00.000Z'),
    approvedSha: SHA_A,
    canonicalMainSha: SHA_A,
    workers: partialFleet,
    workerStates: healthyStates(partialFleet),
    requireFullStaff: true,
  });
  assert.equal(strictPlan.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
  assert.equal(strictPlan.reason, NIGHTLY_CATCHUP_REASON.UNSTAFFED_ROLE);
  assert.deepEqual(strictPlan.unstaffedRoles, [
    {role: 'corpus', reason: 'no-commissioned-workers', phaseDisposition: 'outstanding'},
    {role: 'models', reason: 'no-commissioned-workers', phaseDisposition: 'outstanding'},
    {role: 'physical', reason: 'insufficient-independent-hosts', phaseDisposition: 'outstanding'},
  ]);

  const partialPlan = planNightlyCatchUp({
    now: new Date('2026-12-18T01:00:00.000Z'),
    approvedSha: SHA_A,
    canonicalMainSha: SHA_A,
    workers: partialFleet,
    workerStates: healthyStates(partialFleet),
    requireFullStaff: false,
  });
  assert.equal(partialPlan.decision, NIGHTLY_CATCHUP_DECISION.ADMIT);
  assert.deepEqual(partialPlan.eligibleStaffedRoles, ['static']);
  assert.equal(partialPlan.unstaffedRoles.length, 3);
  assert.ok(partialPlan.conditions.includes(NIGHTLY_CATCHUP_REASON.UNSTAFFED_ROLE));

  const phases = {
    corpus: {outcome: 'outstanding', reason: 'no-commissioned-workers'},
    static: {outcome: 'complete', reason: 'validated-static-evidence'},
    models: {outcome: 'outstanding', reason: 'no-commissioned-workers'},
    physical: {outcome: 'outstanding', reason: 'insufficient-independent-hosts'},
    cleanup: {outcome: 'complete', reason: 'resources-released'},
  };
  seedClosedNight(fx, {
    date: '2026-12-18', sha: SHA_A, admittedAt: '2026-12-18T00:05:00.000Z',
    observedAt: '2026-12-18T00:20:00.000Z', phases,
  });
  const summary = buildNightlySummary({
    date: '2026-12-18', admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
    custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
    evidenceUid: fx.uid, checkCustody: false, now: () => new Date('2026-12-18T07:00:00.000Z'),
  });
  assert.equal(summary.disposition, NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF);
  assert.equal(summary.phases.static.disposition, NIGHTLY_PHASE_DISPOSITION.PASSED);
  assert.equal(summary.phases.static.complete, true);
  for (const unstaffed of ['corpus', 'models', 'physical']) {
    assert.equal(summary.phases[unstaffed].disposition, NIGHTLY_PHASE_DISPOSITION.OUTSTANDING);
    assert.equal(summary.phases[unstaffed].complete, false);
    assert.equal(summary.phases[unstaffed].outstanding, true);
    assert.equal(summary.phases[unstaffed].unstaffed, true);
  }
  assert.equal(summary.convergenceProbes.unstaffed, 3);
  assert.ok(summary.convergenceProbes.probes.every((p) =>
    p.disposition === CONVERGENCE_PROBE_DISPOSITION.UNSTAFFED));
});

test('case 6: stale proof flags clean/qualified ages, 24h early warning on behavioral work, coupled pairs, and 2-missed-night investigation',
  (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const now = new Date('2026-12-18T07:00:00.000Z'); // 08:00 Stockholm

    // Absent proof receipts stay explicitly null / unknown, never faked.
    const unknownFreshness = summarizeProofFreshness({now, proofReceipts: []});
    assert.equal(unknownFreshness.lastCleanProofAgeHours, null);
    assert.equal(unknownFreshness.lastQualifiedProofAgeHours, null);
    assert.equal(unknownFreshness.lastCleanProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(unknownFreshness.lastQualifiedProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);

    // Local git annotated proof tag written via canonical buildReceipt + buildTagBody.
    const repo = path.join(fx.root, 'proof-repo');
    fs.mkdirSync(repo);
    execGit(['init', '-q', '-b', 'main', repo]);
    fs.writeFileSync(path.join(repo, 'file.txt'), 'v1\n');
    execGit(['-C', repo, 'add', '.']);
    execGit(['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']);
    const gitSha = execGit(['-C', repo, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
    const receipt = validV1Receipt(PROOF.CORPUS_FULL, gitSha, '2026-12-17T01:00:00.000Z');
    const tagOid = execGit(['-C', repo, 'hash-object', '-t', 'tag', '-w', '--stdin'], {
      input: buildTagBody({proofId: PROOF.CORPUS_FULL, sha: gitSha, receipt}),
      encoding: 'utf8',
    }).trim();
    execGit(['-C', repo, 'update-ref', `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${gitSha}`,
      tagOid]);
    const gitFreshness = summarizeProofFreshness({now, repoRoot: repo, readGitProofs: true});
    assert.equal(gitFreshness.lastCleanProofAgeHours, 30);
    assert.equal(gitFreshness.lastQualifiedProofAgeHours, 30);
    assert.equal(gitFreshness.lastCleanProofSha, gitSha);

    // Clean proof 30h ago + qualified proof 10h ago + behavioral change 25h ago + 2 missed nights.
    const proofReceipts = [
      validV1Receipt(PROOF.CORPUS_FULL, SHA_A, '2026-12-17T01:00:00.000Z'),
      validV1Receipt(PROOF.CORPUS_FULL, SHA_B, '2026-12-17T21:00:00.000Z', 1),
    ];
    const behavioralCommits = [{
      sha: SHA_C,
      subject: 'raft runtime lifecycle adjustment',
      committedAt: '2026-12-17T06:00:00.000Z',
      paths: ['src/raft/raft-rs-operation-port.js'],
    }];
    const report = readNightlyCoverageStatus({
      now, lookbackNights: 2, admissionDirectory: fx.admissions,
      observationsDirectory: fx.observations, custodyDirectory: fx.custody,
      admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      proofReceipts, headSha: SHA_C, changedCommits: behavioralCommits, repoRoot: REPO_ROOT,
    });
    assert.equal(report.schema, NIGHTLY_COVERAGE_STATUS_SCHEMA);
    assert.equal(report.lastCleanProofAgeHours, 30);
    assert.equal(report.lastQualifiedProofAgeHours, 10);
    assert.equal(report.staleCleanProof, true);
    assert.equal(report.staleQualifiedProof, false);
    assert.equal(report.earlyWarning, true);
    assert.equal(report.earlyWarningReason, NIGHTLY_WARNING_REASON.BEHAVIORAL_UNVERIFIED_24H);
    assert.equal(report.consecutiveUnverifiedNights, 2);
    assert.equal(report.investigationRequired, true);
    assert.equal(report.investigationReason,
      NIGHTLY_INVESTIGATION_REASON.CONSECUTIVE_UNVERIFIED_NIGHTS);
    assert.deepEqual(report.investigationDates, ['2026-12-17', '2026-12-18']);
    assert.ok(report.deferredWitnesses.coupledPairs.length > 0);
    assert.ok(report.deferredWitnesses.coupledPairs.every((pair) =>
      pair.state === NIGHTLY_WITNESS_STATE.OUTSTANDING));

    // Inert-only changes over 24h do NOT trigger the behavioral early warning.
    const inertReport = readNightlyCoverageStatus({
      now, lookbackNights: 2, admissionDirectory: fx.admissions,
      observationsDirectory: fx.observations, custodyDirectory: fx.custody,
      admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      proofReceipts, headSha: SHA_C,
      changedCommits: [{
        sha: SHA_C, subject: 'docs note', committedAt: '2026-12-16T06:00:00.000Z',
        paths: ['docs/development/home-lab.md'],
      }],
    });
    assert.equal(inertReport.outstandingChanges.hasBehavioralChanges, false);
    assert.equal(inertReport.earlyWarning, false);

    // Recent behavioral change (<24h) does not yet trigger 24h warning.
    const freshChange = summarizeOutstandingChanges({
      now, baseProofSha: SHA_A, headSha: SHA_C,
      changedCommits: [{
        sha: SHA_C, subject: 'recent fix', committedAt: '2026-12-18T02:00:00.000Z',
        paths: ['src/raft/raft-rs-operation-port.js'],
      }],
    });
    assert.equal(freshChange.unverifiedBehavioralChangeAgeHours, 5);
    const planWithStale = planNightlyCatchUp({
      now: new Date('2026-12-18T01:00:00.000Z'), approvedSha: SHA_C, canonicalMainSha: SHA_C,
      workers: makeFleet(), workerStates: healthyStates(makeFleet()),
      proofFreshness: report.proofFreshness,
    });
    assert.equal(planWithStale.staleProof, true);
    assert.ok(planWithStale.conditions.includes(NIGHTLY_CATCHUP_REASON.STALE_PROOF));
  });

test('case 7: concurrent and repeated catch-up calls produce exactly one admission record',
  async (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const workers = makeFleet();
    const states = healthyStates(workers);
    let releaseObserve;
    let enteredObserve;
    const observeEntered = new Promise((resolve) => {
      enteredObserve = resolve;
    });
    const observeGate = new Promise((resolve) => {
      releaseObserve = resolve;
    });
    let observeRuns = 0;
    const common = {
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      now: () => new Date('2026-12-18T01:20:00.000Z'), mainSha: () => SHA_A,
      workers, workerStates: states,
    };
    const firstPromise = runNightlyCatchUp({
      ...common,
      observe: async ({admission}) => {
        observeRuns += 1;
        enteredObserve();
        await observeGate;
        return closeNightlyObservation({
          directory: fx.observations, admission, ownerUid: fx.uid,
          observedAt: '2026-12-18T01:30:00.000Z', phases: completePhases(),
        });
      },
    });
    await observeEntered;
    const second = await runNightlyCatchUp({
      ...common,
      observe: () => assert.fail('concurrent catch-up must never run a second observation'),
    });
    releaseObserve();
    const first = await firstPromise;
    assert.equal(first.decision, NIGHTLY_CATCHUP_DECISION.ADMIT);
    assert.equal(first.admitted, true);
    assert.equal(first.executed, true);
    assert.equal(second.admitted, false);
    assert.equal(second.executed, false);
    assert.equal(second.duplicatePrevented, true);
    assert.equal(observeRuns, 1);

    const third = await runNightlyCatchUp({
      ...common,
      observe: () => assert.fail('repeated catch-up must reuse completed observation'),
    });
    assert.equal(third.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(third.reason, NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED);
    assert.equal(third.duplicatePrevented, true);
    assert.deepEqual(fs.readdirSync(fx.admissions), ['2026-12-18.json']);
    assert.deepEqual(fs.readdirSync(fx.locks), []);
  });

test('case 8: delivery failure stays distinct from failed-execution and retries cleanly without re-running phases',
  async (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const date = '2026-12-18';
    seedClosedNight(fx, {
      date, sha: SHA_A, admittedAt: '2026-12-18T00:05:00.000Z',
      observedAt: '2026-12-18T00:50:00.000Z', phases: completePhases(), withProbes: true,
    });
    const gh = createFakeGh();
    const statusServer = await createFakeStatusServer(t, SHA_A);
    const retryOptions = {
      date, directory: fx.admissions, observations: fx.observations, custody: fx.custody,
      admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      run: gh.run, credential: () => 'fixture-status-token', request: statusServer.request,
      now: () => new Date('2026-12-18T01:00:00.000Z'),
    };

    // Attempt 1: GitHub release upload fails.
    gh.setFailNextUpload(true);
    const uploadFailed = await retryNightlyDelivery(retryOptions);
    assert.equal(uploadFailed.schema, NIGHTLY_DELIVERY_RETRY_SCHEMA);
    assert.equal(uploadFailed.disposition, NIGHTLY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(uploadFailed.executionDisposition, NIGHTLY_DISPOSITION.VERIFIED);
    assert.equal(uploadFailed.stage, NIGHTLY_DELIVERY_STAGE.EVIDENCE_UPLOAD);
    assert.equal(uploadFailed.evidenceUploaded, false);
    assert.equal(uploadFailed.statusDelivered, false);
    assert.equal(uploadFailed.phasesReexecuted, 0);
    assert.equal(uploadFailed.retryable, true);
    assert.doesNotMatch(uploadFailed.failureReason, /ghp_secret/u);

    const summaryAfterUploadFail = buildNightlySummary({
      date, admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(summaryAfterUploadFail.disposition, NIGHTLY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(summaryAfterUploadFail.executionDisposition, NIGHTLY_DISPOSITION.VERIFIED);
    assert.equal(summaryAfterUploadFail.delivery.disposition,
      NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(summaryAfterUploadFail.delivery.retryable, true);

    // Attempt 2: evidence upload succeeds, terminal commit-status POST fails.
    statusServer.setFailPost(true);
    const statusFailed = await retryNightlyDelivery({
      ...retryOptions, now: () => new Date('2026-12-18T01:05:00.000Z'),
    });
    assert.equal(statusFailed.disposition, NIGHTLY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(statusFailed.executionDisposition, NIGHTLY_DISPOSITION.VERIFIED);
    assert.equal(statusFailed.stage, NIGHTLY_DELIVERY_STAGE.STATUS_REPORT);
    assert.equal(statusFailed.evidenceUploaded, true);
    assert.equal(statusFailed.receiptVerified, true);
    assert.equal(statusFailed.statusDelivered, false);
    assert.equal(statusFailed.phasesReexecuted, 0);
    assert.equal(gh.uploadCount(), 2); // 1 failed + 1 succeeded

    // Attempt 3: status POST succeeds without re-uploading evidence or re-executing phases.
    statusServer.setFailPost(false);
    const delivered = await retryNightlyDelivery({
      ...retryOptions, now: () => new Date('2026-12-18T01:10:00.000Z'),
    });
    assert.equal(delivered.disposition, NIGHTLY_DELIVERY_DISPOSITION.DELIVERED);
    assert.equal(delivered.executionDisposition, NIGHTLY_DISPOSITION.VERIFIED);
    assert.equal(delivered.stage, NIGHTLY_DELIVERY_STAGE.COMPLETE);
    assert.equal(delivered.evidenceUploaded, true);
    assert.equal(delivered.receiptVerified, true);
    assert.equal(delivered.statusDelivered, true);
    assert.equal(delivered.phasesReexecuted, 0);
    assert.equal(delivered.retryable, false);
    assert.equal(gh.uploadCount(), 2); // verified custody receipt reused without re-upload!
    assert.equal(readNightlyDeliveryState({
      custody: fx.custody, date, sha: SHA_A, ownerUid: fx.uid,
    }).disposition, NIGHTLY_DELIVERY_DISPOSITION.DELIVERED);

    const summaryDelivered = buildNightlySummary({
      date, admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(summaryDelivered.disposition, NIGHTLY_DISPOSITION.VERIFIED);
    assert.equal(summaryDelivered.delivery.disposition, NIGHTLY_DELIVERY_DISPOSITION.DELIVERED);
    assert.equal(summaryDelivered.delivery.retryable, false);

    // Contrast: real execution failure keeps executionDisposition === failed-execution and preserves firstFailure.
    const failDate = '2026-12-17';
    const failPhases = {...completePhases(), corpus: {outcome: 'failure', reason: 'observed-test-failure'}};
    seedClosedNight(fx, {
      date: failDate, sha: SHA_B, admittedAt: '2026-12-17T00:05:00.000Z',
      observedAt: '2026-12-17T00:40:00.000Z', phases: failPhases,
    });
    fs.writeFileSync(path.join(fx.observations, 'runs', failDate, 'corpus-report.json'),
      JSON.stringify({
        candidate: {sha: SHA_B},
        planned: ['test/raft/quorum.test.js'],
        runs: [{
          checkout: {head: SHA_B},
          planned: ['test/raft/quorum.test.js'],
          elapsedMs: 33,
          results: [{
            file: 'test/raft/quorum.test.js',
            ok: false,
            attempts: [{
              attempt: 1, ok: false, failureClass: 'assertion-failure',
              firstFailureLine: 'AssertionError: quorum diverged token=ghp_1234567890abcdefghij',
              reasons: ['quorum mismatch'],
            }],
          }],
        }],
      }), {mode: 0o600});
    const failedSummary = buildNightlySummary({
      date: failDate, admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, checkCustody: false, now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(failedSummary.executionDisposition, NIGHTLY_DISPOSITION.FAILED_EXECUTION);
    assert.equal(failedSummary.disposition, NIGHTLY_DISPOSITION.FAILED_EXECUTION);
    assert.equal(failedSummary.firstFailures[0].identity, 'test/raft/quorum.test.js');
    assert.doesNotMatch(failedSummary.firstFailures[0].firstFailureLine, /ghp_1234567890/u);
    assert.match(formatNightlySummary(failedSummary), /firstFailures:/u);
  });

test('case 9: independent missing-night reader detects missed nights with zero admissions on disk and separates all dispositions',
  async (t) => {
    if (process.platform !== 'linux') return;
    // DST-safe expected date sequence check across spring-forward and fall-back.
    assert.deepEqual(expectedStockholmDates({
      now: new Date('2026-03-30T08:00:00.000Z'), lookbackNights: 3,
    }), ['2026-03-28', '2026-03-29', '2026-03-30']);
    assert.deepEqual(expectedStockholmDates({
      now: new Date('2026-10-26T08:00:00.000Z'), lookbackNights: 3,
    }), ['2026-10-24', '2026-10-25', '2026-10-26']);

    // Scheduler never woke: 0 files in admissions/observations/custody.
    const emptyFx = makeFixture(t);
    const silentScheduler = readNightlyCoverageStatus({
      now: new Date('2026-12-18T07:30:00.000Z'),
      lookbackNights: 4,
      admissionDirectory: emptyFx.admissions,
      observationsDirectory: emptyFx.observations,
      custodyDirectory: emptyFx.custody,
      admissionUid: emptyFx.uid, observerUid: emptyFx.uid, evidenceUid: emptyFx.uid,
    });
    assert.deepEqual(silentScheduler.expectedDates,
      ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
    assert.deepEqual(silentScheduler.missedAdmissions,
      ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
    assert.equal(silentScheduler.counts.missedAdmission, 4);
    assert.equal(silentScheduler.consecutiveMissedAdmissionNights, 4);
    assert.equal(silentScheduler.investigationRequired, true);
    assert.equal(silentScheduler.windowOpen, false);
    assert.equal(silentScheduler.catchUpEligible, false);

    // Mixed calendar separating verified, valid-reuse, unavailable-staff, failed-execution, delivery-failure, and missed-admission.
    const fx = makeFixture(t);
    const gh = createFakeGh();
    const server = await createFakeStatusServer(t, SHA_A);
    // 2026-12-14: verified + delivered
    seedClosedNight(fx, {
      date: '2026-12-14', sha: SHA_A, admittedAt: '2026-12-14T00:05:00.000Z',
      observedAt: '2026-12-14T00:40:00.000Z', phases: completePhases(), withProbes: true,
    });
    await retryNightlyDelivery({
      date: '2026-12-14', directory: fx.admissions, observations: fx.observations,
      custody: fx.custody, admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      run: gh.run, credential: () => 'tok', request: server.request,
      now: () => new Date('2026-12-14T00:45:00.000Z'),
    });
    // 2026-12-15: missed-admission (no files)
    // 2026-12-16: unavailable-staff (physical unstaffed)
    seedClosedNight(fx, {
      date: '2026-12-16', sha: SHA_A, admittedAt: '2026-12-16T00:05:00.000Z',
      observedAt: '2026-12-16T00:30:00.000Z',
      phases: {...completePhases(),
        physical: {outcome: 'outstanding', reason: 'insufficient-independent-hosts'}},
    });
    await retryNightlyDelivery({
      date: '2026-12-16', directory: fx.admissions, observations: fx.observations,
      custody: fx.custody, admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      run: gh.run, credential: () => 'tok', request: server.request,
      now: () => new Date('2026-12-16T00:35:00.000Z'),
    });
    // 2026-12-17: delivery-failure (verified execution, missing upload receipt)
    seedClosedNight(fx, {
      date: '2026-12-17', sha: SHA_A, admittedAt: '2026-12-17T00:05:00.000Z',
      observedAt: '2026-12-17T00:30:00.000Z', phases: completePhases(), withProbes: true,
    });
    // 2026-12-18 at 02:00 Stockholm (01:00Z): window open, missed admission -> catchUpEligible true!
    const mixed = readNightlyCoverageStatus({
      now: new Date('2026-12-18T01:00:00.000Z'),
      sinceDate: '2026-12-14',
      admissionDirectory: fx.admissions,
      observationsDirectory: fx.observations,
      custodyDirectory: fx.custody,
      admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
    });
    assert.deepEqual(mixed.completeNights, ['2026-12-14']);
    assert.deepEqual(mixed.missedAdmissions, ['2026-12-15', '2026-12-18']);
    assert.deepEqual(mixed.unavailableStaffNights, ['2026-12-16']);
    assert.deepEqual(mixed.deliveryFailureNights, ['2026-12-17']);
    assert.equal(mixed.windowOpen, true);
    assert.equal(mixed.catchUpEligible, true);
    assert.equal(mixed.consecutiveUnverifiedNights, 3); // 15, 16, 17 closed unverified
    assert.equal(mixed.investigationRequired, true);
    const rendered = formatNightlyCoverageStatus(mixed);
    assert.match(rendered, /missedAdmissions: 2026-12-15, 2026-12-18/u);
    assert.match(rendered, /deliveryFailure: 2026-12-17/u);
  });

test('case 10: all 3 canonical convergence probes are individually accounted and protected against forgery',
  (t) => {
    if (process.platform !== 'linux') return;
    assert.deepEqual(loadCanonicalConvergenceProbes(REPO_ROOT), EXPECTED_PROBES);
    const fx = makeFixture(t);
    const date = '2026-12-18';
    seedClosedNight(fx, {
      date, sha: SHA_A, admittedAt: '2026-12-18T00:05:00.000Z',
      observedAt: '2026-12-18T00:50:00.000Z', phases: completePhases(),
    });
    // Record probe 1 passed, probe 2 failed with secret in diagnostic, omit probe 3 (stays outstanding).
    recordNightlyConvergenceProbes({
      directory: fx.observations, date, sha: SHA_A, observedAt: '2026-12-18T00:49:00.000Z',
      ownerUid: fx.uid, repoRoot: REPO_ROOT,
      probes: [
        {
          path: EXPECTED_PROBES[0],
          disposition: CONVERGENCE_PROBE_DISPOSITION.PASSED,
          reason: 'observed-probe-pass',
          elapsedMs: 1200,
          attempts: 1,
          firstFailure: null,
        },
        {
          path: EXPECTED_PROBES[1],
          disposition: CONVERGENCE_PROBE_DISPOSITION.FAILED,
          reason: 'observed-probe-failure',
          elapsedMs: 3400,
          attempts: 1,
          firstFailure: {
            attempt: 1,
            failureClass: 'slo-breach',
            firstFailureLine: 'join exceeded SLO Bearer secret-token-value',
            reasons: ['convergence timeout'],
          },
        },
      ],
    });
    const stored = readNightlyConvergenceProbes({
      directory: fx.observations, date, sha: SHA_A, ownerUid: fx.uid, repoRoot: REPO_ROOT,
    });
    assert.equal(stored.probes.length, 2);
    assert.throws(() => readNightlyConvergenceProbes({
      directory: fx.observations, date, sha: SHA_B, ownerUid: fx.uid, repoRoot: REPO_ROOT,
    }), {code: 'invalid-nightly-convergence-probes'});
    assert.throws(() => recordNightlyConvergenceProbes({
      directory: fx.observations, date: '2026-12-19', sha: SHA_A,
      observedAt: '2026-12-19T00:10:00.000Z', ownerUid: fx.uid, repoRoot: REPO_ROOT,
      probes: [{path: 'test/forged.test.js', disposition: 'passed', reason: 'ok'}],
    }), {code: 'invalid-nightly-convergence-probes'});

    const summary = buildNightlySummary({
      date, admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, checkCustody: false, now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(summary.convergenceProbes.total, 3);
    assert.equal(summary.convergenceProbes.passed, 1);
    assert.equal(summary.convergenceProbes.failed, 1);
    assert.equal(summary.convergenceProbes.outstanding, 1);
    assert.equal(summary.convergenceProbes.unstaffed, 0);
    assert.deepEqual(summary.convergenceProbes.probes.map((p) => p.path), EXPECTED_PROBES);
    assert.equal(summary.convergenceProbes.probes[0].disposition,
      CONVERGENCE_PROBE_DISPOSITION.PASSED);
    assert.equal(summary.convergenceProbes.probes[1].disposition,
      CONVERGENCE_PROBE_DISPOSITION.FAILED);
    assert.equal(summary.convergenceProbes.probes[2].disposition,
      CONVERGENCE_PROBE_DISPOSITION.OUTSTANDING);
    assert.equal(summary.deferredWitnesses.outstandingProbeCount, 2);
    const probeFailure = summary.firstFailures.find((item) => item.identity === EXPECTED_PROBES[1]);
    assert.ok(probeFailure);
    assert.doesNotMatch(probeFailure.firstFailureLine, /secret-token-value/u);
    assert.equal(classifyNightlyObservationExecution({
      phases: completePhases(), corpus: null, phaseDetails: {},
    }), NIGHTLY_DISPOSITION.VERIFIED);
  });

function commitInRepo(repo, filePath, content, isoDate, subject) {
  const full = path.join(repo, filePath);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content);
  execGit(['-C', repo, 'add', filePath]);
  execGit(['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', subject], {
    env: {...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate},
  });
  return execGit(['-C', repo, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
}

function writeCanonicalProofTag(repo, {proofId, sha, receipt}) {
  const tagOid = execGit(['-C', repo, 'hash-object', '-t', 'tag', '-w', '--stdin'], {
    input: buildTagBody({proofId, sha, receipt}),
    encoding: 'utf8',
  }).trim();
  execGit(['-C', repo, 'update-ref', `refs/lagrange-proofs/${proofId}/${sha}`, tagOid]);
}

test('finding 1: canonical buildReceipt Git proof tags honor subjectSha, exclude release-artifact-v1, and classify retried v1 passes as qualified',
  (t) => {
    const fx = makeFixture(t);
    const repo = path.join(fx.root, 'canonical-proofs');
    fs.mkdirSync(repo);
    execGit(['init', '-q', '-b', 'main', repo]);
    const sha1 = commitInRepo(repo, 'src/a.js', 'export const a = 1;\n',
      '2026-12-16T00:00:00Z', 'commit 1');
    const sha2 = commitInRepo(repo, 'src/b.js', 'export const b = 2;\n',
      '2026-12-17T00:00:00Z', 'commit 2');
    const now = new Date('2026-12-18T06:00:00.000Z');

    // Negative control 1: release-artifact-v1 must NEVER count as behavioral proof.
    writeCanonicalProofTag(repo, {
      proofId: PROOF.RELEASE_ARTIFACT,
      sha: sha2,
      receipt: buildReceipt({
        proofId: PROOF.RELEASE_ARTIFACT, sha: sha2, completedAt: '2026-12-18T05:00:00.000Z',
      }),
    });
    const artifactOnly = summarizeProofFreshness({now, repoRoot: repo, readGitProofs: true});
    assert.equal(artifactOnly.lastCleanProofAgeHours, null);
    assert.equal(artifactOnly.lastQualifiedProofAgeHours, null);

    // Control 2: retried v1 corpus receipt MUST classify as qualified, NOT clean.
    const retriedV1 = validV1Receipt(PROOF.CORPUS_FULL, sha2, '2026-12-18T00:00:00.000Z', 2);
    writeCanonicalProofTag(repo, {proofId: PROOF.CORPUS_FULL, sha: sha2, receipt: retriedV1});
    const retriedFreshness = summarizeProofFreshness({now, repoRoot: repo, readGitProofs: true});
    assert.equal(retriedFreshness.lastCleanProofAgeHours, null);
    assert.equal(retriedFreshness.lastQualifiedProofAgeHours, 6);
    assert.equal(retriedFreshness.lastQualifiedProofSha, sha2);

    // Control 3: canonical clean release-full-v1 receipt on sha1 (30h ago) sets clean age=30h while qualified stays 6h.
    writeCanonicalProofTag(repo, {
      proofId: PROOF.RELEASE_FULL, sha: sha1,
      receipt: validV1Receipt(PROOF.RELEASE_FULL, sha1, '2026-12-17T00:00:00.000Z'),
    });
    const combined = summarizeProofFreshness({now, repoRoot: repo, readGitProofs: true});
    assert.equal(combined.lastCleanProofAgeHours, 30);
    assert.equal(combined.lastCleanProofSha, sha1);
    assert.equal(combined.lastQualifiedProofAgeHours, 6);
    assert.equal(combined.lastQualifiedProofSha, sha2);
  });

test('finding 2: git outstanding changes inspect per-commit paths across full range (>50 commits) without false positives on old inert commits',
  (t) => {
    const fx = makeFixture(t);
    const repo = path.join(fx.root, 'range-repo');
    fs.mkdirSync(repo);
    execGit(['init', '-q', '-b', 'main', repo]);
    const now = new Date('2026-12-18T12:00:00.000Z');
    // Inert commit 36h ago followed by behavioral commit 1h ago: age MUST be 1h (not 36h).
    const probeShardContent = fs.readFileSync(
      path.join(REPO_ROOT, 'test/shards/convergence-probes.txt'), 'utf8',
    );
    const repoBase = commitInRepo(repo, 'test/shards/convergence-probes.txt', probeShardContent,
      '2026-12-16T00:00:00Z', 'base');
    commitInRepo(repo, 'docs/notes.md', '# old inert doc\n', '2026-12-17T00:00:00Z', 'old inert');
    const headShort = commitInRepo(repo, 'src/live.js', 'export const live = 2;\n',
      '2026-12-18T11:00:00Z', 'fresh behavioral');
    const shortRange = summarizeOutstandingChanges({
      repoRoot: repo, baseProofSha: repoBase, headSha: headShort, now,
    });
    assert.equal(shortRange.hasBehavioralChanges, true);
    assert.equal(shortRange.unverifiedBehavioralChangeAgeHours, 1);
    const shortStatus = readNightlyCoverageStatus({
      now, lookbackNights: 1, admissionDirectory: fx.admissions,
      observationsDirectory: fx.observations, custodyDirectory: fx.custody,
      admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      repoRoot: repo, headSha: headShort,
      proofReceipts: [validV1Receipt(PROOF.CORPUS_FULL, repoBase, '2026-12-16T00:00:00.000Z')],
    });
    assert.equal(shortStatus.earlyWarning, false);

    // >50 commits: old behavioral commit at position 55 (30h ago) followed by 54 inert commits MUST trigger 24h warning.
    const longRepo = path.join(fx.root, 'long-range-repo');
    fs.mkdirSync(longRepo);
    execGit(['init', '-q', '-b', 'main', longRepo]);
    const longBase = commitInRepo(longRepo, 'test/shards/convergence-probes.txt', probeShardContent,
      '2026-12-16T00:00:00Z', 'base');
    commitInRepo(longRepo, 'src/deep.js', 'export const deep = 1;\n',
      '2026-12-17T06:00:00Z', 'behavioral at pos 55');
    let longHead = longBase;
    for (let idx = 0; idx < 54; idx += 1) {
      longHead = commitInRepo(longRepo, `docs/note-${idx}.md`, `note ${idx}\n`,
        '2026-12-18T11:30:00Z', `inert ${idx}`);
    }
    const longRange = summarizeOutstandingChanges({
      repoRoot: longRepo, baseProofSha: longBase, headSha: longHead, now,
    });
    assert.equal(longRange.commitCount, 55);
    assert.equal(longRange.commits.length, 50);
    assert.equal(longRange.unverifiedBehavioralChangeAgeHours, 30);
    const longStatus = readNightlyCoverageStatus({
      now, lookbackNights: 1, admissionDirectory: fx.admissions,
      observationsDirectory: fx.observations, custodyDirectory: fx.custody,
      admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      repoRoot: longRepo, headSha: longHead,
      proofReceipts: [validV1Receipt(PROOF.CORPUS_FULL, longBase, '2026-12-16T00:00:00.000Z')],
    });
    assert.equal(longStatus.earlyWarning, true);
    assert.equal(longStatus.earlyWarningReason, NIGHTLY_WARNING_REASON.BEHAVIORAL_UNVERIFIED_24H);
  });

test('finding 3 & 8: upload-only custody never fabricates statusDelivered, corrupt delivery state fails closed, and invalid custody makes zero gh calls',
  async (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const date = '2026-12-18';
    seedClosedNight(fx, {
      date, sha: SHA_A, admittedAt: '2026-12-18T00:05:00.000Z',
      observedAt: '2026-12-18T00:40:00.000Z', phases: completePhases(), withProbes: true,
    });
    const gh = createFakeGh();
    // Upload evidence ONLY without delivering terminal GitHub commit status.
    publishNightlyEvidence({
      date, admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      directory: fx.admissions, observations: fx.observations, custody: fx.custody, run: gh.run,
    });
    const uploadOnlySummary = buildNightlySummary({
      date, admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(uploadOnlySummary.disposition, NIGHTLY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(uploadOnlySummary.executionDisposition, NIGHTLY_DISPOSITION.VERIFIED);
    assert.equal(uploadOnlySummary.delivery.evidenceUploaded, true);
    assert.equal(uploadOnlySummary.delivery.receiptVerified, true);
    assert.equal(uploadOnlySummary.delivery.statusDelivered, false);
    assert.equal(uploadOnlySummary.delivery.retryable, true);

    // Cross-field inconsistency in delivery state record is refused.
    assert.throws(() => recordNightlyDeliveryState({
      custody: fx.custody, date, sha: SHA_A, uid: fx.uid,
      disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERED,
      stage: NIGHTLY_DELIVERY_STAGE.STATUS_REPORT,
      evidenceUploaded: true, receiptVerified: true, statusDelivered: false,
      assetUrl: null, failureReason: null, recordedAt: '2026-12-18T01:00:00.000Z',
    }), {code: 'invalid-nightly-delivery-state'});

    // Corrupt .delivery.json alongside valid custody receipt MUST fail closed (never delivered).
    fs.writeFileSync(path.join(fx.custody, `${date}.delivery.json`), '{corrupt json',
      {mode: 0o600});
    const corruptSummary = buildNightlySummary({
      date, admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(corruptSummary.disposition, NIGHTLY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(corruptSummary.delivery.statusDelivered, false);
    assert.equal(corruptSummary.delivery.retryable, false);
    assert.equal(corruptSummary.delivery.failureReason, 'invalid-delivery-state');

    // Finding 8: invalid/tampered custody receipt fails closed with ZERO gh calls.
    fs.chmodSync(path.join(fx.custody, `${date}.json`), 0o600);
    fs.writeFileSync(path.join(fx.custody, `${date}.json`), '{"tampered":true}\n', {mode: 0o600});
    let ghCalls = 0;
    const refused = await retryNightlyDelivery({
      date, directory: fx.admissions, observations: fx.observations, custody: fx.custody,
      admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid,
      run: () => {
        ghCalls += 1;
        return '';
      },
      credential: () => 'tok',
      request: () => assert.fail('invalid custody must not contact status API'),
      now: () => new Date('2026-12-18T01:15:00.000Z'),
    });
    assert.equal(ghCalls, 0);
    assert.equal(refused.disposition, NIGHTLY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(refused.retryable, false);
  });

test('finding 5 & 7: wrong-SHA corpus-report cannot forge passed probes, and missed admission requires >=5 physical hosts to be staffed',
  (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const date = '2026-12-18';
    seedClosedNight(fx, {
      date, sha: SHA_A, admittedAt: '2026-12-18T00:05:00.000Z',
      observedAt: '2026-12-18T00:40:00.000Z', phases: completePhases('validated-corpus-proof'),
    });
    // Write a wrong-SHA corpus-report.json claiming all 3 convergence probes passed.
    const wrongSha = 'f'.repeat(40);
    const forgedRuns = EXPECTED_PROBES.map((probePath) => ({
      checkout: {head: wrongSha},
      planned: [probePath],
      elapsedMs: 10,
      results: [{file: probePath, ok: true, attempts: [{attempt: 1, ok: true}]}],
    }));
    fs.writeFileSync(path.join(fx.observations, 'runs', date, 'corpus-report.json'),
      JSON.stringify({candidate: {sha: wrongSha}, planned: EXPECTED_PROBES, runs: forgedRuns}),
      {mode: 0o600});
    const summary = buildNightlySummary({
      date, admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, checkCustody: false, now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(summary.convergenceProbes.passed, 0);
    assert.equal(summary.convergenceProbes.outstanding, 3);

    // Finding 7: 1 physical worker on a missed admission MUST mark physical as unstaffed (<5).
    const missedSummary = buildNightlySummary({
      date: '2026-12-19', admissionDirectory: fx.admissions, observationsDirectory: fx.observations,
      custodyDirectory: fx.custody, admissionUid: fx.uid, observerUid: fx.uid,
      evidenceUid: fx.uid, checkCustody: false,
      workers: [{name: 'lab-1', address: '192.168.1.1', guestAddress: '192.168.1.101',
        roles: ['corpus', 'static', 'models', 'physical']}],
      now: () => new Date('2026-12-19T07:00:00.000Z'),
    });
    assert.equal(missedSummary.phases.physical.unstaffed, true);
    assert.equal(missedSummary.phases.corpus.unstaffed, false);
  });

test('finding 6 & 9: date traversal refused before fs access, untrusted approval rethrows, dead-PID lock recovers, and probe reasons scrub secrets',
  async (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const workers = makeFleet();
    const catchUpBase = {
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      mainSha: () => SHA_A, workers, workerStates: healthyStates(workers),
    };
    for (const badDate of ['../escape', '../../etc', '2026-02-31']) {
      await assert.rejects(() => runNightlyCatchUp({
        ...catchUpBase, targetDate: badDate, now: () => new Date('2026-12-18T01:00:00.000Z'),
      }), {code: 'invalid-nightly-catchup-date'});
      assert.throws(() => recordNightlyConvergenceProbes({
        directory: fx.observations, date: badDate, sha: SHA_A,
        observedAt: '2026-12-18T01:00:00.000Z', ownerUid: fx.uid, probes: [],
      }), {code: 'invalid-nightly-convergence-probes'});
      assert.throws(() => readNightlyConvergenceProbes({
        directory: fx.observations, date: badDate, sha: SHA_A, ownerUid: fx.uid,
      }), {code: 'invalid-nightly-convergence-probes'});
    }
    assert.equal(fs.existsSync(path.join(fx.root, 'escape.catchup.lock')), false);

    // Finding 9a: untrusted world-writable approval file rethrows instead of silent refusal.
    fs.chmodSync(fx.approval, 0o666);
    await assert.rejects(() => runNightlyCatchUp({
      ...catchUpBase, now: () => new Date('2026-12-18T01:00:00.000Z'),
    }), /nightly-admission-file-untrusted/u);
    fs.chmodSync(fx.approval, 0o600);

    // Finding 9b: dead-PID stale lockfile is recovered while live-PID lockfile stays contended.
    const lockFile = path.join(fx.locks, '2026-12-18.catchup.lock');
    const writeLock = (pid) => fs.writeFileSync(lockFile, JSON.stringify({
      pid, date: '2026-12-18', acquiredAt: '2026-12-18T00:01:00.000Z',
    }) + '\n', {mode: 0o600});
    writeLock(process.pid);
    const liveContended = await runNightlyCatchUp({
      ...catchUpBase, now: () => new Date('2026-12-18T01:00:00.000Z'),
    });
    assert.equal(liveContended.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
    assert.equal(liveContended.reason, NIGHTLY_CATCHUP_REASON.LOCK_CONTENDED);
    writeLock(99999999);
    const recovered = await runNightlyCatchUp({
      ...catchUpBase, now: () => new Date('2026-12-18T01:05:00.000Z'),
    });
    assert.equal(recovered.decision, NIGHTLY_CATCHUP_DECISION.ADMIT);
    assert.equal(recovered.admitted, true);
    assert.equal(fs.existsSync(lockFile), false);

    // Finding 9c: probe entry reason scrubs secret tokens before persistence.
    const savedProbes = recordNightlyConvergenceProbes({
      directory: fx.observations, date: '2026-12-18', sha: SHA_A,
      observedAt: '2026-12-18T01:10:00.000Z', ownerUid: fx.uid, repoRoot: REPO_ROOT,
      probes: [{
        path: EXPECTED_PROBES[0], disposition: CONVERGENCE_PROBE_DISPOSITION.FAILED,
        reason: 'probe failed Authorization: Bearer super-secret-reason-token',
        elapsedMs: 100, attempts: 1, firstFailure: null,
      }],
    });
    assert.doesNotMatch(savedProbes.probes[0].reason, /super-secret-reason-token/u);
  });

const V045_SUBJECT_SHA = '9e176795ea91807c12f60d754b3c494dcbb94485';

function seedRealV045TagIntoRepo(repo, entry, refName) {
  const commonObj = path.join(path.resolve(REPO_ROOT, execGit(['-C', REPO_ROOT, 'rev-parse', '--git-common-dir'], {encoding: 'utf8'}).trim()), 'objects');
  fs.writeFileSync(path.join(repo, '.git', 'objects', 'info', 'alternates'), `${commonObj}\n`);
  const raw = Buffer.from(entry.base64, 'base64');
  const local = spawnGit(['-C', REPO_ROOT, 'cat-file', 'tag', entry.objectSha], {});
  if (local.status === 0 && Buffer.isBuffer(local.stdout)) {
    assert.equal(local.stdout.equals(raw), true, 'local v0.4.5 Git tag must match fixture verbatim');
  }
  const writtenOid = execGit(['-C', repo, 'hash-object', '-t', 'tag', '-w', '--stdin'],
    {input: raw, encoding: 'utf8'}).trim();
  assert.equal(writtenOid, entry.objectSha, 'seeded tag OID must match exact historical v0.4.5 SHA-1');
  execGit(['-C', repo, 'update-ref', refName, writtenOid]);
  return writtenOid;
}

test('item 4.1: real v0.4.5 corpus+release tag citations prevent advancing clean proof and incomplete citations fail closed',
  (t) => {
    const fx = makeFixture(t);
    const now = new Date('2026-12-18T06:00:00.000Z');
    const repo = path.join(fx.root, 'v045-citations');
    fs.mkdirSync(repo);
    execGit(['init', '-q', '-b', 'main', repo]);
    const cleanSha = commitInRepo(repo, 'src/clean.js', 'export const ok = 1;\n',
      '2026-12-14T00:00:00Z', 'earlier clean commit');
    const corpusRef = `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${V045_SUBJECT_SHA}`;
    const releaseRef = `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/${V045_SUBJECT_SHA}`;
    seedRealV045TagIntoRepo(repo, HISTORICAL_RECEIPT_TAGS.V045_CORPUS, corpusRef);
    seedRealV045TagIntoRepo(repo, HISTORICAL_RECEIPT_TAGS.V045_RELEASE, releaseRef);

    // Real v0.4.5 pair alone: lastCleanProof MUST stay unknown/null while lastQualifiedProof advances.
    const v045Only = summarizeProofFreshness({now, repoRoot: repo, readGitProofs: true});
    assert.equal(v045Only.lastCleanProofSha, null);
    assert.equal(v045Only.lastCleanProofAgeHours, null);
    assert.equal(v045Only.lastCleanProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(v045Only.lastQualifiedProofSha, V045_SUBJECT_SHA);
    assert.equal(v045Only.lastQualifiedProofAt, '2026-12-15T01:31:17.887Z');
    assert.equal(v045Only.citationStatus, NIGHTLY_CITATION_STATUS.VERIFIED);
    assert.deepEqual(v045Only.incompleteCitations, []);

    // With an earlier truly clean proof, v0.4.5 still NEVER advances lastCleanProof.
    writeCanonicalProofTag(repo, {
      proofId: PROOF.CORPUS_FULL, sha: cleanSha,
      receipt: validV1Receipt(PROOF.CORPUS_FULL, cleanSha, '2026-12-14T06:00:00.000Z'),
    });
    const withEarlierClean = summarizeProofFreshness({now, repoRoot: repo, readGitProofs: true});
    assert.equal(withEarlierClean.lastCleanProofSha, cleanSha);
    assert.equal(withEarlierClean.lastCleanProofAgeHours, 96);
    assert.equal(withEarlierClean.lastQualifiedProofSha, V045_SUBJECT_SHA);

    // Incomplete citation history (v0.4.5 release tag without its cited corpus tag): never advances clean!
    const incRepo = path.join(fx.root, 'v045-missing-citation');
    fs.mkdirSync(incRepo);
    execGit(['init', '-q', '-b', 'main', incRepo]);
    seedRealV045TagIntoRepo(incRepo, HISTORICAL_RECEIPT_TAGS.V045_RELEASE, releaseRef);
    const incomplete = summarizeProofFreshness({now, repoRoot: incRepo, readGitProofs: true});
    assert.equal(incomplete.lastCleanProofSha, null);
    assert.equal(incomplete.lastCleanProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(incomplete.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(incomplete.incompleteCitations.length, 1);
    assert.equal(incomplete.incompleteCitations[0].reason, 'cited-proof-unavailable');

    // Unknown / unreadable Git proof history never fabricates a clean proof timestamp.
    const unreadable = summarizeProofFreshness({
      now, repoRoot: repo, readGitProofs: true, git: () => ({status: 128, stdout: ''}),
    });
    assert.equal(unreadable.lastCleanProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(unreadable.citationStatus, NIGHTLY_CITATION_STATUS.UNKNOWN);
  });

test('item 4.2: coverage CLI defaults to canonical HEAD + verified Git proofs and distinguishes unknown from no-changes',
  (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const now = new Date('2026-12-18T12:00:00.000Z');
    const probeShard = fs.readFileSync(
      path.join(REPO_ROOT, 'test/shards/convergence-probes.txt'), 'utf8',
    );
    const repo = path.join(fx.root, 'cli-defaults-repo');
    fs.mkdirSync(repo);
    execGit(['init', '-q', '-b', 'main', repo]);
    const baseSha = commitInRepo(repo, 'test/shards/convergence-probes.txt', probeShard,
      '2026-12-16T00:00:00Z', 'base');
    const cliArgs = ['--repo', repo, '--lookback', '2',
      '--admissions', fx.admissions, '--observations', fx.observations, '--custody', fx.custody];
    const uidOverrides = {now, admissionUid: fx.uid, observerUid: fx.uid, evidenceUid: fx.uid};
    const corpusTag = (completedAt, retryCount = 0) => writeCanonicalProofTag(repo, {
      proofId: PROOF.CORPUS_FULL, sha: baseSha,
      receipt: validV1Receipt(PROOF.CORPUS_FULL, baseSha, completedAt, retryCount),
    });

    // No proof tags yet: state=unknown, hasBehavioralChanges=null (NOT false!), earlyWarning NOT suppressed.
    const noProofs = runNightlyCoverageStatusCli(cliArgs, uidOverrides);
    assert.equal(noProofs.report.outstandingChanges.state, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(noProofs.report.outstandingChanges.hasBehavioralChanges, null);
    assert.equal(noProofs.report.outstandingChanges.reason,
      NIGHTLY_OUTSTANDING_CHANGES_REASON.MISSING_BASE_PROOF);
    assert.equal(noProofs.report.earlyWarning, true);
    const pf = noProofs.report.proofFreshness;
    assert.deepEqual([noProofs.report.earlyWarningReason, pf.proofSource, pf.proofRefCount],
      [NIGHTLY_WARNING_REASON.UNKNOWN_CHANGE_HISTORY, 'local-git-refs', 0]);
    assert.match(noProofs.output, /outstandingChanges=unknown\(missing-base-proof-sha\)/u);

    // Qualified-only proof at HEAD (zero clean proofs): MUST NOT silence earlyWarning!
    corpusTag('2026-12-18T05:00:00.000Z', 1);
    const qualOnly = runNightlyCoverageStatusCli(cliArgs, uidOverrides);
    assert.equal(qualOnly.report.proofFreshness.lastCleanProofSha, null);
    assert.equal(qualOnly.report.proofFreshness.lastQualifiedProofSha, baseSha);
    assert.equal(qualOnly.report.outstandingChanges.state, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(qualOnly.report.earlyWarning, true);
    assert.equal(qualOnly.report.earlyWarningReason, NIGHTLY_WARNING_REASON.UNKNOWN_CHANGE_HISTORY);

    // Add clean proof at HEAD: CLI resolves HEAD + Git proof by default -> known, hasBehavioralChanges=false.
    corpusTag('2026-12-18T06:00:00.000Z');
    const atCleanHead = runNightlyCoverageStatusCli(cliArgs, uidOverrides);
    assert.equal(atCleanHead.report.outstandingChanges.state, NIGHTLY_FRESHNESS_STATE.KNOWN);
    assert.equal(atCleanHead.report.outstandingChanges.hasBehavioralChanges, false);
    assert.equal(atCleanHead.report.earlyWarning, false);
    assert.equal(atCleanHead.report.proofFreshness.lastCleanProofSha, baseSha);
    assert.match(atCleanHead.output, /localGitProofs\(refs=1\)/u);
    assert.match(atCleanHead.output, /outstandingChanges=known\(behavioral=false,paths=0\)/u);

    // Behavioral commit >24h old triggers 24h warning; 2 missed closed nights keep investigation escalation.
    commitInRepo(repo, 'src/engine.js', 'export const v = 2;\n', '2026-12-17T06:00:00Z', 'old');
    const staleCli = runNightlyCoverageStatusCli(cliArgs, uidOverrides);
    assert.equal(staleCli.report.outstandingChanges.hasBehavioralChanges, true);
    assert.equal(staleCli.report.earlyWarning, true);
    assert.equal(staleCli.report.earlyWarningReason,
      NIGHTLY_WARNING_REASON.BEHAVIORAL_UNVERIFIED_24H);
    assert.equal(staleCli.report.investigationRequired, true);
  });

test('item 4.3: controller-wired catch-up probes workers by default and enforces window, double-call, cutoff, and slept-through rules',
  async (t) => {
    if (process.platform !== 'linux') return;
    const fx = makeFixture(t);
    const workers = makeFleet();
    const states = healthyStates(workers);
    const dispatched = [];
    const cliFlags = ['--json', '--admissions', fx.admissions, '--observations', fx.observations,
      '--locks', fx.locks, '--approval', fx.approval];
    const baseOpts = {
      directory: fx.admissions, observationsDirectory: fx.observations, lockDirectory: fx.locks,
      approval: fx.approval, ownerUid: fx.uid, approvalUid: fx.uid, observerUid: fx.uid,
      mainSha: () => SHA_A, readWorkers: () => workers,
      dispatch: async ({admission}) => dispatched.push({date: admission.date, sha: admission.sha}),
    };
    const wireProbe = (replyFor) => (input) => probeNightlyWorkerStates({
      ...input, runSsh: async (worker, reqJson) => replyFor(worker, JSON.parse(reqJson)),
    });
    const at = (iso) => () => new Date(iso);

    // 0. Unreachable workers via SSH inspect probe fail closed with missing-telemetry (no synthetic workerStates).
    const unreachable = await runNightlyCatchUpCli(cliFlags, {
      ...baseOpts, now: at('2026-12-17T23:05:00.000Z'),
      probeWorkerStates: wireProbe(() => ({status: 255, stdout: ''})),
    });
    assert.equal(unreachable.exitCode, 1);
    assert.equal(unreachable.result.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
    assert.equal(unreachable.result.reason, NIGHTLY_CATCHUP_REASON.MISSING_TELEMETRY);
    assert.equal(dispatched.length, 0);

    // 1. Healthy SSH inspect probe admits & dispatches once inside approved window (00:05 Stockholm).
    let probeCalls = 0;
    const healthyProbe = wireProbe((_worker, request) => ({
      status: 0,
      stdout: JSON.stringify({
        schema: 'nightly-lab-worker/1', eligible: (probeCalls += 1) > 0,
        cleanup: {outcome: 'complete', reason: 'resources-released'},
        request, observedAt: '2026-12-17T23:05:01.000Z',
      }),
    }));
    const wake = await runNightlyCatchUpCli(cliFlags, {
      ...baseOpts, now: at('2026-12-17T23:05:00.000Z'), probeWorkerStates: healthyProbe,
    });
    assert.equal(wake.exitCode, 0);
    assert.equal(wake.result.decision, NIGHTLY_CATCHUP_DECISION.ADMIT);
    assert.equal(wake.result.admitted, true);
    assert.equal(wake.result.executed, true);
    assert.equal(probeCalls, 1);
    assert.equal(wake.result.plan.missingTelemetryWorkers.length, 4);
    assert.deepEqual(dispatched, [{date: '2026-12-18', sha: SHA_A}]);

    // 2. Double invocation via CLI prevents duplicate admission, dispatch, and redundant probing.
    const dup = await runNightlyCatchUpCli(cliFlags, {
      ...baseOpts, now: at('2026-12-18T00:30:00.000Z'), probeWorkerStates: healthyProbe,
    });
    assert.equal(dup.exitCode, 0);
    assert.equal(dup.result.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(dup.result.reason, NIGHTLY_CATCHUP_REASON.ALREADY_ADMITTED);
    assert.equal(dup.result.duplicatePrevented, true);
    assert.equal(probeCalls, 1);
    assert.equal(dispatched.length, 1);

    // 3. Refusal after 06:00 Stockholm cutoff on next day: exit 1, zero admissions/dispatches.
    const afterCutoff = await runNightlyCatchUpCli([], {
      ...baseOpts, now: at('2026-12-19T05:05:00.000Z'), workerStates: states,
    });
    assert.equal(afterCutoff.exitCode, 1);
    assert.equal(afterCutoff.result.decision, NIGHTLY_CATCHUP_DECISION.REFUSED);
    assert.equal(afterCutoff.result.reason, NIGHTLY_CATCHUP_REASON.WINDOW_CLOSED);
    assert.equal(fs.existsSync(path.join(fx.admissions, '2026-12-19.json')), false);

    // 4. Slept-through midnight (wakes 03:30 Stockholm on 2026-12-20): admits & dispatches once.
    const slept = await runNightlyControllerCatchUp({
      ...baseOpts, now: at('2026-12-20T02:30:00.000Z'), workerStates: states,
    });
    assert.equal(slept.decision, NIGHTLY_CATCHUP_DECISION.ADMIT);
    assert.equal(slept.reason, NIGHTLY_CATCHUP_REASON.SLEPT_THROUGH_MIDNIGHT);
    assert.deepEqual(dispatched, [{date: '2026-12-18', sha: SHA_A}, {date: '2026-12-20', sha: SHA_A}]);
    assert.equal((await runNightlyCatchUpCli(['--dry-run'],
      {...baseOpts, readWorkers: () => assert.fail('invalid flag')})).exitCode, 1);
  });

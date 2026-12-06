import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {execFileSync, spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {execGit, spawnGit} from '../../scripts/checks/git-invocation.js';
import {runTestFileSync} from '../../scripts/run-test-files.js';
import {stageNightlySource} from '../../scripts/lab/nightly-source.js';
import {watchNightlyCommand} from '../../scripts/lab/nightly-thermal.js';
import {checkPhysicalBuildContext, observeGuestCleanup, observePhysicalLease, recoveryVerdict,
  runNightlyPhysical} from '../../scripts/checks/nightly-physical.js';
import {buildScenarioEntry} from '../../test/distributed/harness/report-writer.js';
import {assertNightlyDirectory, freezeNightlyAdmission} from '../../scripts/nightly-lab-admission.js';
import {
  closeNightlyObservation, readNightlyObservation, readProtectedPhase,
  validateNightlyObservation,
} from '../../scripts/nightly-lab-observation.js';
import {
  nightlyDeadline, nightlyPhysicalScenarioConfig, parseNightlyWorkers,
  readNightlyCommissionedInventory,
} from '../../scripts/lab/nightly-worker-config.js';
import {INSPECTION, assertCommissionedLock, assertJailMapping, inspectWorker, observeCommissionedLock, parseWorkerRequest, prepareNightlyCorpusFixture} from '../../scripts/lab/nightly-worker.js';
import {
  observeNightlyLab, planNightlyPhases, resolveNightlyCorpusProof, runPhase, workerResult,
} from '../../scripts/lab/nightly-execution.js';
import {CORPUS_FULL_PROOF} from '../../scripts/proof-authority.js';
import {MOVIELENS_FILE, READINESS, startHeldLabCommand} from '../../scripts/lab/probe.js';

const SHA = 'f'.repeat(40);
const DATE = '2024-01-03';
const FROZEN = '2024-01-03T00:15:00.000Z';
const PHASES = ['corpus', 'static', 'models', 'physical'];
const ABSENT = {outcome: 'outstanding', reason: 'window-closed'};
const NO_WORK = {outcome: 'complete', reason: 'nothing-admitted'};

function phases() {
  return {...Object.fromEntries(PHASES.map((phase) => [phase, ABSENT])), cleanup: NO_WORK};
}

test('inspection runs the production directory, mapping and fixture checks', () => {
  assert.ok(Object.isFrozen(INSPECTION));
  assert.equal(INSPECTION.directory, assertNightlyDirectory);
  assert.equal(INSPECTION.mapping, assertJailMapping);
  assert.equal(INSPECTION.fixture, prepareNightlyCorpusFixture);
});

test('an observed lock file that no bind reaches is refused by the real mount table', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-unbound-lock-'));
  const view = path.join(directory, 'machine.lock');
  fs.writeFileSync(view, '');
  const stat = fs.lstatSync(view, {bigint: true});
  const local = {lockDev: String(stat.dev), lockIno: String(stat.ino), lockRoot: view};
  try {
    assert.throws(() => observeCommissionedLock(local, view), /^Error: worker-refused$/u);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('inspection refuses a worker whose jail mapping fails, after the directory check', () => {
  const calls = [];
  const check = (name, refusal) => () => {
    calls.push(name);
    if (refusal) throw new Error(refusal);
  };
  const checks = {thermal: check('thermal'), directory: check('directory'),
    mapping: check('mapping', 'worker-refused'), fixture: check('fixture')};
  const refused = inspectWorker({phase: 'corpus'}, '/provisioned', 0, checks);
  assert.equal(refused.eligible, undefined);
  assert.deepEqual(refused.verdict, {outcome: 'error', reason: 'worker-refused'});
  assert.deepEqual(calls, ['thermal', 'directory', 'mapping']);
  calls.length = 0;
  const admitted = inspectWorker({phase: 'corpus'}, '/provisioned', 0, {...checks, mapping: check('mapping')});
  assert.equal(admitted.eligible, true);
  assert.deepEqual(calls, ['thermal', 'directory', 'mapping', 'fixture']);
});

test('the lock identity is the commissioned inode, singly linked, reached through the commissioned bind root', () => {
  const view = '/run/lock/lagrange-lab/machine.lock';
  const root = '/home/lab user/.lab/machine.lock';
  const local = {lockDev: '66306', lockIno: '50776417', lockRoot: root};
  const lock = (nlink, ino = 50776417n) => ({isFile: () => true, dev: 66306n, ino, nlink});
  // mountinfo escapes a space as \040; the parent ID shows which entry is stacked on which.
  const entry = (id, parent, entryRoot, point = view) =>
    `${id} ${parent} 259:2 ${entryRoot.replaceAll(' ', '\\040')} ${point} rw,relatime shared:1 - ext4 /dev/x rw`;
  const intact = [entry(30, 1, '/', '/'), entry(819, 661, root)].join('\n');
  const refused = (data, observed = lock(1n)) =>
    assert.throws(() => assertCommissionedLock(local, observed, data, view), /^Error: worker-refused$/u);
  assert.doesNotThrow(() => assertCommissionedLock(local, lock(1n), intact, view));
  // The canonical file was removed and recreated: the bind still shows the old inode.
  refused(intact, lock(0n));
  refused(intact, lock(2n));
  refused(intact, lock(1n, 50776400n));
  // Renamed inside its directory: same inode, still singly linked, but the bind root names the old file.
  refused(entry(819, 661, `${root}.old`));
  refused(entry(819, 661, `${root}//deleted`));
  // No entry for the view: the bind is gone and the placeholder is a different file anyway.
  refused(entry(30, 1, '/', '/'));
  refused(entry(819, 661, root, '/run/lock/lagrange-lab/other.lock'));
  const uncommissioned = {...local, lockRoot: undefined};
  assert.throws(() => assertCommissionedLock(uncommissioned, lock(1n), intact, view), /^Error: worker-refused$/u);
  // A second bind stacked on the first: the effective entry is the one nothing is stacked on.
  assert.doesNotThrow(() => assertCommissionedLock(local, lock(1n),
    [entry(820, 819, root), entry(819, 661, `${root}.old`)].join('\n'), view));
  refused([entry(819, 661, root), entry(820, 819, `${root}.old`)].join('\n'));
  refused([entry(819, 661, root), entry(820, 661, root)].join('\n'));
});

test('different wall-clock lengths both close at exactly 06 Stockholm civil time', () => {
  assert.equal(new Date(nightlyDeadline('2026-03-29')).toISOString(), '2026-03-29T04:00:00.000Z');
  assert.equal(new Date(nightlyDeadline('2026-10-25')).toISOString(), '2026-10-25T05:00:00.000Z');
  assert.throws(() => nightlyDeadline('2026-02-31'));
  assert.throws(() => nightlyDeadline('../config'));
});

test('admission refuses a worker that cannot make the jail\'s subordinate mapping', () => {
  const calls = [];
  const unmapped = (command, args, options) => {
    calls.push({command, args, lockDirectory: options.env.LAB_LOCK_DIR, cwd: options.cwd});
    return {status: 1};
  };
  assert.throws(() => assertJailMapping(unmapped), /^Error: worker-refused$/u);
  assert.deepEqual(calls, [{
    command: '/usr/bin/unshare', args: ['--map-auto', '--map-root-user', '/bin/true'],
    lockDirectory: '/var/lock/lagrange-lab', cwd: '/',
  }]);
  // util-linux older than 2.38 rejects the option; a missing helper never starts.
  assert.throws(() => assertJailMapping(() => ({status: null, error: new Error('ENOENT')})),
    /^Error: worker-refused$/u);
  assert.doesNotThrow(() => assertJailMapping(() => ({status: 0})));
});

test('worker commissioning refuses public hosts, shared guest domains and unrecognized authority', () => {
  const guest = {name: 'lab', address: '192.168.1.1', guestAddress: '192.168.1.2', roles: ['physical']};
  const fleet = (...workers) => parseNightlyWorkers(JSON.stringify({workers}));
  assert.deepEqual(fleet(guest), [guest]);
  for (const edited of [{address: '8.8.8.8'}, {guestAddress: guest.address},
    {roles: ['corpus']}, {command: '/bin/sh'}, {roles: ['root']}, {name: 'Bad Name'},
    {roles: ['physical', 'physical']}, {roles: ['physical', 'root']}]) {
    assert.throws(() => fleet({...guest, ...edited}));
  }
  assert.throws(() => fleet(guest, {name: 'second', roles: ['corpus'], address: guest.guestAddress}));
  const request = {date: DATE, worker: 'lab', operation: 'execute', phase: 'corpus', sha: SHA, files: ['test/a.test.js']};
  assert.deepEqual(parseWorkerRequest(JSON.stringify(request)), request);
  assert.throws(() => parseWorkerRequest(JSON.stringify({...request, command: '/bin/sh'})));
  assert.throws(() => parseWorkerRequest(JSON.stringify({...request, phase: 'static'})));
});

test('an allowlisted result must agree with the admission and cleanup observation', () => {
  const observed = {schema: 'nightly-lab-observation/1', sha: SHA, date: DATE, observedAt: FROZEN,
    phases: phases()};
  assert.deepEqual(validateNightlyObservation(observed, DATE, SHA), observed);
  for (const changed of [{sha: 'e'.repeat(40)}, {privateText: 'outside allowlist'}, {phases: {...phases(),
    corpus: {outcome: 'complete', reason: 'validated-corpus-execution'}}},
  {schema: 'nightly-lab-observation/2'}, {date: '2024-01-04'}, {observedAt: '2024-01-03T00:15:00Z'},
  {phases: {...phases(), extra: ABSENT}}]) {
    assert.throws(() => validateNightlyObservation({...observed, ...changed}, DATE, SHA));
  }
  assert.throws(() => validateNightlyObservation({...observed, phases: {...phases(),
    physical: {outcome: 'failure', reason: 'observed-physical-failure'}}}, DATE, SHA));
});

test('corpus proof-store refusal stays distinct from a missing receipt through production and retained reads', (t) => {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nightly-corpus-proof-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const bareRemote = path.join(scratch, 'proof.git');
  execGit(['init', '--bare', bareRemote], {stdio: 'ignore'});
  const proof = {proofId: CORPUS_FULL_PROOF, sha: SHA};
  const absent = resolveNightlyCorpusProof({...proof, remote: bareRemote},
    {cwd: scratch});
  assert.equal(absent, null, 'a successful lookup with no receipt proceeds to worker admission');

  const missingSibling = path.join(scratch, 'missing.git');
  const unavailable = resolveNightlyCorpusProof({...proof, remote: missingSibling},
    {cwd: scratch});
  assert.deepEqual(unavailable, {outcome: 'error', reason: 'corpus-proof-unavailable'});

  if (process.platform !== 'linux') return;
  const observations = path.join(scratch, 'observations');
  fs.mkdirSync(observations, {mode: 0o700});
  const admission = {date: DATE, sha: SHA, admittedAt: FROZEN};
  const phases = {...Object.fromEntries(PHASES.map((phase) => [phase, ABSENT])),
    corpus: unavailable, cleanup: NO_WORK};
  const recorded = closeNightlyObservation({directory: observations, admission,
    ownerUid: process.getuid(), observedAt: FROZEN, phases});
  assert.deepEqual(readNightlyObservation({directory: observations, date: DATE, sha: SHA,
    ownerUid: process.getuid()}), recorded);
});

test('missed days, recovery and competing reservations retain the actual execution boundary', async (t) => {
  if (process.platform !== 'linux') {
    assert.throws(() => freezeNightlyAdmission(), /linux-controller-required/u);
    return;
  }
  const uid = process.getuid();
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'nightly-execution-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const admissions = path.join(scratch, 'admissions');
  const observations = path.join(scratch, 'observations');
  for (const item of [admissions, observations]) fs.mkdirSync(item, {mode: 0o700});
  const approval = path.join(admissions, 'approval');
  fs.writeFileSync(approval, SHA, {mode: 0o600});
  freezeNightlyAdmission({directory: admissions, approval, approvalUid: uid,
    mainSha: () => SHA, now: () => new Date(FROZEN)});
  const request = {date: DATE, ownerUid: uid, admissionDirectory: admissions,
    directory: observations};
  const missed = await observeNightlyLab(request);
  assert.deepEqual(missed.phases, phases());
  fs.writeFileSync(approval, 'b'.repeat(40));
  assert.deepEqual(await observeNightlyLab(request), missed);
  const resumed = path.join(scratch, 'resumed');
  fs.mkdirSync(resumed, {mode: 0o700});
  const interrupted = path.join(resumed, 'runs', DATE);
  fs.mkdirSync(interrupted, {recursive: true, mode: 0o700});
  const cleanup = {outcome: 'complete', reason: 'resources-released'};
  const fact = {sha: SHA, verdict: {outcome: 'failure', reason: 'observed-test-failure'},
    cleanup, elapsedMs: 16};
  fs.writeFileSync(path.join(interrupted, 'corpus-phase.json'), JSON.stringify(fact), {mode: 0o440});
  const {scripts} = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const roster = [...scripts['test:static'].matchAll(/npm run ([\w:-]+)/gu)].map((hit) => hit[1]);
  const verdict = {outcome: 'complete', reason: 'validated-static-evidence'};
  const progress = {phase: 'static', sha: SHA, planned: roster.length, outstanding: 0,
    checks: roster.map((id) => ({id, ...verdict}))};
  const record = JSON.stringify({sha: SHA, verdict, cleanup, progress, elapsedMs: 1024});
  assert.ok(Buffer.byteLength(record) > 512);
  fs.writeFileSync(path.join(interrupted, 'static-phase.json'), record, {mode: 0o440});
  assert.throws(() => readProtectedPhase(interrupted, 'static', uid, 'b'.repeat(40)),
    {code: 'invalid-nightly-phase-record'});
  fs.writeFileSync(path.join(interrupted, 'models-phase.json'), record, {mode: 0o440});
  fs.writeFileSync(path.join(interrupted, 'physical-phase.json'), 'unreadable', {mode: 0o666});
  fs.chmodSync(path.join(interrupted, 'physical-phase.json'), 0o666);
  await observeNightlyLab({...request, directory: resumed});
  const closed = readNightlyObservation({directory: resumed, date: DATE, sha: SHA, ownerUid: uid});
  assert.deepEqual(closed.phases.corpus, fact.verdict);
  assert.deepEqual(closed.phases.static, verdict);
  assert.equal(closed.phases.models.reason, 'invalid-evidence');
  assert.equal(closed.phases.physical.reason, 'evidence-unreadable');
  assert.equal(closed.phases.cleanup.reason, 'cleanup-unconfirmed');
  const lockOptions = {env: {PATH: '/usr/bin:/bin', LAB_LOCK_DIR: scratch}, waitMs: 1,
    purpose: 'nightly-negative-control', sha: SHA, expectedMs: 2000, command: '/bin/sh'};
  const first = startHeldLabCommand({...lockOptions, args: ['-c', 'echo held; read release']});
  const exitOf = (child) => new Promise((resolve) => child.once('close', resolve));
  const held = exitOf(first);
  t.after(() => first.stdin.end());
  await new Promise((resolve) => first.stdout.once('data', resolve));
  const second = startHeldLabCommand({...lockOptions, args: ['-c', 'exit 44']});
  assert.equal(await exitOf(second), 98);
  first.stdin.end('release\n');
  assert.equal(await held, 0);
  assert.equal(fs.existsSync(path.join(scratch, 'machine.holder.json')), false);
});

test('a refused canonical launch closes both capture descriptors and retains partial bytes', (t) => {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'refused-capture-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const file = 'fixture.test.js';
  fs.writeFileSync(path.join(scratch, file), 'throw new Error("never reached")\n');
  const refused = new Error('worker-thermal');
  let captures;
  assert.throws(() => runTestFileSync(file, {cwd: scratch, resultsDirectory: scratch,
    runProcess(command, args, options) {
      captures = options.stdio.slice(1);
      fs.writeSync(captures[0], 'TAP version 14\n');
      fs.writeSync(captures[1], 'stopped during execution\n');
      throw refused;
    }}), (error) => error === refused);
  for (const fd of captures) assert.throws(() => fs.fstatSync(fd), {code: 'EBADF'});
  assert.equal(fs.readFileSync(path.join(scratch, file + '.tap'), 'utf8'), 'TAP version 14\n');
  assert.match(fs.readFileSync(path.join(scratch, file + '.tap.stderr'), 'utf8'), /stopped during/);
});

test('a remote phase must bind the entire frozen request and an in-window observation', () => {
  const request = {date: DATE, sha: SHA, phase: 'static', operation: 'execute', worker: 'lab', files: []};
  const unavailable = {outcome: 'error', reason: 'worker-unavailable'};
  const result = {schema: 'nightly-lab-worker/1', request, observedAt: FROZEN,
    verdict: unavailable, cleanup: {outcome: 'complete', reason: 'resources-released'}};
  const check = (v, code = 0) =>
    workerResult(JSON.stringify(v), code, request, FROZEN, nightlyDeadline(DATE));
  assert.deepEqual(check(result).verdict, unavailable);
  const green = {outcome: 'complete', reason: 'validated-static-evidence'};
  assert.equal(check({...result, verdict: green}).verdict.reason, 'invalid-evidence');
  assert.equal(check({...result, verdict: green, progress: {checks: []}}).verdict.reason,
    'invalid-evidence');
  assert.equal(check({...result, runs: []}).verdict.reason, 'invalid-evidence');
  assert.equal(check({...result, internalText: 'private'}).verdict.reason, 'invalid-evidence');
  for (const edit of [{sha: '0'.repeat(40)}, {date: '2024-01-02'}, {phase: 'models'},
    {files: ['wrong']}, {worker: 'other'}, {command: 'unexpected'}]) {
    assert.equal(check({...result, request: {...request, ...edit}}).verdict.reason, 'invalid-evidence');
  }
  assert.equal(check({...result, observedAt: '2024-01-03T05:00:00.001Z'}).verdict.reason,
    'invalid-evidence');
  assert.equal(check(result, 255).cleanup.reason, 'cleanup-unconfirmed');
  const shard = {...request, phase: 'corpus', files: ['test/a.test.js']};
  const proofStoreUnavailable = {outcome: 'error', reason: 'corpus-proof-unavailable'};
  const counterfeit = {...result, request: shard, verdict: proofStoreUnavailable,
    cleanup: {outcome: 'complete', reason: 'resources-released'}};
  assert.equal(workerResult(JSON.stringify(counterfeit), 0, shard, FROZEN,
    nightlyDeadline(DATE)).verdict.reason, 'invalid-evidence',
  'only the controller may attribute proof-store unavailability');
  const inconsistent = {...result, request: shard, runs: [{}], cleanup: NO_WORK};
  assert.equal(workerResult(JSON.stringify(inconsistent), 0, shard, FROZEN,
    nightlyDeadline(DATE)).verdict.reason, 'invalid-evidence');
  const inspect = {...request, phase: 'corpus', operation: 'inspect'};
  const proofUnavailableInspect = {...result, request: inspect,
    verdict: proofStoreUnavailable};
  assert.equal(workerResult(JSON.stringify(proofUnavailableInspect), 0, inspect, FROZEN,
    nightlyDeadline(DATE)).verdict.reason, 'invalid-evidence');
  for (const invalid of [{outcome: 'complete', reason: 'validated-corpus-proof'},
    {outcome: 'failure', reason: 'observed-test-failure'}]) {
    const response = {...result, request: inspect, verdict: invalid};
    assert.equal(workerResult(JSON.stringify(response), 0, inspect, FROZEN,
      nightlyDeadline(DATE)).verdict.reason, 'invalid-evidence');
  }
});

test('the recovery projection reads the actual writer success and diagnostic loss envelopes', () => {
  const details = {restartedNodes: ['node-1', 'node-2'], acknowledgedWriteVisibility: {
    acknowledgedWriteCount: 2, verified: true, lossDetected: false, oracleBlind: false,
    durableWitnessVerified: true, reachableNodeCount: 3}};
  const entry = (passed, data) => ({scenarios: [buildScenarioEntry('rolling-restart', {
    passed, clusterSize: 3, details: data})]});
  assert.equal(recoveryVerdict(entry(true, details), 3).outcome, 'complete');
  const loss = {...details, acknowledgedWriteVisibility: {...details.acknowledgedWriteVisibility,
    verified: false, lossDetected: true}};
  assert.equal(recoveryVerdict(entry(false, {diagnostics: {partialResult: loss}}), 3).outcome, 'failure');
  assert.equal(recoveryVerdict(entry(false, loss), 3).outcome, 'error');
  loss.acknowledgedWriteVisibility.oracleBlind = true;
  assert.equal(recoveryVerdict(entry(false, {diagnostics: {partialResult: loss}}), 3).outcome, 'error');
});

test('corpus admission requires the pinned offline ratings and stages only those bytes', (t) => {
  if (process.platform !== 'linux') {
    assert.throws(() => freezeNightlyAdmission(), /linux-controller-required/u);
    return;
  }
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'nightly-ratings-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const uid = process.getuid();
  const installed = path.join(scratch, 'installed');
  const source = path.join(scratch, 'source');
  fs.mkdirSync(source, {mode: 0o700});
  const fixture = path.join(installed, MOVIELENS_FILE);
  fs.mkdirSync(path.dirname(fixture), {recursive: true, mode: 0o700});
  const refused = {message: READINESS.NO_DATASET};
  const missing = {outcome: 'error', reason: READINESS.NO_DATASET};
  const observed = {schema: 'nightly-lab-observation/1', sha: SHA, date: DATE, observedAt: FROZEN,
    phases: {...phases(), corpus: missing}};
  assert.deepEqual(validateNightlyObservation(observed, DATE, SHA), observed);
  assert.throws(() => validateNightlyObservation({...observed,
    phases: {...phases(), static: missing}}, DATE, SHA));
  assert.throws(() => prepareNightlyCorpusFixture(installed, uid), refused);
  fs.writeFileSync(fixture, 'invalid ratings\n', {mode: 0o600});
  assert.throws(() => prepareNightlyCorpusFixture(installed, uid, source), refused);
  assert.deepEqual(fs.readdirSync(source), []);

  const original = fs.readFileSync(path.resolve(MOVIELENS_FILE));
  fs.writeFileSync(fixture, original);
  fs.writeFileSync(path.join(path.dirname(fixture), 'unrelated'), 'private');
  prepareNightlyCorpusFixture(installed, uid);
  const alias = path.join(scratch, 'alias');
  fs.symlinkSync(installed, alias);
  assert.throws(() => prepareNightlyCorpusFixture(alias, uid));
  const previous = process.umask(0o077);
  try {
    prepareNightlyCorpusFixture(installed, uid, source);
  } finally {
    process.umask(previous);
  }
  const staged = path.join(source, MOVIELENS_FILE);
  assert.deepEqual(fs.readFileSync(staged), original);
  assert.equal(fs.statSync(staged).mode & 0o777, 0o444);
  assert.deepEqual(fs.readdirSync(path.dirname(staged)), [path.basename(staged)]);
  assert.throws(() => prepareNightlyCorpusFixture(installed, uid, source), {code: 'EEXIST'});

  const linked = path.join(scratch, 'linked');
  fs.mkdirSync(linked, {mode: 0o700});
  fs.symlinkSync(source, path.join(linked, 'data'));
  assert.throws(() => prepareNightlyCorpusFixture(installed, uid, linked));
  assert.equal(fs.existsSync(path.join(source, 'examples')), false);
});

test('protected snapshots discard provisioner metadata, local extras, and escaping inputs', (t) => {
  if (process.platform !== 'linux') {
    assert.throws(() => freezeNightlyAdmission(), /linux-controller-required/u);
    return;
  }
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'nightly-staged-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const source = path.join(scratch, 'provisioned');
  fs.mkdirSync(source);
  function git(args) {
    const run = spawnGit(args, {cwd: source, encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  }
  git(['init', '--template=']);
  git(['config', 'user.name', 'nightly']);
  git(['config', 'user.email', 'nightly@example.invalid']);
  git(['config', 'http.extraHeader', 'private-test-fixture']);
  fs.writeFileSync(path.join(source, '.gitignore'), 'personal\n');
  fs.writeFileSync(path.join(source, 'public.js'), 'public');
  fs.writeFileSync(path.join(source, 'personal'), 'local fixture');
  fs.writeFileSync(path.join(source, 'Dockerfile'), 'FROM scratch\nCOPY public.js /app/\n');
  git(['add', '.']);
  git(['commit', '-m', 'fixture']);
  const sha = git(['rev-parse', 'HEAD']);
  const out = path.join(scratch, 'snapshot');
  const previous = process.umask(0o077);
  try {
    assert.equal(stageNightlySource(path.join(source, '.git'), out, sha).head, sha);
    assert.equal(process.umask(), 0o077);
  } finally {
    process.umask(previous);
  }
  assert.equal(fs.statSync(out).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(out, 'public.js')).mode & 0o777, 0o644);
  assert.equal(fs.existsSync(path.join(out, 'personal')), false);
  assert.doesNotMatch(fs.readFileSync(path.join(out, '.git', 'config'), 'utf8'), /private-test/u);
  checkPhysicalBuildContext(out, 'Dockerfile');
  fs.symlinkSync(path.join(source, 'personal'), path.join(out, 'escaped'));
  fs.writeFileSync(path.join(out, 'Dockerfile'), 'FROM scratch\nCOPY escaped /app/\n');
  assert.throws(() => checkPhysicalBuildContext(out, 'Dockerfile'), /unsafe build input/u);
  fs.symlinkSync(path.join(source, 'personal'), path.join(source, 'escaped'));
  git(['add', 'escaped']);
  git(['commit', '-m', 'unsafe link']);
  assert.throws(() => stageNightlySource(path.join(source, '.git'), path.join(scratch, 'refused'),
    git(['rev-parse', 'HEAD'])), /unsafe-link/u);
});

test('native thermal loss during an executing command stops its live process group', async () => {
  const readings = {state: 'ok', cpuCelsius: 30, nvmeCelsius: 20};
  if (process.platform !== 'linux') {
    const denied = await watchNightlyCommand({deadline: Date.now() - 1, launch: assert.fail});
    assert.equal(denied.reason, 'execution-interrupted');
    return;
  }
  let live;
  const observed = await watchNightlyCommand({deadline: Date.now() + 3000, period: 10,
    read: () => live ? {...readings, nvmeCelsius: null} : readings,
    launch: () => {
      live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 250)'],
        {detached: true, stdio: 'ignore'});
      return live;
    }});
  assert.equal(observed.reason, 'worker-thermal');
  assert.equal(observed.signal, 'SIGKILL');
  assert.throws(() => process.kill(-live.pid, 0), {code: 'ESRCH'});
});

test('disjoint phase work starts while a shared-host phase waits for release', async () => {
  const entered = [];
  let release;
  let observed;
  const started = new Promise((resolve) => {
    observed = resolve;
  });
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const done = planNightlyPhases([{name: 'one', roles: ['corpus', 'models']},
    {name: 'two', roles: ['static', 'physical']}], async (phase) => {
    entered.push(phase);
    if (phase === 'corpus') await held;
    if (phase === 'physical') observed();
  });
  await started;
  assert.deepEqual(entered, ['corpus', 'static', 'physical']);
  release();
  await done;
  assert.deepEqual(entered, ['corpus', 'static', 'physical', 'models']);
});

test('a residual guest workload or failed external observation cannot confirm cleanup', (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'guest-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const hosts = [{name: 'guest'}];
  assert.equal(observeGuestCleanup(dir, hosts, () => 'leftover-volume').reason, 'cleanup-unconfirmed');
  fs.unlinkSync(path.join(dir, 'after.json'));
  assert.equal(observeGuestCleanup(dir, hosts, () => execFileSync(process.execPath,
    ['-e', 'process.exit(255)'])).reason, 'cleanup-unconfirmed');
  assert.equal(observeGuestCleanup(dir, hosts, () => '').reason, 'resources-released');
});

test('a busy reply from a stuck physical peer must reach a bounded observed exit', async (t) => {
  const peer = spawn(process.execPath, ['-e',
    'console.log(JSON.stringify({state:"busy"}));setTimeout(()=>process.exit(0),3000)'],
  {stdio: ['pipe', 'pipe', 'ignore']});
  t.after(() => peer.kill('SIGKILL'));
  t.mock.timers.enable({apis: ['setTimeout']});
  const reply = new Promise((resolve) => peer.stdout.once('data', resolve));
  const ended = assert.rejects(observePhysicalLease(peer), /physical lease channel failed/u);
  await reply;
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(15001);
  await ended;
  assert.equal(peer.signalCode, 'SIGKILL');
});

test('a guest lease fences its child and isolates the next disk after interruption', async (t) => {
  if (process.platform !== 'linux') {
    assert.throws(() => freezeNightlyAdmission(), /linux-controller-required/u);
    return;
  }
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nightly-fence-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const launcher = path.join(scratch, 'guest');
  fs.writeFileSync(path.join(scratch, 'base'), 'commissioned', {mode: 0o400});
  fs.writeFileSync(launcher, ['#!/bin/sh', 'set -eu', 'test "$#" -eq 0',
    'test ! -e guest.qcow2', 'cat ../base > guest.qcow2', 'cat guest.qcow2 >> ../boots',
    'printf changed > guest.qcow2', 'printf "%s\\n" "$PWD" >> ../paths',
    'test ! -e ../finish || exit 0', 'exec 8<>guest.qcow2', 'exec /bin/sleep 30'].join('\n'),
  {mode: 0o700});
  const owner = pathToFileURL(path.resolve('scripts/lab/nightly-guest.js')).href;
  const launch = `spawnParentBoundGuest(${JSON.stringify(launcher)},9,${JSON.stringify(scratch)})`;
  const program = `import fs from 'node:fs';
    import assert from 'node:assert/strict';
    import {ownsNightlyGuestLock, spawnParentBoundGuest} from ${JSON.stringify(owner)};
    const {child,holdsDisk,releaseDisk} = ${launch};
    const mutex = fs.fstatSync(9, {bigint: true});
    const clock = setInterval(() => {
      if (fs.readlinkSync('/proc/'+child.pid+'/exe') !== fs.realpathSync('/bin/sleep')) return;
      if (!ownsNightlyGuestLock(child.pid, mutex)) return;
      assert.equal(holdsDisk(),true);
      const disk=fs.readlinkSync('/proc/'+child.pid+'/cwd')+'/guest.qcow2';
      fs.renameSync(disk,disk+'.opened'); fs.writeFileSync(disk,'wrong inode');
      assert.equal(holdsDisk(),false); fs.unlinkSync(disk); fs.renameSync(disk+'.opened',disk);
      assert.throws(releaseDisk,/physical VM fence unavailable/);
      clearInterval(clock);
      console.log(JSON.stringify({parent:process.pid,guest:child.pid}));
    }, 10);`;
  const options = {env: {PATH: '/usr/bin:/bin', LAB_LOCK_DIR: scratch}, waitMs: 1,
    purpose: 'nightly-guest-fence-control', sha: SHA, expectedMs: 1000, command: process.execPath};
  const held = startHeldLabCommand({...options, args: ['--input-type=module', '-e', program]});
  const ended = new Promise((resolve) => held.once('close', resolve));
  const reader = createInterface({input: held.stdout})[Symbol.asyncIterator]();
  const first = await reader.next();
  assert.equal(first.done, false);
  const {parent, guest} = JSON.parse(first.value);
  const lock = path.join(scratch, 'machine.lock');
  assert.throws(() => execFileSync('/usr/bin/flock', ['-n', lock, 'true']));
  const unheld = `import fs from 'node:fs'; import {ownsNightlyGuestLock} from ${JSON.stringify(owner)};
    const fd = fs.openSync(${JSON.stringify(lock)}, 'r');process.exit(
      ownsNightlyGuestLock(process.pid, fs.fstatSync(fd,{bigint:true})) ? 1 : 0);`;
  execFileSync(process.execPath, ['--input-type=module', '-e', unheld]);
  process.kill(parent, 'SIGKILL');
  assert.notEqual(await ended, 0);
  execFileSync('/usr/bin/flock', ['-w', '2', lock, 'true']);
  // Namespace init may still be reaping a dead child. A zombie owns no files or CPU.
  let stat;
  try {
    stat = fs.readFileSync('/proc/' + guest + '/stat', 'utf8');
  } catch (error) {
    assert.equal(error.code, 'ENOENT');
  }
  if (stat) assert.match(stat, /\) Z /u);
  fs.writeFileSync(path.join(scratch, 'finish'), '');
  const clean = `import {once} from 'node:events';
    import {spawnParentBoundGuest} from ${JSON.stringify(owner)};
    const {child,releaseDisk}=${launch}; const [status]=await once(child,'close');
    releaseDisk(); process.exitCode=status;`;
  const second = startHeldLabCommand({...options, args: ['--input-type=module', '-e', clean]});
  assert.equal(await new Promise((resolve) => second.once('close', resolve)), 0);
  const paths = fs.readFileSync(path.join(scratch, 'paths'), 'utf8');
  const [interrupted, finished] = paths.trim().split('\n');
  assert.notEqual(interrupted, finished);
  assert.equal(fs.readFileSync(path.join(scratch, 'boots'), 'utf8'), 'commissionedcommissioned');
  assert.equal(fs.readFileSync(path.join(interrupted, 'guest.qcow2'), 'utf8'), 'changed');
  assert.equal(fs.existsSync(finished), false);
});

test('a phase without a worker of its role is outstanding with the existing reason, never passed', async () => {
  const context = {deadline: Date.now() + 60000};
  const fleet = [{name: 'one', address: '192.168.1.1', roles: ['corpus']}];
  const unstaffed = {outcome: 'outstanding', reason: 'no-commissioned-workers'};
  for (const phase of ['static', 'models']) {
    assert.deepEqual(await runPhase(context, phase, fleet), {verdict: unstaffed, cleanup: NO_WORK});
  }
  const record = {schema: 'nightly-lab-observation/1', date: DATE, sha: SHA,
    observedAt: FROZEN, phases: {...phases(), static: unstaffed, models: unstaffed,
      physical: {outcome: 'outstanding', reason: 'insufficient-independent-hosts'}}};
  assert.equal(validateNightlyObservation(record, DATE, SHA), record);
});

test('a corpus with no proof and no corpus worker is outstanding, never passed', async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nightly-corpus-unstaffed-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.chmodSync(root, 0o700);
  const [store, source, directory] = ['proof.git', 'source', 'run'].map((name) => path.join(root, name));
  const inSource = (...args) => execGit(['-C', source, ...args], {encoding: 'utf8'}).trim();
  execGit(['init', '--quiet', '--bare', store]);
  execGit(['init', '--quiet', source]);
  fs.writeFileSync(path.join(source, 'a.txt'), 'a\n');
  inSource('add', 'a.txt');
  inSource('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '-m', 'a');
  // The fixed proof remote is rewritten to an empty local store: no receipt, no network.
  inSource('config', `url.${store}.insteadOf`, 'https://github.com/psvensson/lagrange.git');
  fs.chmodSync(source, 0o700);
  // Offline guard: if the rewrite ever stopped applying, this test must fail here, not on the network.
  assert.equal(inSource('ls-remote', '--get-url', 'https://github.com/psvensson/lagrange.git'), store);
  fs.mkdirSync(directory, {mode: 0o700});
  const context = {deadline: Date.now() + 60000, sourceRoot: source, directory,
    admission: {date: DATE, sha: inSource('rev-parse', 'HEAD')}};
  const fleet = [{name: 'one', address: '192.168.1.1', roles: ['static']}];
  assert.deepEqual(await runPhase(context, 'corpus', fleet), {
    verdict: {outcome: 'outstanding', reason: 'no-commissioned-workers'}, cleanup: NO_WORK});
});

test('the physical scenario keeps its five-machine requirement for none, one and four workers', async (t) => {
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => String(file).endsWith('test/distributed/config/local.json') ?
    JSON.stringify({size: 5}) : read(file, ...rest));
  for (const count of [0, 1, 4]) {
    const workers = Array.from({length: count}, (_, i) => ({name: `lab-${i}`, roles: ['physical']}));
    assert.deepEqual(await runNightlyPhysical({admission: {date: DATE, sha: SHA}, workers,
      deadline: Date.now() + 60000}), {
      verdict: {outcome: 'outstanding', reason: 'insufficient-independent-hosts'}, cleanup: NO_WORK});
  }
});

test('the physical scenario still needs five machines and refuses a vacuous size', (t) => {
  const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  assert.equal(nightlyPhysicalScenarioConfig(repository).size, 5);
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nightly-scenario-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'test/distributed/config'), {recursive: true});
  fs.writeFileSync(path.join(root, 'test/distributed/config/local.json'), '{"size":0}');
  assert.throws(() => nightlyPhysicalScenarioConfig(root), /invalid-nightly-worker-configuration/u);
});

test('the commissioned inventory reader refuses absence and an empty fleet', (t) => {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'nightly-fleet-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.chmodSync(directory, 0o700);
  const uid = process.getuid();
  assert.throws(() => readNightlyCommissionedInventory(directory, uid), {code: 'ENOENT'});
  fs.writeFileSync(path.join(directory, 'workers.json'), '{"workers":[]}', {mode: 0o600});
  assert.throws(() => readNightlyCommissionedInventory(directory, uid), /at least one worker/u);
  fs.writeFileSync(path.join(directory, 'workers.json'), JSON.stringify({workers: [
    {name: 'lab', address: '192.168.1.1', roles: ['static']}]}), {mode: 0o600});
  assert.equal(readNightlyCommissionedInventory(directory, uid).workers.length, 1);
});

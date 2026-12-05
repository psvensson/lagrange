/**
 * Evidence store (solve-v2 phase 1): an upload is recorded only after the
 * asset is downloaded again and re-hashes to the local file; a mismatch or a
 * failed listing records nothing; assets are named <quest-id>--<path under
 * solve/ with __> (the basename outside solve/).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSET_SEPARATOR, EVIDENCE_RELEASE_TAG, assetName,
  deleteSharedEvidenceAsset, sha256Of, uploadAndVerify,
} from '../../scripts/solve/evidence-store.js';

import {nightlyCheckRoster} from '../../scripts/checks/nightly-static-models.js';
import {closeNightlyObservation} from '../../scripts/nightly-lab-observation.js';
import {freezeNightlyAdmission} from '../../scripts/nightly-lab-admission.js';
import {nightlyAssetUrl, nightlyPublicEvidence, publishNightlyEvidence} from '../../scripts/solve/nightly-evidence.js';
import {
  deliverPendingAdmission, nightlyActivation, reportNightlyAdmission,
} from '../../scripts/solve/nightly-admission-status.js';
import {nightlyCommissioningInventory} from '../../scripts/lab/nightly-worker-config.js';

function scratchFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-store-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

function fakeGh({corrupt = false, listed = true, baseUrl = 'https://example.test/'} = {}) {
  const calls = [];
  const uploaded = new Map();
  return {
    calls,
    asset: (name) => JSON.parse(uploaded.get(name)),
    run: (args) => {
      calls.push(args.join(' '));
      const [verb, action] = args;
      if (verb === 'release' && action === 'upload') {
        const staged = args[3];
        uploaded.set(path.basename(staged), fs.readFileSync(staged));
        return '';
      }
      if (verb === 'release' && action === 'download') {
        const name = args[args.indexOf('--pattern') + 1];
        const dir = args[args.indexOf('--dir') + 1];
        const bytes = uploaded.get(name);
        fs.writeFileSync(path.join(dir, name),
          corrupt ? Buffer.concat([bytes, Buffer.from('x')]) : bytes);
        return '';
      }
      if (verb === 'release' && action === 'view') {
        return JSON.stringify({assets: listed ?
          [...uploaded.keys()].map((name) =>
            ({name, url: baseUrl + name})) : []});
      }
      if (verb === 'release' && action === 'delete-asset') {
        uploaded.delete(args[3]);
        return '';
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
  };
}

test('a verified upload returns sha256, size, asset name and URL', () => {
  const file = scratchFile('node-logs.tar.gz', 'tar bytes');
  const gh = fakeGh();
  const record = uploadAndVerify({file, questId: 'quest-a', run: gh.run,
    root: path.dirname(file)});
  assert.equal(record.asset, `quest-a${ASSET_SEPARATOR}node-logs.tar.gz`);
  assert.equal(record.sha256,
    crypto.createHash('sha256').update('tar bytes').digest('hex'));
  assert.equal(record.bytes, 9);
  assert.equal(record.url, 'https://example.test/quest-a--node-logs.tar.gz');
  // A first upload does not clobber: overwriting what is already published is
  // a separate, operator-authorized action.
  assert.match(gh.calls[0], new RegExp(`^release upload ${EVIDENCE_RELEASE_TAG} .*quest-a--node-logs.tar.gz$`));
  assert.match(gh.calls[1], /^release download solve-evidence --pattern quest-a--node-logs.tar.gz --dir /);
  assert.equal(assetName('q', '/tmp/x/y.bin', '/tmp'), 'q--y.bin',
    'outside solve/ the basename is the original name');
  assert.equal(
    assetName('quest-a',
      'solve/changes/quest-a/live-ab/round-2/fixed-1/node-logs.tar.gz', '/r'),
    'quest-a--changes__live-ab__round-2__fixed-1__node-logs.tar.gz',
    'under solve/ the path (minus the quest directory) keeps siblings apart');
  assert.equal(
    assetName('quest-a',
      'solve/changes/quest-a/live-ab/round-2/fixed-2/node-logs.tar.gz', '/r'),
    'quest-a--changes__live-ab__round-2__fixed-2__node-logs.tar.gz');
  assert.equal(assetName('solve-v2-phase-1',
    'solve/artifacts/sha256/0f/abc.diff.gz', '/r'),
  'solve-v2-phase-1--artifacts__sha256__0f__abc.diff.gz');
  assert.equal(sha256Of(file), record.sha256);
});

test('a re-download that does not hash back refuses and records nothing', () => {
  const file = scratchFile('run-state.tar.gz', 'state');
  const gh = fakeGh({corrupt: true});
  assert.throws(() => uploadAndVerify({file, questId: 'quest-b', run: gh.run,
    root: path.dirname(file)}),
  /re-downloaded quest-b--run-state\.tar\.gz hashes to .*expected .*nothing recorded/u);
});

test('an upload the release does not list afterwards is refused', () => {
  const file = scratchFile('raw.tar.gz', 'raw');
  const gh = fakeGh({listed: false});
  assert.throws(() => uploadAndVerify({file, questId: 'quest-c', run: gh.run,
    root: path.dirname(file)}),
  /quest-c--raw\.tar\.gz not listed after upload/u);
});

test('a replacement clobbers only where the operator asked for one', () => {
  const file = scratchFile('replaced.tar.gz', 'tar bytes');
  const asked = fakeGh();
  uploadAndVerify({file, questId: 'quest-a', replace: true, run: asked.run,
    root: path.dirname(file)});
  assert.match(asked.calls[0], /--clobber$/u,
    'an authorized replacement did not clobber');

  // Something that merely looks like a request is not one, and the refusal
  // happens before the uploader is reached.
  const refused = fakeGh();
  assert.throws(() => uploadAndVerify({file, questId: 'quest-a',
    replace: 'yes', run: refused.run, root: path.dirname(file)}),
  /refused/u, 'a replacement proceeded on a signal that was not a request');
  assert.deepEqual(refused.calls, [], 'the uploader ran despite the refusal');
});

test('a deletion removes only the asset the operator named', () => {
  // Deleting something already published cannot be taken back, so an
  // authorization for one asset removes no other, and a refusal happens before
  // the remote is reached.
  const refused = fakeGh();
  assert.throws(() => deleteSharedEvidenceAsset({
    asset: 'quest-a--one.tar.gz', run: refused.run}),
  /refused/u, 'an asset was deleted with no authorization');
  assert.throws(() => deleteSharedEvidenceAsset({
    asset: 'quest-a--one.tar.gz', authorizedAsset: 'quest-a--other.tar.gz',
    run: refused.run}),
  /refused/u, 'an authorization for one asset deleted another');
  assert.deepEqual(refused.calls, [], 'the remote was reached despite refusal');

  const allowed = fakeGh();
  const removed = deleteSharedEvidenceAsset({
    asset: 'quest-a--one.tar.gz', authorizedAsset: 'quest-a--one.tar.gz',
    run: allowed.run});
  assert.equal(removed.asset, 'quest-a--one.tar.gz');
  assert.deepEqual(allowed.calls, [
    `release delete-asset ${EVIDENCE_RELEASE_TAG} quest-a--one.tar.gz --yes`,
  ]);
});

// These transport witnesses begin at the validated-admission boundary. The
// installed reader and its filesystem security checks belong to the controller.
function admittedSource() {
  const sha = 'a'.repeat(40);
  return {sha, date: '2026-12-04', credential: () => 'isolated-test-token'};
}

test('lost commit-status response reconciles the exact protected admission on retry', async (t) => {
  const admission = admittedSource();
  let published = [];
  let posts = 0;
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      res.end(JSON.stringify({sha: admission.sha, statuses: published,
        total_count: published.length}));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    posts++;
    published = [{...JSON.parse(body), target_url: null}];
    res.destroy(); // GitHub accepted the POST before the connection broke.
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections(); server.close();
  });
  const request = (url, options) => {
    const expected = options.method === 'GET' ?
      `commits/${admission.sha}/status?per_page=100&page=1` : `statuses/${admission.sha}`;
    assert.equal(url, `https://api.github.com/repos/psvensson/lagrange/${expected}`);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer isolated-test-token');
    return fetch(`http://127.0.0.1:${server.address().port}/`, options);
  };
  await assert.rejects(deliverPendingAdmission({...admission, request}), /POST transport unavailable/u);
  assert.equal(await deliverPendingAdmission({...admission, request}), 'already delivered');
  assert.equal(posts, 1);
  assert.deepEqual(published, [{context: 'nightly/lab', state: 'pending',
    description: '2026-12-04 Source admitted', target_url: null}]);
  published[0].state = 'error';
  await assert.rejects(deliverPendingAdmission({...admission, request}), /different observation/u);
  assert.equal(posts, 1, 'a retried admission must preserve an existing terminal result');
});

test('nightly status rejects malformed source and incomplete or wrong-SHA status history',
  async () => {
    const admission = admittedSource();
    let posts = 0;
    const cases = [
      {sha: admission.sha, statuses: [], total_count: 7},
      {sha: admission.sha, statuses: [{context: 'nightly/lab'}], total_count: 0},
      {sha: 'b'.repeat(40), statuses: [], total_count: 0},
    ];
    for (const result of cases) {
      const request = async (_url, options) => {
        if (options.method === 'POST') posts++;
        return {status: 200, json: async () => result};
      };
      await assert.rejects(deliverPendingAdmission({...admission, request}),
        /GitHub combined status response/u);
    }
    assert.equal(posts, 0);
    // The installed loader must reject an untrusted source identifier before
    // any credential read, including on a host without POSIX account APIs.
    await assert.rejects(reportNightlyAdmission({date: '../forged-verdict', credential: () => {
      assert.fail('read credential for invalid admission');
    }}), /nightly-admission-invalid-date/u);
  });

test('new admission delivery requires GitHub to confirm the same exact status', async () => {
  const admission = admittedSource();
  let confirmed = true;
  const request = async (url, options) => {
    if (options.method === 'GET') {
      return {status: 200, json: async () => ({
        sha: admission.sha, statuses: [], total_count: 0,
      })};
    }
    return {status: 201, json: async () => ({...JSON.parse(options.body), target_url: null,
      url: confirmed ? url : 'https://example.invalid/another-commit'})};
  };
  assert.equal(await deliverPendingAdmission({...admission, request}), 'delivered');
  confirmed = false;
  await assert.rejects(deliverPendingAdmission({...admission, request}), /did not confirm/u);
});


test('credentials and transport error text stay outside service diagnostics', async () => {
  const admission = admittedSource();
  const marker = 'fixture-private-value';
  for (const suffix of ['\u0000', '\u007f', '\u00ff', '\nX-Test: value']) {
    await assert.rejects(deliverPendingAdmission({...admission,
      credential: () => marker + suffix, request: () => assert.fail('sent malformed token')}),
    {message: 'invalid status credential'});
  }
  await assert.rejects(deliverPendingAdmission({...admission, request: async () => {
    throw new TypeError(marker);
  }}), {message: 'nightly status GET transport unavailable'});
  await assert.rejects(deliverPendingAdmission({...admission, request: async () => ({status: 200,
    json: async () => {
      throw new SyntaxError(marker);
    },
  })}), {message: 'nightly status GET response unreadable'});
});

const ACTIVATION_PHYSICAL_HOSTS = 5;
const ACTIVATION_ROLES = ['corpus', 'static', 'models'];
const activationPhysical = (count, roles = []) => Array.from({length: count}, (_, i) => ({
  name: `lab-${i + 1}`, address: `192.168.1.${i + 1}`, guestAddress: `192.168.1.${i + 101}`,
  roles: i === 0 ? [...roles, 'physical'] : ['physical']}));
const ACTIVATION_FIVE_PHYSICAL = activationPhysical(5, ACTIVATION_ROLES);
const activationFleet = (workers) => nightlyCommissioningInventory(JSON.stringify({workers}));

// A night that delivered `success` activates with exactly that status; any other night is refused.
function assertActivationMatchesDelivery(decision, expected, delivered) {
  if (expected !== 'success') {
    assert.equal(decision.activation, 'incomplete');
    return;
  }
  assert.equal(decision.state, delivered.state);
  assert.equal(decision.description, delivered.description);
}

test('activation accepts a complete night or exactly the unstaffed phases, never a failure or a wrong reason', () => {
  const date = '2026-12-04';
  const done = {corpus: {outcome: 'complete', reason: 'validated-corpus-execution'},
    static: {outcome: 'complete', reason: 'validated-static-evidence'},
    models: {outcome: 'complete', reason: 'validated-model-evidence'},
    physical: {outcome: 'complete', reason: 'validated-physical-evidence'},
    cleanup: {outcome: 'complete', reason: 'nothing-admitted'}};
  const unstaffed = {outcome: 'outstanding', reason: 'no-commissioned-workers'};
  const insufficient = {outcome: 'outstanding', reason: 'insufficient-independent-hosts'};
  const night = (phases, extra = {}) => ({date, phases: {...done, ...phases}, corpus: null,
    phaseDetails: {corpus: {elapsedMs: 1}, static: {elapsedMs: 1}, models: {elapsedMs: 1},
      physical: {elapsedMs: 1}}, ...extra});
  const decide = (observation, workers) =>
    nightlyActivation(observation, activationFleet(workers), ACTIVATION_PHYSICAL_HOSTS);
  const oneStatic = [{name: 'lab-1', address: '192.168.1.1', roles: ['static']}];
  const oneCorpus = [{name: 'lab-1', address: '192.168.1.1', roles: ['corpus']}];
  const partial = {corpus: unstaffed, models: unstaffed, physical: insufficient};
  const corpusOnly = {corpus: done.corpus, static: unstaffed, models: unstaffed,
    physical: insufficient};
  const nothingRan = {...partial, static: unstaffed, physical: insufficient};
  const reusedProof = {outcome: 'complete', reason: 'validated-corpus-proof'};
  const refused = {activation: 'incomplete', state: null, description: null, corpusProof: null};
  const incomplete = {state: 'error', description: `${date} Qualification incomplete`};
  assert.deepEqual(decide(night({}), ACTIVATION_FIVE_PHYSICAL), {activation: 'complete',
    state: 'success', description: `${date} Verified all lab obligations`, corpusProof: 'required'});
  assert.deepEqual(decide(night(partial), oneStatic),
    {activation: 'staffed-complete', ...incomplete, corpusProof: 'not-required'});
  assert.deepEqual(decide(night(corpusOnly), oneCorpus),
    {activation: 'staffed-complete', ...incomplete, corpusProof: 'required'});
  assert.equal(decide(night({physical: insufficient}),
    activationPhysical(4, ACTIVATION_ROLES)).activation, 'staffed-complete');
  // Five physical workers that ran, with every other phase unstaffed, is an executed scope.
  const noOther = {corpus: unstaffed, static: unstaffed, models: unstaffed};
  assert.deepEqual(decide(night(noOther), activationPhysical(5)),
    {activation: 'staffed-complete', ...incomplete, corpusProof: 'not-required'});
  // An existing exact-SHA proof completes a corpus phase that nobody can run.
  assert.deepEqual(decide(night({...partial, corpus: {outcome: 'complete',
    reason: 'validated-corpus-proof'}}), oneStatic),
  {activation: 'staffed-complete', ...incomplete, corpusProof: 'required'});
  // A complete night whose corpus is an earlier proof, with a corpus-less inventory, stays complete.
  assert.deepEqual(decide(night({corpus: reusedProof}), activationPhysical(5, ['static', 'models'])),
    {activation: 'complete', state: 'success', description: `${date} Verified all lab obligations`,
      corpusProof: 'required'});
  const cases = {
    // A complete night is held to the sealed inventory too: a phase nobody could staff did not run.
    'a complete night on an inventory with one static worker': [night({}), oneStatic],
    'a complete night on five physical workers with no other role': [night({}),
      activationPhysical(5)],
    'a complete night on four physical workers with all roles': [night({}),
      activationPhysical(4, ACTIVATION_ROLES)],
    'a staffed phase claiming to be unstaffed': [night({...partial, static: unstaffed}), oneStatic],
    'a refusal instead of a missing worker': [night({...partial,
      models: {outcome: 'outstanding', reason: 'not-admitted'}}), oneStatic],
    'a closed window': [night({...partial, models: {outcome: 'outstanding', reason: 'window-closed'}}),
      oneStatic],
    'five physical workers that ended insufficient': [night({physical: insufficient}),
      ACTIVATION_FIVE_PHYSICAL],
    'physical reported as having no workers': [night({...partial, physical: unstaffed}), oneStatic],
    'a busy worker': [night({...partial, static: {outcome: 'error', reason: 'worker-busy'}}), oneStatic],
    'an observed failure': [night({...partial, static: {outcome: 'failure',
      reason: 'observed-static-failure'}}), oneStatic],
    'a phase evidence problem': [night(partial, {phaseDetails: {corpus: {elapsedMs: 1},
      static: {problem: 'missing-phase-report'}, models: {elapsedMs: 1}, physical: {elapsedMs: 1}}}),
    oneStatic],
    'a corpus evidence problem': [night(corpusOnly,
      {corpus: {problem: 'missing-corpus-report'}}), oneCorpus],
    'unconfirmed cleanup': [night({...partial, cleanup: {outcome: 'error',
      reason: 'cleanup-unconfirmed'}}), oneStatic],
    // No phase ran on a commissioned worker: nothing was executed, whatever the worker count.
    'one physical worker and nothing executed': [night(nothingRan), activationPhysical(1)],
    'four physical workers and nothing executed': [night(nothingRan), activationPhysical(4)],
    'one physical worker and an earlier corpus proof': [night({...nothingRan,
      corpus: reusedProof}), activationPhysical(1)],
    'one corpus worker whose corpus completed by an earlier proof': [night({...nothingRan,
      corpus: reusedProof}), oneCorpus],
    'an unstaffed corpus completed by execution': [night({...partial, corpus: done.corpus}),
      oneStatic],
  };
  for (const [name, [observation, workers]] of Object.entries(cases)) {
    assert.deepEqual(decide(observation, workers), refused, name);
  }
});

test('trusted dated observations acquire verified evidence before exact-SHA terminal delivery', async (t) => {
  if (process.platform !== 'linux') return;
  const root = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'nightly-terminal-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const directory = path.join(root, 'admissions');
  const observations = path.join(root, 'observations');
  const custody = path.join(root, 'evidence');
  for (const dir of [directory, observations, custody]) fs.mkdirSync(dir, {mode: 0o700});
  const uid = process.getuid();
  const sha = 'a'.repeat(40);
  const approval = path.join(root, 'approved');
  fs.writeFileSync(approval, sha, {mode: 0o600});
  const common = {directory, observations, custody, ownerUid: uid, admissionUid: uid,
    observerUid: uid, evidenceUid: uid};
  const baseUrl = 'https://github.com/psvensson/lagrange/releases/download/solve-evidence/';
  const gh = fakeGh({baseUrl});
  const history = [];
  let dropPost = true;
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
    const status = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    history.push(status);
    if (dropPost && status.state !== 'pending') {
      dropPost = false;
      res.destroy();
      return;
    }
    res.writeHead(201);
    res.end(JSON.stringify({...status, url: resource}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const request = (url, options) => {
    const expected = options.method === 'GET' ?
      `https://api.github.com/repos/psvensson/lagrange/commits/${sha}/status?per_page=100&page=1` : resource;
    assert.equal(url, expected);
    return fetch(`http://127.0.0.1:${server.address().port}/`, options);
  };
  const publish = (date, mode = 'terminal') => reportNightlyAdmission({
    ...common, date, mode, request, credential: () => 'fixture',
  });
  for (const [day, expected] of [['03', 'failure'], ['04', 'error'], ['05', 'success']]) {
    const date = '2026-12-' + day;
    const instant = date + 'T00:00:00.000Z';
    const admission = freezeNightlyAdmission({directory, ownerUid: uid, approval, approvalUid: uid,
      mainSha: () => sha, now: () => new Date(instant)});
    await publish(date, 'pending');
    assert.equal(history.at(-1).state, 'pending');
    const phases = {};
    for (const [phase, reason] of Object.entries({corpus: 'validated-corpus-proof',
      static: 'validated-static-evidence', models: 'validated-model-evidence',
      physical: 'validated-physical-evidence', cleanup: 'resources-released'})) {
      phases[phase] = {outcome: 'complete', reason};
    }
    if (expected === 'failure') phases.corpus = {outcome: 'failure', reason: 'observed-test-failure'};
    if (expected === 'error') phases.physical = {outcome: 'error', reason: 'worker-busy'};
    const observed = closeNightlyObservation({directory: observations, admission, ownerUid: uid,
      observedAt: instant, phases});
    const privateDir = path.join(observations, 'runs', date);
    fs.mkdirSync(privateDir, {recursive: true, mode: 0o700});
    for (const phase of ['corpus', 'static', 'models', 'physical']) {
      const row = {sha, verdict: phases[phase], cleanup: phases.cleanup, elapsedMs: 21};
      if (['static', 'models'].includes(phase)) {
        const scope = {phase, sha};
        const roster = nightlyCheckRoster(scope);
        row.progress = {...scope, planned: roster.length, outstanding: 0,
          checks: roster.map((id) => ({id, ...phases[phase]}))};
      }
      fs.writeFileSync(path.join(privateDir, phase + '-phase.json'), JSON.stringify(row), {mode: 0o600});
    }
    if (expected === 'failure') {
      const files = Array.from({length: 23}, (_, i) => `test/case-${i}.test.js`);
      const runs = files.map((file, i) => ({checkout: {head: sha, root: '/private/host'},
        planned: [file], results: [{file, ok: i !== 0, attempts: [{ok: i !== 0, reasons: ['private detail']}]}],
        elapsedMs: i + 1}));
      fs.writeFileSync(path.join(privateDir, 'corpus-report.json'),
        JSON.stringify({candidate: {sha}, planned: files, runs}), {mode: 0o600});
    }
    await assert.rejects(publish(date), {code: 'ENOENT'}, 'no verified evidence receipt');
    let interruptUpload = true;
    const run = (args) => {
      const result = gh.run(args);
      if (interruptUpload && args[1] === 'upload') {
        interruptUpload = false;
        throw new Error('injected evidence delivery interruption');
      }
      return result;
    };
    assert.throws(() => publishNightlyEvidence({...common, date, run}), /interruption/u);
    assert.equal(fs.existsSync(path.join(custody, date + '.json')), false);
    assert.equal(publishNightlyEvidence({...common, date, run}), nightlyAssetUrl(observed));
    if (expected === 'failure') {
      const asset = gh.asset(new URL(nightlyAssetUrl(observed)).pathname.split('/').at(-1));
      assert.equal(asset.phaseDetails.static.elapsedMs, 21);
      assert.equal(asset.phaseDetails.models.progress.checks.length, nightlyCheckRoster({phase: 'models', sha}).length);
      assert.equal(asset.corpus.observedFiles, 23);
      assert.equal(asset.corpus.slowest.length, 20);
      assert.equal(asset.corpus.slowest[0].elapsedMs, 23);
      assert.equal(asset.corpus.failures[0].fileSha256,
        crypto.createHash('sha256').update('test/case-0.test.js').digest('hex'));
      assert.doesNotMatch(JSON.stringify(asset), /private detail|private\/host|case-0\.test/u);
    }
    assert.equal(gh.calls.filter((call) => call.startsWith('release upload ') && call.includes(date)).length, 1);
    if (dropPost) await assert.rejects(publish(date), /transport unavailable/u);
    await publish(date);
    assert.deepEqual(history.at(-1), {state: expected, context: 'nightly/lab',
      description: history.at(-1).description, target_url: nightlyAssetUrl(observed)});
    // Activation expects exactly the status that delivery published.
    const decision = nightlyActivation(nightlyPublicEvidence(admission, observations, uid),
      activationFleet(ACTIVATION_FIVE_PHYSICAL), ACTIVATION_PHYSICAL_HOSTS);
    assertActivationMatchesDelivery(decision, expected, history.at(-1));
    assert.equal(await publish(date, 'pending'), 'terminal status already delivered');
    assert.equal(history.filter((entry) => entry.description.startsWith(date)).length, 2);
  }
  const date = '2026-12-06';
  const instant = date + 'T00:00:00.000Z';
  const admission = freezeNightlyAdmission({directory, ownerUid: uid, approval, approvalUid: uid,
    mainSha: () => sha, now: () => new Date(instant)});
  const prior = JSON.parse(fs.readFileSync(path.join(observations, '2026-12-05.json')));
  const phases = {...prior.phases, corpus: {outcome: 'complete', reason: 'validated-corpus-execution'}};
  closeNightlyObservation({directory: observations, admission, ownerUid: uid,
    observedAt: instant, phases});
  assert.equal(nightlyPublicEvidence(admission, observations, uid).corpus.problem, 'missing-corpus-report');
  const raw = path.join(observations, 'runs', date);
  fs.mkdirSync(raw, {mode: 0o700});
  const staticPhase = path.join(raw, 'static-phase.json');
  const stale = JSON.parse(fs.readFileSync(path.join(observations, 'runs', '2026-12-05', 'static-phase.json')));
  stale.progress.checks[0].id = '/private/host';
  fs.writeFileSync(staticPhase, JSON.stringify(stale), {mode: 0o600});
  const malformed = nightlyPublicEvidence(admission, observations, uid);
  assert.equal(malformed.phaseDetails.static.problem, 'invalid-phase-report');
  assert.equal(malformed.phaseDetails.models.problem, 'missing-phase-report');
  assert.doesNotMatch(JSON.stringify(malformed), /private\/host/u);
  const file = 'test/claimed.test.js';
  const report = {candidate: {sha}, planned: [file], runs: []};
  const pathname = path.join(raw, 'corpus-report.json');
  fs.writeFileSync(pathname, JSON.stringify(report), {mode: 0o600});
  assert.equal(nightlyPublicEvidence(admission, observations, uid).corpus.problem, 'invalid-corpus-report');
  report.runs.push({checkout: {head: sha}, planned: [file], elapsedMs: 1,
    results: [{file, ok: true, attempts: []}]});
  fs.writeFileSync(pathname, JSON.stringify(report));
  publishNightlyEvidence({...common, date, run: gh.run});
  await publish(date);
  assert.equal(history.at(-1).state, 'error');
  await assert.rejects(publish('2026-12-03'), /different observation/u);
  const receipt = path.join(custody, '2026-12-05.json');
  fs.chmodSync(receipt, 0o600);
  const forged = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  forged.url = 'https://example.invalid/leak';
  fs.writeFileSync(receipt, JSON.stringify(forged));
  await assert.rejects(publish('2026-12-05'), /does not match/u);
  assert.equal(history.length, 7);
});

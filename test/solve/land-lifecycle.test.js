// `solve land` prepares an approved candidate. It executes no test; the
// exact-candidate publication gate is the one integration proof. Closure from
// the publication receipt is not activated: land on a prepared quest refuses
// and records nothing, so `solved` is never written.

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  ENTRY_TYPE, PROBE, QUEST_SCHEMA, QUEST_STATUS, VERDICT,
} from '../../scripts/solve/schema.js';
import {readLog} from '../../scripts/solve/store.js';
import {board, land, note, probe, start} from '../../scripts/solve/commands.js';
import {LAND_LOCK_FILENAME} from '../../scripts/solve/landing-lock.js';
import {readPublishReceipt} from '../../scripts/publish-head.js';
import {
  EPIC_ID, GATED_FILE, QUEST_ID, SRC_FILE, TEXT, VERIFIER, approve, assign, git, goGreen,
  refuses, repo, write,
} from './land-fixture.js';
import {refreshMetadata} from './land-metadata-fixture.js';

const COMMANDS_MODULE = fileURLToPath(new URL('../../scripts/solve/commands.js', import.meta.url));
const SECOND_ID = 'demo-two';
const oracleFile = (id) => `solve/quests/${id}/evidence/oracle.json`;
const SHA = /^[0-9a-f]{40}$/u;
const PARK_ENV = 'LAND_TEST_PARK';
const PARKING_HOOK = [
  '#!/bin/sh',
  'if [ -n "$LAND_TEST_PARK" ]; then',
  '  touch "$LAND_TEST_PARK.held"',
  '  while [ ! -f "$LAND_TEST_PARK.release" ]; do sleep 0.05; done',
  'fi',
  'exit 0', ''].join('\n');
const REAL_NPM = fs.realpathSync(
  path.join(path.dirname(process.execPath), 'npm'));

function commit(root, message) {
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

const commonDir = (root) => path.resolve(root, git(root, ['rev-parse', '--git-common-dir']).trim());

const messageOf = (root, sha) => git(root, ['log', '-1', '--format=%B', sha]);

// A second sealed quest in the same repository, for stacked candidates.
function addQuest(root, id) {
  write(root, `solve/quests/${id}/quest.json`, JSON.stringify({
    schema: QUEST_SCHEMA, id, statement: `The ${id} metric reaches zero.`, epic: EPIC_ID,
    doneWhen: {probe: PROBE.ORACLE, args: {file: oracleFile(id)}},
  }));
  write(root, oracleFile(id), JSON.stringify({metric: 1, target: 0}));
  commit(root, `add ${id}`);
  start(root, {id});
  note(root, {id, type: ENTRY_TYPE.FINDING, text: 'Assign the bounded test package.',
    assignment: {paths: ['docs/'], authority: 'test task authorization'}});
  commit(root, `seal ${id}`);
}

// An approved candidate for one quest, ready for land.
function stageCandidate(root, id, file) {
  write(root, oracleFile(id), JSON.stringify({metric: 0, target: 0}));
  write(root, file, `${id}\n`);
  note(root, {id, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  note(root, {id, type: ENTRY_TYPE.VERIFICATION, text: TEXT, verifier: VERIFIER,
    verdict: VERDICT.APPROVE});
}

// The remote's main: a bare repository in the git common directory, asked by
// closure exactly as it asks the real remote.
function setRemoteMain(root, sha) {
  const bare = path.join(commonDir(root), 'test-origin.git');
  if (!fs.existsSync(bare)) {
    git(root, ['init', '-q', '--bare', bare]);
    git(root, ['remote', 'add', 'origin', bare]);
  }
  git(root, ['push', '-q', '--force', 'origin', `${sha}:refs/heads/main`]);
}

// What the publisher records after its gate passed and the push was verified.
function recordPublication(root, {head, remoteBefore, onMain = true}) {
  const receipt = {schemaVersion: 1, head, remote: 'origin', remoteRef: 'refs/heads/main',
    remoteBefore, remoteAfter: head, gate: 'bash .githooks/pre-push', runner: 'local',
    fixesRed: null, reason: null, ciUrl: null, publishedAt: new Date().toISOString()};
  fs.mkdirSync(path.join(commonDir(root), 'publish-receipts'), {recursive: true});
  fs.writeFileSync(path.join(commonDir(root), 'publish-receipts', `${head}.json`),
    `${JSON.stringify(receipt, null, 2)}\n`);
  if (onMain) setRemoteMain(root, head);
  assert.deepEqual(readPublishReceipt(root, head), receipt, 'the publisher accepts the fixture receipt');
  return receipt;
}

// Every npm the code under test starts is logged, then run for real.
function observeNpm(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'land-npm-'));
  const logFile = path.join(bin, 'npm.log');
  t.after(() => fs.rmSync(bin, {recursive: true, force: true}));
  fs.writeFileSync(path.join(bin, 'npm'),
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(logFile)}\n` +
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(REAL_NPM)} "$@"\n`,
    {mode: 0o755});
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  return () => (fs.existsSync(logFile) ?
    fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
}

function armTests(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  manifest.scripts.test =
    'node -e "require(\'node:fs\').writeFileSync(\'npm-test-ran\', \'1\')"';
  manifest.scripts['test:safety-pregate'] = manifest.scripts.test;
  write(root, 'package.json', JSON.stringify(manifest));
  refreshMetadata(root);
  write(root, 'scripts/run-test-files.js',
    'require("node:fs").writeFileSync("runner-ran", "1");\n');
  write(root, 'scripts/select-change-tests.js',
    'require("node:fs").writeFileSync("runner-ran", "1");\n');
  refreshMetadata(root);
  return commit(root, 'a test script that would show an executed proof');
}

function lastEntry(root, id = QUEST_ID) {
  return readLog(root, id).at(-1);
}

test('land-executes-no-tests: land spawns no npm test and no runner, and prepares', (t) => {
  const root = repo(t, {legacy: true});
  armTests(root);
  const npmCalls = observeNpm(t);
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, SRC_FILE, 'export const prepared = 1;\n');
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  const landed = land(root, {id: QUEST_ID});
  assert.equal(fs.existsSync(path.join(root, 'npm-test-ran')), false, 'npm test never ran');
  assert.equal(fs.existsSync(path.join(root, 'runner-ran')), false, 'no test runner ran');
  assert.deepEqual(npmCalls(), ['run -s generate:integration-metadata'],
    'the only npm land starts is the metadata refresh');
  assert.equal(landed.phase, QUEST_STATUS.PREPARED);
  assert.match(landed.commit, SHA);
});

test('land-executes-no-tests: a stacked pair of approved candidates is prepared without any test execution', (t) => {
  const root = repo(t, {legacy: true});
  armTests(root);
  const npmCalls = observeNpm(t);
  start(root, {id: QUEST_ID});
  addQuest(root, SECOND_ID);
  stageCandidate(root, QUEST_ID, 'docs/first.txt');
  const first = land(root, {id: QUEST_ID});
  stageCandidate(root, SECOND_ID, 'docs/second.txt');
  const second = land(root, {id: SECOND_ID});
  assert.equal(fs.existsSync(path.join(root, 'npm-test-ran')), false, 'no test ran for either');
  assert.equal(fs.existsSync(path.join(root, 'runner-ran')), false);
  assert.deepEqual(npmCalls().filter((call) => !/generate:integration-metadata/u.test(call)), []);
  assert.equal(git(root, ['rev-parse', `${second.commit}^`]).trim(), first.commit, 'stacked');
  for (const id of [QUEST_ID, SECOND_ID]) {
    assert.equal(probe(root, {id}).status, QUEST_STATUS.PREPARED);
  }
});

test('prepared-is-not-integrated: land records an open prepared entry, never solved', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, GATED_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  const parent = git(root, ['rev-parse', 'HEAD']).trim();
  const landed = land(root, {id: QUEST_ID});
  const entry = lastEntry(root);
  assert.equal(entry.type, ENTRY_TYPE.FINDING, 'an untyped finding, not a terminal entry');
  assert.equal(entry.kind, undefined, 'untyped, so it never clears a hold');
  assert.equal(entry.prepared.parent, parent);
  assert.equal(entry.prepared.pathCount, 1);
  assert.deepEqual(entry.prepared.paths, [GATED_FILE]);
  assert.equal(entry.prepared.reviewedBy, VERIFIER);
  assert.match(entry.prepared.contentIdentity, /^[0-9a-f]{64}$/u, 'the committed content is identified');
  assert.equal(readLog(root, QUEST_ID).some((line) => line.status === QUEST_STATUS.SOLVED), false);
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.PREPARED);
  const listed = board(root).quests.find((quest) => quest.id === QUEST_ID);
  assert.equal(listed.status, QUEST_STATUS.PREPARED, 'the board lists it as open work');
  assert.equal(git(root, ['status', '--porcelain']).trim(), '', 'everything is committed');
  assert.match(messageOf(root, landed.commit), new RegExp(`Quest: ${QUEST_ID}`, 'u'));
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, text: TEXT,
    status: QUEST_STATUS.SOLVED}), /land/u);
});

function preparedQuest(t, options = {}) {
  const root = repo(t, {legacy: true, ...options});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, GATED_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  const seed = git(root, ['rev-parse', 'HEAD']).trim();
  const landed = land(root, {id: QUEST_ID});
  return {root, seed, candidate: landed.commit};
}

function unchanged(root, run) {
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const log = readLog(root, QUEST_ID);
  run();
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), head, 'no commit');
  assert.deepEqual(readLog(root, QUEST_ID), log, 'no entry');
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.PREPARED, 'still only prepared');
}

test('prepared-is-not-integrated: note can write neither prepared nor solved', (t) => {
  const {root} = preparedQuest(t);
  const prepared = lastEntry(root);
  const noted = note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: TEXT,
    prepared: {parent: 'a'.repeat(40), contentIdentity: 'f'.repeat(64)}});
  assert.equal(noted.entry.prepared, undefined, 'note never copies a prepared record');
  assert.deepEqual(readLog(root, QUEST_ID).filter((entry) => entry.prepared), [prepared]);
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.SOLVED,
    text: TEXT}), /land/u);
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.PREPARED);
});

const NOT_ACTIVATED = /closure from the publication receipt is not activated; the quest stays prepared until the closure rule is independently approved/u;

test('closure-not-activated: land on a prepared quest with a valid receipt on the published history refuses and records nothing', (t) => {
  const {root, seed, candidate} = preparedQuest(t);
  recordPublication(root, {head: candidate, remoteBefore: seed});
  unchanged(root, () => refuses(() => land(root, {id: QUEST_ID}), NOT_ACTIVATED));
  assert.equal(git(root, ['status', '--porcelain']).trim(), '', 'nothing staged or written');
});

test('closure-not-activated: land on a prepared quest without any receipt refuses the same way', (t) => {
  const {root} = preparedQuest(t);
  unchanged(root, () => refuses(() => land(root, {id: QUEST_ID}), NOT_ACTIVATED));
});

test('closure-not-activated: land on a prepared quest with an approved working-tree change refuses and prepares nothing', (t) => {
  const {root} = preparedQuest(t);
  write(root, 'docs/later.txt', TEXT);
  approve(root);
  const status = git(root, ['status', '--porcelain']);
  unchanged(root, () => refuses(() => land(root, {id: QUEST_ID}), NOT_ACTIVATED));
  assert.equal(git(root, ['status', '--porcelain']), status, 'the change is left as it was');
});

test('closure-not-activated: a prepared quest can still be withdrawn and prepared again', (t) => {
  const {root, seed, candidate} = preparedQuest(t);
  recordPublication(root, {head: candidate, remoteBefore: seed});
  write(root, GATED_FILE, 'a revision of the candidate');
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'revise the candidate'});
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN, 'withdrawn');
  approve(root);
  const revised = land(root, {id: QUEST_ID});
  assert.equal(revised.phase, QUEST_STATUS.PREPARED, 'prepared again');
  assert.notEqual(revised.commit, candidate);
  unchanged(root, () => refuses(() => land(root, {id: QUEST_ID}), NOT_ACTIVATED));
});

test('prepared-is-not-integrated: a candidate holding only the quest log is never prepared', (t) => {
  const {root} = preparedQuest(t);
  // The refusal advice of a stranded candidate used to be "prepare again":
  // with the content already committed that produced a log-only commit.
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'prepare again'});
  approve(root);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  refuses(() => land(root, {id: QUEST_ID}), /changes nothing but the quest log/u);
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), head, 'nothing committed');
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN);
});

test('prepared-is-not-integrated: a record-only candidate is prepared only when the assignment is the quest record', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, `solve/quests/${QUEST_ID}/evidence/result.json`, '{"measured":true}\n');
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  refuses(() => land(root, {id: QUEST_ID}), /changes nothing outside its quest directory/u);
  assign(root, [`solve/quests/${QUEST_ID}/`]);
  approve(root);
  const landed = land(root, {id: QUEST_ID});
  assert.equal(landed.phase, QUEST_STATUS.PREPARED);
  assert.ok(git(root, ['show', '--name-only', '--format=', landed.commit]).split('\n')
    .includes(`solve/quests/${QUEST_ID}/evidence/result.json`));
});

test('lock-per-worktree: a land in another worktree is not blocked, and the lock lives in its own git directory', async (t) => {
  const main = repo(t, {legacy: true});
  write(main, '.githooks/pre-commit', PARKING_HOOK);
  commit(main, 'a hook that parks when told to');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'land-worktrees-'));
  t.after(() => {
    fs.rmSync(base, {recursive: true, force: true});
  });
  const roots = {};
  for (const name of ['a', 'b']) {
    roots[name] = path.join(base, name);
    git(main, ['worktree', 'add', '-q', '-b', `land-${name}`, roots[name]]);
    start(roots[name], {id: QUEST_ID});
    assign(roots[name], ['docs/']);
    goGreen(roots[name]);
    write(roots[name], `docs/${name}.txt`, name);
    note(roots[name], {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
    approve(roots[name]);
  }
  const park = path.join(base, 'park');
  const childLabLockDir = path.join(base, 'lab-a');
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import {land} from ${JSON.stringify(COMMANDS_MODULE)};` +
    `land(${JSON.stringify(roots.a)}, {id: ${JSON.stringify(QUEST_ID)}});`],
  {env: {...process.env, [PARK_ENV]: park, LAB_LOCK_DIR: childLabLockDir},
    stdio: ['ignore', 'inherit', 'inherit']});
  const exited = new Promise((resolve) => child.on('exit', resolve));
  t.after(() => child.kill());
  for (let waited = 0; !fs.existsSync(`${park}.held`); waited += 1) {
    assert.ok(waited < 400, 'the first land reached its hook');
    await delay(50);
  }
  const ownDir = (root) => path.resolve(root, git(root, ['rev-parse', '--git-dir']).trim());
  assert.equal(fs.existsSync(path.join(ownDir(roots.a), LAND_LOCK_FILENAME)), true,
    'the lock is held in the first worktree\'s own git directory');
  assert.equal(fs.existsSync(path.join(commonDir(main), LAND_LOCK_FILENAME)), false,
    'nothing is held in the shared git directory');
  const other = land(roots.b, {id: QUEST_ID, lockTimeoutMs: 3000, lockPollMs: 20});
  assert.match(other.commit, SHA, 'the other worktree was not blocked');
  assert.equal(typeof other.lockHeldMs, 'number', 'the hold time is recorded');
  assert.ok(other.lockHeldMs < 3000);
  fs.writeFileSync(`${park}.release`, '');
  assert.equal(await exited, 0, 'the parked land finishes');
  assert.equal(fs.existsSync(path.join(ownDir(roots.a), LAND_LOCK_FILENAME)), false, 'released');
  assert.equal(probe(roots.a, {id: QUEST_ID}).status, QUEST_STATUS.PREPARED);
});

test('hosted-independent: no hosted workflow reads quest state and this quest changes none', () => {
  const workflows = fs.readdirSync('.github/workflows').map((name) => `.github/workflows/${name}`);
  for (const file of workflows) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'),
      /scripts\/solve|solve\.js|solve\/quests|QUEST_STATUS|\bprepared\b/u,
      `${file} does not read Solver quest state`);
  }
  const touching = git('.', ['log', '--format=%H',
    '--grep=^Quest: land-prepares-publication-integrates$', '--', '.github/workflows']).trim();
  assert.equal(touching, '', 'no commit of this quest changes a hosted workflow');
});

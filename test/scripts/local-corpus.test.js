// The whole corpus is proved on local machines, never on a GitHub-hosted
// runner while a local alternative exists, releases included (owner rule,
// 2026-09-18). After a publish whose gate proved a cone, the publisher proves
// exactly the rest of the corpus for that commit, detached, and records the
// whole-corpus receipt when it is green; the next publish reports a red or
// lost one first, and only a newer head on main supersedes a running one.

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {parse} from 'yaml';
import {flushCoverageBeforeKill} from '../../scripts/checks/census-pre-kill-flush.js';

import {
  LOCAL_CORPUS_OWED, localCorpusPlan, publishExactHead, reconcileLocalCorpus,
  reportLocalCorpus, runLocalCorpus, startLocalCorpus, supersedeLocalCorpus,
} from '../../scripts/publish-head.js';
import {runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {wholeCorpusFiles} from '../../scripts/plan-test-lane.js';
import {PROOF_MODE} from '../../scripts/checks/change-selection-constants.js';
import {planTestPaths, writeProofScope} from '../../scripts/select-change-tests.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {
  EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection, describeCheckout,
  executionReportProblems, fileResultRecord,
} from '../../scripts/test-execution-report.js';
import {candidateCheckout} from './push-gate-change-proof-fixture.js';

const HEAD = 'a'.repeat(40);
const WORKER = {executable: process.execPath, script: path.resolve('scripts/publish-head.js')};

function scratch(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function stateOf(stateDir, sha) {
  return JSON.parse(fs.readFileSync(path.join(stateDir, `${sha}.json`), 'utf8'));
}

function writeState(stateDir, state) {
  fs.mkdirSync(stateDir, {recursive: true});
  fs.writeFileSync(path.join(stateDir, `${state.sha}.json`), JSON.stringify(state));
}

// A process that looks like a running local corpus: its own group, named as
// one in its command line.
function fakeRunning(t, sha, worker = WORKER) {
  const hold = encodeURIComponent('await new Promise(r=>setTimeout(r,60000))');
  const child = spawn(worker.executable, [worker.script, '--local-corpus', sha],
    {detached: true, stdio: 'ignore', env: {...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=data:text/javascript,${hold}`}});
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      flushCoverageBeforeKill(child.pid, 'SIGKILL');
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  });
  return {child, exited: new Promise((resolve) => child.once('exit', resolve))};
}

function deadPid() {
  return Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'],
    {encoding: 'utf8'}).stdout.trim());
}

test('a cone publish starts exactly the rest of the corpus for the pushed commit', (t) => {
  // What test:all runs, read from package.json.
  const corpus = wholeCorpusFiles(process.cwd());
  assert.ok(corpus.length > 1000 && corpus.every((file) => file.endsWith('.test.js')));

  // The scope the real gate writes, from a real decision over a real plan:
  // what the cone proved is not run again, and together they are the corpus.
  const dir = scratch(t, 'local-corpus-plan-');
  const fx = candidateCheckout(t);
  const checkout = describeCheckout(fx.root);
  const plan = {kind: 'SELECTED', changedPaths: ['docs/change.md'],
    tests: corpus.slice(0, 3).map((file) => ({path: file}))};
  let ranCone = null;
  const status = runDecision(plan, {mode: PROOF_MODE.CHANGE_PROOF, reasons: []}, {
    head: () => fx.sha,
    checkoutRoot: fx.root,
    runCone: (tests, {env} = {}) => {
      ranCone = tests;
      const sections = env?.[EXECUTION_SECTIONS_ENV];
      if (sections) {
        const runId = 'local-corpus-cone';
        appendExecutionSection(sections, {kind: SECTION_KIND.START, runId,
          planned: tests, argv: tests, checkout});
        appendExecutionSection(sections, {kind: SECTION_KIND.END, runId, exitStatus: 0,
          results: tests.map((file) => fileResultRecord({file, ok: true, assertions: 2}))});
      }
      return 0;
    },
    writeScope: (scope) => writeProofScope({...scope, scopeRoot: dir}),
    reportRoot: dir,
  });
  assert.equal(status, 0);
  const scopeFile = path.join(dir, 'test-output', 'proof-scope.json');
  const written = JSON.parse(fs.readFileSync(scopeFile, 'utf8'));
  assert.deepEqual(written.testPaths, planTestPaths(plan), 'the gate names the files it proved');
  assert.deepEqual(written.testPaths, ranCone, 'which are the files it ran');
  const {owed, files} = localCorpusPlan(process.cwd(), fx.sha, {scopeFile});
  assert.equal(owed, LOCAL_CORPUS_OWED.REST);
  assert.equal(files.length, corpus.length - 3);
  assert.ok(ranCone.every((file) => !files.includes(file)), 'the cone is not run twice');

  // Started detached, in a group of its own, under the gate's retry policy.
  const stateDir = path.join(dir, 'state');
  const spawned = [];
  const pid = startLocalCorpus({root: '/main', stateDir, head: HEAD, files,
    now: 1234, env: {PATH: '/bin'},
    spawnProcess: (command, args, options) => {
      spawned.push({command, args, options});
      return {pid: 4242, unref: () => {}};
    }});
  assert.equal(pid, 4242);
  const [{command, args, options}] = spawned;
  assert.equal(command, process.execPath);
  assert.match(args[0], /scripts\/publish-head\.js$/u);
  assert.deepEqual(args.slice(1), ['--local-corpus', HEAD]);
  assert.equal(options.cwd, '/main');
  assert.equal(options.detached, true);
  assert.equal(options.env.LAGRANGE_RETRY_FAILED_ONCE, '1');
  assert.equal(fs.readFileSync(path.join(stateDir, `${HEAD}.files`), 'utf8'),
    `${files.join('\n')}\n`);
  assert.deepEqual(stateOf(stateDir, HEAD), {sha: HEAD, state: 'running', pid: 4242, worker: WORKER,
    files: files.length, startedAt: 1234, log: path.join(stateDir, `${HEAD}.log`)});

  // A child that cannot start is recorded lost, never thrown after a publish.
  let onError = null;
  startLocalCorpus({root: '/main', stateDir, head: 'c'.repeat(40), files, env: {},
    spawnProcess: () => ({pid: undefined, unref: () => {}, on: (event, handler) => {
      if (event === 'error') onError = handler;
    }})});
  assert.equal(stateOf(stateDir, 'c'.repeat(40)).reason, 'local-corpus-worker-not-started');
  onError(new Error('spawn EAGAIN'));
  assert.deepEqual({state: stateOf(stateDir, 'c'.repeat(40)).state,
    reason: stateOf(stateDir, 'c'.repeat(40)).reason}, {state: 'lost', reason: 'spawn EAGAIN'});
});

test('a damaged record for another SHA prevents launch and retains the original evidence', (t) => {
  const stateDir = scratch(t, 'local-corpus-damaged-');
  const other = 'b'.repeat(40);
  const name = other + '.json';
  const file = path.join(stateDir, name);
  let starts = 0;
  const start = () => startLocalCorpus({root: process.cwd(), stateDir, head: HEAD, files: [],
    spawnProcess: () => {
      starts++;
      return {pid: 4242};
    }});
  const census = () => reportLocalCorpus(stateDir, () => assert.fail('damaged census reported'));
  for (const bytes of ['{', 'null', JSON.stringify({sha: HEAD, state: 'red'}),
    JSON.stringify({sha: other, state: 'unknown'}), JSON.stringify({sha: other, state: 'running'}),
    JSON.stringify({sha: other, state: 'lost', pid: -1, cleanupPending: true})]) {
    fs.writeFileSync(file, bytes);
    for (const observe of [census, () => reconcileLocalCorpus(stateDir), start]) {
      assert.throws(observe, (error) =>
        error.message.includes('invalid local corpus state record') &&
        error.message.includes(file));
    }
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    assert.deepEqual(fs.readdirSync(stateDir), [name]);
  }
  fs.unlinkSync(file);
  fs.symlinkSync('missing-record', file);
  assert.throws(start, /invalid local corpus state record/u);
  assert.equal(fs.readlinkSync(file), 'missing-record');
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(start, /invalid local corpus state record/u);
  assert.equal(starts, 0);
  assert.deepEqual(fs.readdirSync(stateDir), [name]);

  const invalidDirectory = path.join(stateDir, 'state-is-a-file');
  fs.writeFileSync(invalidDirectory, 'incomplete');
  assert.throws(() => reportLocalCorpus(invalidDirectory, () => {}),
    /invalid local corpus state directory/u);
  assert.equal(fs.readFileSync(invalidDirectory, 'utf8'), 'incomplete');
  const target = scratch(t, 'local-corpus-outside-');
  const unrelated = path.join(target, 'mutation.lock');
  fs.writeFileSync(unrelated, 'unrelated owner');
  const link = path.join(stateDir, 'linked-directory');
  fs.symlinkSync(target, link, 'dir');
  assert.throws(() => startLocalCorpus({
    root: process.cwd(), stateDir: link, head: HEAD, files: [],
  }), /invalid local corpus state directory/u);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrelated owner');
});

test('a second coordinator cannot replace the first attempt during launch', (t) => {
  const stateDir = scratch(t, 'local-corpus-reservation-');
  const file = 'original.test.js';
  const module = new URL('../../scripts/publish-head.js', import.meta.url).href;
  const launched = startLocalCorpus({root: process.cwd(), stateDir, head: HEAD, files: [file],
    spawnProcess: () => {
      const intruder = spawnSync(process.execPath, ['--input-type=module', '-e', [
        `import {startLocalCorpus} from ${JSON.stringify(module)};`,
        `startLocalCorpus({root: process.cwd(), stateDir: ${JSON.stringify(stateDir)},`,
        `head: ${JSON.stringify(HEAD)}, files: ['competing.test.js'],`,
        'spawnProcess: () => ({pid: 333})});',
      ].join('\n')], {encoding: 'utf8'});
      assert.notEqual(intruder.status, 0);
      assert.match(intruder.stderr, /local-corpus-mutation-reserved/u);
      return {pid: 4242};
    }});
  assert.equal(launched, 4242);
  assert.equal(fs.readFileSync(path.join(stateDir, HEAD + '.files'), 'utf8'), file + '\n');
  assert.equal(stateOf(stateDir, HEAD).pid, 4242);
});

test('a foreign leader and an orphaned group retain custody', async (t) => {
  const stateDir = scratch(t, 'local-corpus-group-');
  const checkout = path.join(stateDir, 'another-worktree', 'scripts');
  fs.mkdirSync(checkout, {recursive: true});
  const another = {executable: path.join(stateDir, 'other-node'),
    script: path.join(checkout, 'publish-head.js')};
  fs.symlinkSync(process.execPath, another.executable);
  fs.writeFileSync(another.script, '// another worktree launcher');
  const owned = fakeRunning(t, HEAD, another);
  writeState(stateDir, {sha: HEAD, state: 'running', worker: another, pid: owned.child.pid});
  reconcileLocalCorpus(stateDir);
  assert.equal(stateOf(stateDir, HEAD).state, 'running');
  supersedeLocalCorpus(stateDir, 'c'.repeat(40), () => {});
  await owned.exited;
  assert.equal(stateOf(stateDir, HEAD).state, 'superseded');

  const foreign = fakeRunning(t, 'f'.repeat(40));
  writeState(stateDir, {sha: HEAD, state: 'running', worker: WORKER, pid: foreign.child.pid});
  const retry = () => startLocalCorpus({root: process.cwd(), stateDir, head: HEAD, files: [],
    spawnProcess: () => ({pid: 4242})});
  supersedeLocalCorpus(stateDir, 'c'.repeat(40), () => {});
  assert.doesNotThrow(() => process.kill(foreign.child.pid, 0), 'the foreign group still lives');
  assert.equal(stateOf(stateDir, HEAD).cleanupPending, true);
  assert.throws(retry, /local-corpus-process-group-still-active/u);
  flushCoverageBeforeKill(foreign.child.pid, 'SIGTERM');
  process.kill(-foreign.child.pid, 'SIGTERM');
  await foreign.exited;

  const launcher = spawn(process.execPath, ['-e', [
    'require("node:child_process").spawn(process.execPath, ["-e",',
    '"setTimeout(() => {}, 60000)"], {stdio:"ignore"}).unref();',
  ].join('')], {detached: true, stdio: 'ignore'});
  await new Promise((resolve) => launcher.once('exit', resolve));
  try {
    writeState(stateDir, {sha: HEAD, state: 'running', pid: launcher.pid});
    reconcileLocalCorpus(stateDir);
    assert.deepEqual([stateOf(stateDir, HEAD).state, stateOf(stateDir, HEAD).cleanupPending],
      ['lost', true]);
    assert.throws(retry, /local-corpus-process-group-still-active/u);
  } finally {
    process.kill(-launcher.pid, 'SIGTERM');
  }
  for (let attempt = 0; attempt < 100 && stateOf(stateDir, HEAD).cleanupPending; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    reconcileLocalCorpus(stateDir);
  }
  assert.equal(stateOf(stateDir, HEAD).cleanupPending, false);
  writeState(stateDir, {sha: HEAD, state: 'red', pid: launcher.pid, cleanupPending: true,
    reason: 'test-file-failed'});
  reconcileLocalCorpus(stateDir);
  assert.deepEqual([stateOf(stateDir, HEAD).state, stateOf(stateDir, HEAD).cleanupPending],
    ['red', false], 'process cleanup preserves the observed test verdict');
  assert.equal(retry(), 4242);
});

test('direct detached entry refuses before opening another worker’s sections', (t) => {
  const repo = scratch(t, 'local-corpus-unregistered-');
  assert.equal(spawnGit(['init', '--quiet'], {cwd: repo, env: gitProcessEnvironment()}).status, 0);
  const stateDir = path.join(repo, '.git', 'lagrange-local-corpus');
  writeState(stateDir, {sha: HEAD, state: 'running', pid: process.pid});
  const sections = path.join(stateDir, HEAD + '.sections.ndjson');
  fs.writeFileSync(sections, 'existing evidence');
  const result = spawnSync(process.execPath, [path.resolve('scripts/publish-head.js'),
    '--local-corpus', HEAD], {cwd: repo, encoding: 'utf8', env: gitProcessEnvironment()});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /local-corpus-worker-not-registered/u);
  const malformed = spawnSync(process.execPath, [path.resolve('scripts/publish-head.js'),
    '--local-corpus', '../other-run'], {cwd: repo, encoding: 'utf8', env: gitProcessEnvironment()});
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /40-character sha/u);
  assert.equal(fs.readFileSync(sections, 'utf8'), 'existing evidence');
});

test('a publish that proved the whole corpus, or whose scope is unknown, starts nothing', (t) => {
  const dir = scratch(t, 'local-corpus-none-');
  const scopeFile = path.join(dir, 'proof-scope.json');
  const plan = (scope) => {
    if (scope === undefined) fs.rmSync(scopeFile, {force: true});
    else fs.writeFileSync(scopeFile, typeof scope === 'string' ? scope : JSON.stringify(scope));
    return localCorpusPlan(process.cwd(), HEAD, {scopeFile, wholeCorpus: () => ['x']});
  };
  assert.deepEqual(plan({sha: HEAD, fullCorpus: false, testPaths: []}),
    {owed: LOCAL_CORPUS_OWED.REST, files: ['x']});
  assert.deepEqual(plan({sha: HEAD, fullCorpus: true, testPaths: null}),
    {owed: LOCAL_CORPUS_OWED.NOTHING, files: []}, 'the gate proved the whole corpus');
  for (const [scope, reason] of [
    [{sha: 'b'.repeat(40), fullCorpus: false, testPaths: []}, /another commit/u],
    [{sha: HEAD, fullCorpus: false}, /lists no cone/u],
    [{sha: HEAD, fullCorpus: 'false', testPaths: []}, /lists no cone/u],
    ['{not json', /no proof scope/u],
    [undefined, /no proof scope/u],
  ]) {
    const verdict = plan(scope);
    assert.deepEqual(verdict.files, [], String(reason));
    assert.match(verdict.owed, reason, 'and says why');
  }
});

test('a newer publish supersedes a running local corpus', async (t) => {
  const stateDir = path.join(scratch(t, 'local-corpus-supersede-'), 'state');
  const running = fakeRunning(t, '1'.repeat(40));
  writeState(stateDir, {sha: '1'.repeat(40), state: 'running', pid: running.child.pid,
    worker: WORKER, startedAt: 3});
  // One whose process is gone, and one whose pid now belongs to a process that
  // is not a local corpus: neither is signalled, both are lost.
  writeState(stateDir, {sha: '2'.repeat(40), state: 'running', pid: deadPid(), startedAt: 2});
  writeState(stateDir, {sha: '3'.repeat(40), state: 'running', pid: process.pid, startedAt: 1});
  writeState(stateDir, {sha: '4'.repeat(40), state: 'green', pid: 1, startedAt: 0,
    receipt: 'corpus-full-v1'});

  // ps must return the complete command even under a narrow invoking terminal.
  const previousWidth = process.env.COLUMNS;
  process.env.COLUMNS = '40';
  try {
    reconcileLocalCorpus(stateDir);
  } finally {
    if (previousWidth === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = previousWidth;
  }
  assert.equal(stateOf(stateDir, '1'.repeat(40)).state, 'running');
  assert.doesNotThrow(() => process.kill(running.child.pid, 0), 'and nothing is stopped');
  assert.equal(stateOf(stateDir, '2'.repeat(40)).state, 'lost');
  assert.equal(stateOf(stateDir, '3'.repeat(40)).state, 'lost',
    'a pid reused by another process is never signalled');

  // The proof of the very commit being published again is not its own
  // successor: it keeps running.
  const same = fakeRunning(t, HEAD);
  writeState(stateDir, {sha: HEAD, state: 'running', pid: same.child.pid,
    worker: WORKER, startedAt: 4});

  // After the new head's push is verified, the running one is stopped and said.
  const lines = [];
  // The census flushes the child the supersede is about to SIGTERM.
  flushCoverageBeforeKill(running.child.pid, 'SIGTERM');
  supersedeLocalCorpus(stateDir, HEAD, (line) => lines.push(line));
  assert.equal(stateOf(stateDir, HEAD).state, 'running');
  assert.doesNotThrow(() => process.kill(same.child.pid, 0));
  await running.exited;
  assert.deepEqual({state: stateOf(stateDir, '1'.repeat(40)).state,
    by: stateOf(stateDir, '1'.repeat(40)).supersededBy}, {state: 'superseded', by: HEAD});
  assert.deepEqual(lines, [`publish: local corpus ${'1'.repeat(40)}: superseded ` +
    `(superseded by ${HEAD}), a newer head on main`]);
  assert.equal(stateOf(stateDir, '4'.repeat(40)).state, 'green', 'a verdict stays');
});

test('the next publish reports the last local corpus result first', (t) => {
  const stateDir = path.join(scratch(t, 'local-corpus-report-'), 'state');
  const say = () => {
    const lines = [];
    reportLocalCorpus(stateDir, (line) => lines.push(line));
    return lines;
  };
  assert.deepEqual(say(), [], 'nothing to say before any local corpus');
  writeState(stateDir, {sha: '1'.repeat(40), state: 'green', files: 900, startedAt: 1,
    log: '/l/1.log', receipt: 'corpus-full-v1'});
  assert.deepEqual(say(), [`publish: local corpus ${'1'.repeat(40)}: green (900 file(s), ` +
    'log /l/1.log)']);
  writeState(stateDir, {sha: '2'.repeat(40), state: 'red', files: 800, startedAt: 2,
    log: '/l/2.log'});
  writeState(stateDir, {sha: '3'.repeat(40), state: 'lost', startedAt: 3});
  writeState(stateDir, {sha: '5'.repeat(40), state: 'lost', reason: 'the machine stayed too ' +
    'hot to start it', startedAt: 4});
  writeState(stateDir, {sha: '6'.repeat(40), state: 'superseded', supersededBy: HEAD,
    startedAt: 5});
  assert.deepEqual(say(), [
    `publish: !!! the local corpus was LOST for ${'5'.repeat(40)}: the machine stayed too ` +
      'hot to start it',
    `publish: !!! the local corpus was LOST for ${'3'.repeat(40)}: its process ended ` +
      'without a verdict',
    `publish: !!! the local corpus was RED for ${'2'.repeat(40)}: /l/2.log`,
    `publish: local corpus ${'6'.repeat(40)}: superseded (superseded by ${HEAD})`,
  ], 'every red or lost run since the last green is said first');
  writeState(stateDir, {sha: '7'.repeat(40), state: 'red', files: 1, startedAt: 7,
    log: 'x', reason: 'proof-receipt-not-recorded', receipt: 'push refused'});
  assert.deepEqual(say(), [
    `publish: !!! the local corpus was RED for ${'7'.repeat(40)}: receipt not recorded: push refused`,
    `publish: !!! the local corpus was LOST for ${'5'.repeat(40)}: the machine stayed too ` +
      'hot to start it',
    `publish: !!! the local corpus was LOST for ${'3'.repeat(40)}: its process ended ` +
      'without a verdict',
    `publish: !!! the local corpus was RED for ${'2'.repeat(40)}: /l/2.log`,
    `publish: local corpus ${'7'.repeat(40)}: red (receipt not recorded: push refused)`,
  ], 'an unrecorded receipt is red, names why, and never silences prior red or lost runs');
  writeState(stateDir, {sha: '8'.repeat(40), state: 'green', files: 1, startedAt: 8,
    log: 'x', receipt: 'corpus-full-v1'});
  assert.deepEqual(say(), [`publish: local corpus ${'8'.repeat(40)}: green ` +
    '(1 file(s), log x)'], 'only a recorded green receipt answers what came before');

  // Only the newest twenty records are kept.
  for (let index = 0; index < 25; index += 1) {
    const sha = String(index).padStart(40, 'f');
    writeState(stateDir, {sha, state: 'green', files: 1, startedAt: 100 + index, log: 'x',
      receipt: 'corpus-full-v1'});
    fs.writeFileSync(path.join(stateDir, `${sha}.log`), 'x');
  }
  say();
  assert.equal(fs.readdirSync(stateDir).filter((name) => name.endsWith('.json')).length, 20);
  assert.equal(fs.existsSync(path.join(stateDir, `${String(0).padStart(40, 'f')}.log`)), false);
});

// The runner is the one thermal owner of a runner run (process change
// 2026-09-23): the local corpus spawns no thermal gate of its own, and a
// machine that stays too hot is the runner's typed refusal, recorded lost.
const THERMAL_SCRIPT = 'scripts/checks/wait-for-thermal-headroom.js';
const CORPUS_GATE = 'scripts/checks/push-gate-corpus-worktree.js';
// The runner's exit for its thermal-headroom-exhausted refusal.
const THERMAL_REFUSAL_STATUS = 75;
const QUIET_HOST = Object.freeze({waitedMs: 0, load: 0.1, skipped: false});
const RETENTION = 'lagrange-corpus-continuation';
const GATE_CHECKS = Object.freeze(['checkout-preparation', 'gate-command', 'injection-links',
  'checkout-integrity']);

function gateSection(sections, commandStatus, failing = []) {
  appendExecutionSection(sections, {kind: 'gate', commandStatus,
    checks: GATE_CHECKS.map((obligation) => ({obligation, ok: !failing.includes(obligation)}))});
  return failing.length > 0 ? 1 : commandStatus;
}

function retainedUnits(repo) {
  const parent = path.join(repo, '.git', RETENTION);
  return fs.existsSync(parent) ?
    fs.readdirSync(parent).filter((entry) => !entry.startsWith('replaced-'))
      .map((entry) => path.join(parent, entry)) : [];
}

test('corpus prerequisites preserve command results without overlapping', (t) => {
  const root = scratch(t, 'corpus-gate-sequence-');
  const state = path.join(root, 'state');
  const commands = [
    ['scripts/check-file-size-thresholds.js', 'file-size', 3],
    ['scripts/checks/check-benchmark-history-append-only.js', 'history', 0],
    ['scripts/checks/comparative-benchmark-recompute.js', 'recompute', 0],
  ];
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
  fs.mkdirSync(path.join(root, 'data/tidb-comparison'), {recursive: true});
  fs.writeFileSync(path.join(root, 'data/tidb-comparison/raw-observations.ndjson'), '[]\n');
  fs.mkdirSync(state);
  for (const [script, label, status] of commands) {
    fs.mkdirSync(path.dirname(path.join(root, script)), {recursive: true});
    fs.writeFileSync(path.join(root, script),
      'import fs from "node:fs";\n' +
      'import path from "node:path";\n' +
      'const state = process.env.CORPUS_GATE_SEQUENCE_STATE;\n' +
      'const lock = path.join(state, "active");\n' +
      'let ownsLock = true;\n' +
      'try { fs.writeFileSync(lock, ' + JSON.stringify(label) +
        ', {flag: "wx"}); }\n' +
      'catch { ownsLock = false; fs.writeFileSync(path.join(state, "overlap"), ' +
        JSON.stringify(label) + '); }\n' +
      'fs.appendFileSync(path.join(state, "started"), ' +
        JSON.stringify(label + '\n') + ');\n' +
      'await new Promise((resolve) => setTimeout(resolve, 500));\n' +
      'if (ownsLock) fs.unlinkSync(lock);\n' +
      'console.log(' + JSON.stringify(label) + ');\n' +
      'process.exitCode = ' + status + ';\n');
  }
  spawnGit(['init', '--quiet'], {cwd: root, env: gitProcessEnvironment()});
  const env = {...gitProcessEnvironment(), CORPUS_GATE_SEQUENCE_STATE: state};
  const result = spawnSync(process.execPath,
    [path.resolve(CORPUS_GATE), '--integration-prerequisites'],
    {cwd: root, encoding: 'utf8', env});
  assert.equal(result.status, 3, result.stderr);
  assert.equal(fs.existsSync(path.join(state, 'overlap')), false,
    'a gate command never starts before the previous command exits');
  assert.deepEqual(fs.readFileSync(path.join(state, 'started'), 'utf8').trim().split('\n'),
    ['file-size', 'history', 'recompute']);
  assert.ok(result.stdout.indexOf('file-size') < result.stdout.indexOf('history'));
  assert.ok(result.stdout.indexOf('history') < result.stdout.indexOf('recompute'));
  assert.match(result.stderr, /failed \(exit 3\)/u);
});

test('the local corpus records the whole-corpus receipt only when green', (t) => {
  const stateDir = path.join(scratch(t, 'local-corpus-run-'), 'state');
  const run = ({gate = 0, record = 0, change = null} = {}) => {
    writeState(stateDir, {sha: HEAD, state: 'running', worker: WORKER, pid: process.pid,
      files: 5, startedAt: 1});
    const calls = [];
    const status = runLocalCorpus('/main', HEAD, {stateDir, now: () => 99,
      run: (command, args, options) => {
        calls.push({command, args, options});
        if (args[0] === THERMAL_SCRIPT) return {status: 0};
        if (args[0] === CORPUS_GATE) {
          if (change) writeState(stateDir, {...stateOf(stateDir, HEAD), ...change});
          return {status: gate};
        }
        return {status: record, stderr: 'refused\n'};
      }});
    return {status, calls, state: stateOf(stateDir, HEAD)};
  };
  const green = run();
  assert.equal(green.status, 0);
  assert.deepEqual(green.calls.filter((call) => call.args[0] === THERMAL_SCRIPT), [],
    'no thermal spawn of its own: its runner gates every batch');
  const [gate, record] = green.calls;
  assert.deepEqual(gate.args.slice(0, 6),
    [CORPUS_GATE, '--gate', HEAD, '--run', 'sh', '-c']);
  const corpusScript = '"$2" scripts/run-classified-test-files.js --stdin < "$1"; ' +
    'status=$?; LAGRANGE_EXECUTION_REPORT= npm run -s test:convergence-probes || ' +
    'echo "local corpus: convergence probes red (observed, never the verdict)"; ' +
    'exit "$status"';
  assert.equal(gate.args[6], corpusScript, 'the rest of the corpus, in a fresh exact ' +
    'checkout, with this very node; the convergence probes observed after, never the verdict');
  assert.deepEqual(gate.args.slice(-2),
    [path.join(stateDir, `${HEAD}.files`), process.execPath]);
  assert.equal(gate.options.cwd, '/main');
  assert.deepEqual(record.args, ['scripts/proof-authority.js', 'record', 'corpus-full-v1', HEAD,
    '--report', path.join(stateDir, `${HEAD}.report.json`)],
  'recorded only from the execution report this run wrote');
  assert.equal(gate.options.env.LAGRANGE_EXECUTION_REPORT,
    path.join(stateDir, `${HEAD}.sections.ndjson`), 'the runner writes its sections');
  assert.deepEqual({state: green.state.state, receipt: green.state.receipt},
    {state: 'green', receipt: 'corpus-full-v1'});

  const incomplete = run({gate: 1});
  assert.equal(incomplete.status, 1);
  assert.equal(incomplete.calls.length, 1);
  assert.equal(incomplete.state.state, 'lost');
  assert.equal(incomplete.state.reason, 'execution-failed-without-test-verdict');
  assert.equal(JSON.parse(fs.readFileSync(incomplete.state.report)).commands.at(-1).exitStatus, 1);

  const hot = run({gate: THERMAL_REFUSAL_STATUS});
  assert.equal(hot.calls.length, 1, 'a machine that stays hot records nothing');
  assert.deepEqual({state: hot.state.state, reason: hot.state.reason},
    {state: 'lost', reason: 'the machine stayed too hot to run it (thermal-headroom-exhausted)'},
    'the runner\'s refusal is lost, never red: no verdict was reached');

  fs.writeFileSync(path.join(stateDir, `${HEAD}.log`),
    'controller-reservation: controller-reservation-active - still reserved by publication: publish abc\n' +
    '# controller-reservation-active: 5 file(s) not run: a.test.js\n');
  const reserved = run({gate: THERMAL_REFUSAL_STATUS});
  assert.equal(reserved.calls.length, 1, 'a controller-reserved refusal records nothing');
  assert.deepEqual({state: reserved.state.state, reason: reserved.state.reason},
    {state: 'lost',
      reason: 'the controller was reserved by a higher-priority job (controller-reservation-active)'},
    'exit 75 with controller-reservation marker is distinct from thermal exhaustion');
  fs.rmSync(path.join(stateDir, `${HEAD}.log`), {force: true});

  const unrecorded = run({record: 1});
  assert.equal(unrecorded.status, 1, 'a refused proof receipt returns non-zero');
  assert.deepEqual({
    state: unrecorded.state.state,
    reason: unrecorded.state.reason,
    receipt: unrecorded.state.receipt,
  }, {
    state: 'unrecorded',
    reason: 'proof-receipt-not-recorded',
    receipt: 'refused',
  }, 'proof recording failed after the execution finished');

  const superseded = run({change: {state: 'superseded', supersededBy: 'b'.repeat(40)}});
  assert.equal(superseded.calls.length, 1, 'a superseded run records nothing');
  assert.equal(superseded.state.state, 'superseded', 'and keeps the newer head\'s word');
});

test('a failed file and an interrupted retry retain their own execution evidence', (t) => {
  const dir = scratch(t, 'local-corpus-observations-');
  const repo = path.join(dir, 'repo');
  const stateDir = path.join(dir, 'state');
  const file = 'failing.test.mjs';
  fs.mkdirSync(repo);
  const git = (...args) => {
    const result = spawnGit(args, {cwd: repo, encoding: 'utf8', env: gitProcessEnvironment()});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '--quiet');
  git('-c', 'user.name=Corpus Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--quiet', '--allow-empty', '-m', 'parent');
  fs.writeFileSync(path.join(repo, file), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("negative control", () => assert.equal(2, 1));',
  ].join('\n'));
  const malformed = 'malformed.test.mjs';
  fs.writeFileSync(path.join(repo, malformed),
    'process.stdout.write("TAP version 13\\nok 1 - first\\n1..2\\n");');
  const interruptedFile = 'interrupted.test.mjs';
  fs.writeFileSync(path.join(repo, interruptedFile),
    'process.kill(process.pid, "SIGKILL");\n');
  git('add', file, malformed, interruptedFile);
  git('-c', 'user.name=Corpus Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--quiet', '-m', 'negative witness');
  const head = git('rev-parse', 'HEAD');
  const base = path.join(stateDir, head);
  const start = (subject = file) => startLocalCorpus({root: repo, stateDir, head, files: [subject],
    spawnProcess: () => ({pid: process.pid})});
  const runFile = (subject) => {
    const run = (command, args, options) => {
      assert.equal(args[0], CORPUS_GATE, 'no failed run reaches the proof recorder');
      const env = {...options.env};
      delete env.LAGRANGE_RETRY_FAILED_ONCE;
      const ran = spawnSync(process.execPath, [path.resolve('scripts/run-test-files.js'), subject],
        {cwd: repo, env, encoding: 'utf8'});
      return {...ran, status: gateSection(options.env.LAGRANGE_EXECUTION_REPORT, ran.status)};
    };
    return runLocalCorpus(repo, head, {stateDir, run, waitForLoad: () => QUIET_HOST});
  };
  start();
  assert.equal(runFile(file), 1);
  const state = stateOf(stateDir, head);
  assert.deepEqual([state.state, state.reason, state.failedFile],
    ['red', 'test-file-failed', file]);
  const firstReport = fs.readFileSync(state.report, 'utf8');
  const [failed] = JSON.parse(firstReport).runs.at(-1).results;
  assert.equal(failed.file, file);
  const witnessed = 'TAP assertions failed (observed test point)';
  assert.deepEqual(failed.attempts.map(({ok, reasons}) => [ok, reasons.includes(witnessed)]),
    [[false, true]]);
  const [unit] = retainedUnits(repo);
  const retainedReport = path.join(unit, 'execution-report.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(retainedReport, 'utf8')).runs,
    JSON.parse(firstReport).runs, 'the keeper retained the red execution');
  fs.appendFileSync(base + '.log', 'first attempt output\n');
  start();
  assert.equal(fs.existsSync(base + '.report.json'), false);
  assert.equal(fs.existsSync(base + '.sections.ndjson'), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'retained-attempts')), false,
    'no second retention of the local corpus\'s own');
  assert.match(fs.readFileSync(base + '.log', 'utf8'), /first attempt output/u,
    'a retry appends to the head\'s log, never truncates it');

  // An assertion failure stays blocking and is NOT automatically retried.
  const assertionRetryLists = [];
  assert.equal(runLocalCorpus(repo, head, {stateDir, waitForLoad: () => QUIET_HOST,
    run: (command, args) => {
      assertionRetryLists.push(fs.readFileSync(args.at(-2), 'utf8'));
      return {status: 0};
    }}), 1);
  assert.deepEqual(assertionRetryLists, [],
    'blocking assertion failure refuses automatic continuation');

  // An infrastructure interruption (SIGKILL before verdict) IS eligible for
  // bounded automatic continuation, and a killed retry preserves its prior run.
  fs.rmSync(path.join(repo, '.git', RETENTION), {recursive: true, force: true});
  start(interruptedFile);
  assert.equal(runFile(interruptedFile), 1);
  const firstInterruptedReport = fs.readFileSync(stateOf(stateDir, head).report, 'utf8');
  start(interruptedFile);
  const lists = [];
  const statusAfterSignal = runLocalCorpus(repo, head, {stateDir,
    waitForLoad: () => QUIET_HOST, run: (command, args) => {
      assert.equal(args[0], CORPUS_GATE);
      lists.push(fs.readFileSync(args.at(-2), 'utf8'));
      return spawnSync(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")']);
    }});
  assert.equal(statusAfterSignal, 1);
  assert.deepEqual(lists, [`${interruptedFile}\n`], 'only the outstanding file is re-run');
  const interrupted = stateOf(stateDir, head);
  assert.deepEqual([interrupted.state, interrupted.reason, interrupted.signal],
    ['lost', 'execution-interrupted', 'SIGTERM']);
  const continued = JSON.parse(fs.readFileSync(interrupted.report));
  assert.deepEqual(continued.runs, JSON.parse(firstInterruptedReport).runs,
    'the interrupted round added no run to the retained one');
  assert.deepEqual(continued.continuation.rounds, [{runs: [], trigger: 'automatic'}]);
  assert.ok(executionReportProblems(continued, {sha: head,
    tree: git('rev-parse', `${head}^{tree}`)}).problems.length > 0);

  const unavailable = 'unavailable.test.mjs';
  start(unavailable);
  assert.equal(runFile(unavailable), 1);
  const lost = stateOf(stateDir, head);
  assert.deepEqual([lost.state, lost.reason], ['lost', 'execution-failed-without-test-verdict']);
  const [unstarted] = JSON.parse(fs.readFileSync(lost.report)).runs.at(-1).results;
  assert.equal(unstarted.file, unavailable);
  assert.deepEqual(unstarted.attempts.map(({ok, assertions}) => [ok, assertions]),
    [[false, 0]]);

  start(malformed);
  assert.equal(runFile(malformed), 1);
  const invalid = stateOf(stateDir, head);
  assert.deepEqual([invalid.state, invalid.reason],
    ['lost', 'execution-failed-without-test-verdict']);
  const [badStream] = JSON.parse(fs.readFileSync(invalid.report)).runs.at(-1).results;
  assert.ok(badStream.assertions > 0, 'a successful test point preceded the truncated plan');
  assert.ok(badStream.attempts.every(({reasons}) =>
    reasons.includes('TAP parser rejected the stream')));

  // An older runner used this same generic reason for cut-short positive
  // streams and failed points. It cannot attribute which one was observed.
  fs.rmSync(path.join(repo, '.git', RETENTION), {recursive: true, force: true});
  start(file);
  const old = runLocalCorpus(repo, head, {stateDir, run: (command, args, options) => {
    assert.equal(args[0], CORPUS_GATE);
    const sections = options.env.LAGRANGE_EXECUTION_REPORT;
    appendExecutionSection(sections, {kind: SECTION_KIND.START, runId: 'earlier',
      checkout: {head, clean: true}, planned: [file]});
    appendExecutionSection(sections, {kind: SECTION_KIND.END, runId: 'earlier', exitStatus: 1,
      results: [fileResultRecord({file, ok: false, assertions: 3,
        reasons: ['TAP assertions failed', 'test process received SIGKILL']})]});
    return {status: 1};
  }});
  assert.equal(old, 1);
  assert.equal(stateOf(stateDir, head).state, 'lost');
});

// The rest of a cone is only half the corpus: its report is whole only with
// the gate's cone report beside it. A rest run whose cone report is missing
// writes a report without a candidate, which the authority refuses as
// partial; it never stands in for the whole corpus
// (proof-receipt-bound-to-validated-execution).
test('a rest run without the gate\'s cone report is no whole-corpus evidence', (t) => {
  const dir = scratch(t, 'local-corpus-cone-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => String(spawnGit(args, {cwd: repo, encoding: 'utf8',
    env: gitProcessEnvironment()}).stdout).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Cone Fixture');
  git('config', 'user.email', 'cone@example.invalid');
  fs.writeFileSync(path.join(repo, 'subject.txt'), 'subject\n');
  git('add', 'subject.txt');
  git('commit', '--quiet', '-m', 'subject');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', `${head}^{tree}`);
  const checkout = {head, tree, clean: true};
  const cone = ['test/cone.test.js'];
  const rest = ['test/rest-a.test.js', 'test/rest-b.test.js'];
  const green = (files) => files.map((file) => fileResultRecord({file, ok: true, assertions: 2}));
  const coneReportFile = path.join(dir, 'gate', 'execution-report.json');
  const runRest = (stateDir) => {
    startLocalCorpus({root: repo, stateDir, head, files: rest, env: {},
      coneReport: coneReportFile,
      spawnProcess: () => ({pid: process.pid, unref: () => {}})});
    runLocalCorpus(repo, head, {stateDir, now: () => 99,
      run: (command, args, options) => {
        if (args[0] !== CORPUS_GATE) return {status: 0};
        const sections = options.env.LAGRANGE_EXECUTION_REPORT;
        appendExecutionSection(sections, {kind: SECTION_KIND.START, runId: 'rest',
          argv: rest, planned: rest, checkout});
        appendExecutionSection(sections, {kind: SECTION_KIND.END, runId: 'rest',
          exitStatus: 0, results: green(rest)});
        return {status: 0};
      }});
    const report = JSON.parse(fs.readFileSync(path.join(stateDir, `${head}.report.json`),
      'utf8'));
    return executionReportProblems(report, {sha: head, tree}).problems.map((entry) =>
      entry.code);
  };

  assert.deepEqual(runRest(path.join(dir, 'missing')), ['execution-report-partial'],
    'the rest alone, its cone report missing, is a partial report');

  fs.mkdirSync(path.dirname(coneReportFile), {recursive: true});
  fs.writeFileSync(coneReportFile, JSON.stringify({schema: 'lagrange-test-execution-report/v1',
    candidate: {sha: head, tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'pid-1'},
    commands: [{label: 'cone', argv: [], exitStatus: 0}], planned: cone, reusedProofs: [],
    runs: [{runId: 'cone', complete: true, checkout, argv: cone, planned: cone,
      results: green(cone), exitStatus: 0}]}));
  assert.deepEqual(runRest(path.join(dir, 'whole')), [],
    'the cone report and the rest together are the whole corpus');
});

test('the local corpus carries a continued cone and refuses continuation on non-test gate failures', (t) => {
  const dir = scratch(t, 'local-corpus-continued-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => String(spawnGit(args, {cwd: repo, encoding: 'utf8',
    env: gitProcessEnvironment()}).stdout).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Cone Fixture');
  git('config', 'user.email', 'cone@example.invalid');
  git('commit', '--quiet', '--allow-empty', '-m', 'parent');
  fs.writeFileSync(path.join(repo, 'subject.txt'), 'subject\n');
  git('add', 'subject.txt');
  git('commit', '--quiet', '-m', 'subject');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', `${head}^{tree}`);
  const checkout = {head, tree, clean: true};
  const cone = ['test/cone-a.test.js', 'test/cone-b.test.js'];
  const rest = ['test/rest-a.test.js', 'test/rest-b.test.js'];
  const result = (file, ok, reason = 'test process received SIGKILL') =>
    fileResultRecord({file, ok, assertions: ok ? 2 : 0, ...(ok ? {} : {reasons: [reason]})});
  const coneReportFile = path.join(dir, 'gate', 'execution-report.json');
  fs.mkdirSync(path.dirname(coneReportFile), {recursive: true});
  const continuedCone = {schema: 'lagrange-test-execution-report/v1',
    candidate: {sha: head, tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'pid-1'},
    commands: [{label: 'cone', argv: [], exitStatus: 1, obligation: 'test-execution',
      runs: ['cone']}, {label: 'continuation', argv: [], exitStatus: 0,
      obligation: 'test-execution', runs: ['cone-round']}],
    planned: cone, reusedProofs: [],
    runs: [{runId: 'cone', complete: true, checkout, argv: cone, planned: cone,
      results: [result(cone[0], true), result(cone[1], false)], exitStatus: 1},
    {runId: 'cone-round', complete: true, checkout, argv: [cone[1]], planned: [cone[1]],
      results: [result(cone[1], true)], exitStatus: 0}],
    continuation: {files: [cone[1]], rounds: [{runs: ['cone-round'], trigger: 'automatic'}],
      of: 'e'.repeat(64)}};
  fs.writeFileSync(coneReportFile, JSON.stringify(continuedCone));
  assert.deepEqual(executionReportProblems(continuedCone, {sha: head, tree,
    retryPolicy: 'admit-qualified'}).problems, [], 'control: the continued cone is admitted');
  const assertionContinued = {
    ...continuedCone,
    runs: [
      {...continuedCone.runs[0],
        results: [result(cone[0], true),
          result(cone[1], false, 'TAP assertions failed (observed test point)')]},
      continuedCone.runs[1],
    ],
  };
  assert.ok(
    executionReportProblems(assertionContinued, {sha: head, tree,
      retryPolicy: 'admit-qualified'}).problems.some((entry) =>
      entry.code === 'execution-report-retry-not-admissible'),
    'assertion failure cleared by continuation is refused',
  );
  const stateDir = path.join(dir, 'state');
  const runRest = (red, lists, failingChecksByCall = []) => {
    startLocalCorpus({root: repo, stateDir, head, files: rest, env: {},
      coneReport: coneReportFile, spawnProcess: () => ({pid: process.pid, unref: () => {}})});
    const status = runLocalCorpus(repo, head, {stateDir, now: () => 99,
      waitForLoad: () => QUIET_HOST,
      run: (command, args, options) => {
        if (args[0] !== CORPUS_GATE) return {status: 0};
        const list = fs.readFileSync(args.at(-2), 'utf8').split('\n').filter(Boolean);
        const callIndex = lists.length;
        lists.push(list);
        const sections = options.env.LAGRANGE_EXECUTION_REPORT;
        const runId = `rest-${lists.length}`;
        const cmdStatus = red.some((file) => list.includes(file)) ? 1 : 0;
        appendExecutionSection(sections, {kind: SECTION_KIND.START, runId,
          argv: list, planned: list, checkout});
        appendExecutionSection(sections, {kind: SECTION_KIND.END, runId,
          exitStatus: cmdStatus,
          results: list.map((file) => result(file, !red.includes(file)))});
        const failing = failingChecksByCall[callIndex] ?? [];
        return {status: gateSection(sections, cmdStatus, failing)};
      }});
    const report = JSON.parse(fs.readFileSync(path.join(stateDir, `${head}.report.json`),
      'utf8'));
    return {status, report, problems: executionReportProblems(report, {sha: head, tree,
      retryPolicy: 'admit-qualified'}).problems.map((entry) => entry.code)};
  };

  const lists = [];
  const red = runRest([rest[1]], lists);
  assert.equal(red.status, 1);
  assert.deepEqual(red.report.continuation, continuedCone.continuation,
    'the composer carries the cone\'s declared continuation');
  assert.equal(retainedUnits(repo).length, 1, 'the keeper retained the red local corpus');
  const continued = runRest([], lists);
  assert.deepEqual(lists, [rest, [rest[1]]], 'only the outstanding rest file re-runs');
  assert.deepEqual(continued.problems, [], 'the composed report is admitted');
  assert.equal(continued.status, 0);
  assert.equal(stateOf(stateDir, head).state, 'green');
  assert.deepEqual(continued.report.continuation.files, [cone[1], rest[1]].sort());
  assert.deepEqual(continued.report.continuation.rounds.map((round) => round.trigger),
    ['automatic', 'automatic']);

  fs.rmSync(path.join(repo, '.git', RETENTION), {recursive: true, force: true});
  const whole = runRest([], []);
  assert.deepEqual(whole.problems, [], 'a green rest beside a continued cone is the whole corpus');
  assert.equal(whole.status, 0);

  // Verif-3 Finding 1: a failed non-test obligation (checkout-integrity or
  // injection-links) is NEVER forgiven by a later pass; continuation is refused
  // (`obligation-outstanding`) and the entire rest unit runs whole!
  for (const failedObligation of ['checkout-integrity', 'injection-links']) {
    fs.rmSync(path.join(repo, '.git', RETENTION), {recursive: true, force: true});
    const wholeLists = [];
    const dirty = runRest([rest[1]], wholeLists, [[failedObligation]]);
    assert.equal(dirty.status, 1);
    assert.deepEqual(dirty.report.commands.slice(2).map((command) =>
      [command.obligation, command.exitStatus]), [['test-execution', 1],
      ...GATE_CHECKS.map((obligation) => [obligation, obligation === failedObligation ? 1 : 0])]);
    const rerunWhole = runRest([], wholeLists, [[failedObligation], []]);
    assert.deepEqual(wholeLists, [rest, rest],
      `${failedObligation}: refuses continuation and runs the entire unit whole`);
    assert.equal(rerunWhole.status, 0);
    assert.deepEqual(rerunWhole.problems, []);
  }
});

test('an untyped gate failure is never continued: the local corpus runs whole', (t) => {
  const dir = scratch(t, 'local-corpus-untyped-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => String(spawnGit(args, {cwd: repo, encoding: 'utf8',
    env: gitProcessEnvironment()}).stdout).trim();
  git('init', '--quiet');
  git('-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '--quiet',
    '--allow-empty', '-m', 'parent');
  git('-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '--quiet',
    '--allow-empty', '-m', 'subject');
  const head = git('rev-parse', 'HEAD');
  const checkout = {head, tree: git('rev-parse', `${head}^{tree}`), clean: true};
  const files = ['test/a.test.js', 'test/b.test.js'];
  const stateDir = path.join(dir, 'state');
  const lists = [];
  const once = (gate) => {
    startLocalCorpus({root: repo, stateDir, head, files, env: {},
      spawnProcess: () => ({pid: process.pid, unref: () => {}})});
    return runLocalCorpus(repo, head, {stateDir, now: () => 99, waitForLoad: () => QUIET_HOST,
      run: (command, args, options) => {
        if (args[0] !== CORPUS_GATE) return {status: 0};
        const list = fs.readFileSync(args.at(-2), 'utf8').split('\n').filter(Boolean);
        lists.push(list);
        const sections = options.env.LAGRANGE_EXECUTION_REPORT;
        const runId = `run-${lists.length}`;
        const red = lists.length === 1;
        appendExecutionSection(sections, {kind: SECTION_KIND.START, runId, argv: list,
          planned: list, checkout});
        appendExecutionSection(sections, {kind: SECTION_KIND.END, runId, exitStatus: red ? 1 : 0,
          results: list.map((file) => fileResultRecord({file, ok: !(red && file === files[1]),
            assertions: 2}))});
        if (gate === 'typed') gateSection(sections, red ? 1 : 0);
        if (gate === 'unaccounted') gateSection(sections, 0);
        return {status: red ? 1 : 0};
      }});
  };
  assert.equal(once('none'), 1);
  assert.equal(once('typed'), 0);
  assert.deepEqual(lists, [files, files], 'nothing typed the first failure: the whole unit ran');
  fs.rmSync(path.join(repo, '.git', RETENTION), {recursive: true, force: true});
  lists.length = 0;
  assert.equal(once('unaccounted'), 1);
  assert.equal(once('typed'), 0);
  assert.deepEqual(lists, [files, files],
    'a gate that says its command passed cannot type a red status: the whole unit ran');
});

// A fake run of the exact corpus script - a one-file list, this node, and an
// npm that only stands in for the convergence probes - shows the runner's own
// thermal gate line before its batch: the corpus is covered with no spawn of
// its own.
test('the local corpus script is gated by its runner', (t) => {
  const stateDir = path.join(scratch(t, 'local-corpus-gated-'), 'state');
  writeState(stateDir, {sha: HEAD, state: 'running', worker: WORKER, pid: process.pid,
    files: 1, startedAt: 1});
  const calls = [];
  runLocalCorpus('/main', HEAD, {stateDir, now: () => 99,
    run: (command, args) => {
      calls.push(args);
      return {status: 0};
    }});
  assert.equal(calls[0][0], CORPUS_GATE, 'the corpus gate is the first thing it starts');
  const dir = scratch(t, 'local-corpus-gated-bin-');
  fs.writeFileSync(path.join(dir, 'npm'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  const list = path.join(dir, 'files');
  fs.writeFileSync(list, 'test/query/budget-limit-error.test.js\n');
  const env = {...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    LAGRANGE_PLACEMENT: 'local', LAB_LOCK_DIR: path.join(dir, 'lab-locks')};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync('sh', ['-c', calls[0][6], 'sh', list, process.execPath],
    {cwd: process.cwd(), env, encoding: 'utf8', timeout: 5 * 60000});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = result.stdout.split('\n');
  const gateAt = lines.findIndex((line) => /^thermal: (ok|hold|unmeasurable|skipped)\b/u.test(line));
  assert.ok(gateAt >= 0, `the runner's gate line is in the run: ${result.stdout}`);
  assert.ok(gateAt < lines.findIndex((line) => line.startsWith('ok test/query/')),
    'before the batch it gates');
});

test('the hosted canary runs only when dispatched by hand', () => {
  const workflow = parse(fs.readFileSync('.github/workflows/full-corpus-canary.yml', 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch'],
    'no automatic trigger: the corpus is proved locally');
});

// The publisher's own fixture: a gate that proves a cone of one file, or fails.
function publishFixture(t, {gateFails = false, startChild = null} = {}) {
  const parent = scratch(t, 'local-corpus-publish-');
  const git = (cwd, args) => spawnGit(args, {cwd, encoding: 'utf8',
    env: gitProcessEnvironment()}).stdout.trim();
  const root = path.join(parent, 'repo');
  const remote = path.join(parent, 'remote.git');
  fs.mkdirSync(root);
  git(parent, ['init', '-q', '--bare', remote]);
  git(root, ['init', '-q', '-b', 'main']);
  for (const [key, value] of [['user.email', 'p@example.com'], ['user.name', 'P'],
    ['commit.gpgsign', 'false'], ['core.hooksPath', '.githooks']]) {
    git(root, ['config', key, value]);
  }
  fs.mkdirSync(path.join(root, '.githooks'));
  fs.writeFileSync(path.join(root, '.githooks', 'pre-push'), '#!/bin/sh\ncat >/dev/null\n' +
    (gateFails ? 'exit 1\n' : '') +
    'if [ -z "${LAGRANGE_PUSH_SKIP_TESTS:-}" ]; then\n  mkdir -p test-output\n' +
    '  printf \'{"sha":"%s","fullCorpus":false,"testPaths":["a.test.js"]}\\n\' ' +
    '"$(git rev-parse HEAD)" > test-output/proof-scope.json\nfi\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(root, '.gitignore'), 'test-output/\n');
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'one\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'initial']);
  git(root, ['remote', 'add', 'origin', remote]);
  // The first push carries the fixture's own gate; it must pass.
  spawnGit(['push', '-q', '-u', 'origin', 'main'], {cwd: root,
    env: {...gitProcessEnvironment(), LAGRANGE_PUSH_SKIP_TESTS: '1'}});
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'two\n');
  git(root, ['commit', '-qam', 'publish exact head']);
  fs.mkdirSync(path.join(root, 'data'));
  const stateDir = path.join(parent, 'state');
  const lines = [];
  const spawned = [];
  const cwds = [];
  const publish = (from = root) => publishExactHead(from, {}, {queryCi: false,
    localCorpusDir: stateDir,
    reservationDir: path.join(parent, 'controller-reservations'),
    write: (line) => lines.push(line),
    wholeCorpus: () => ['a.test.js', 'b.test.js'],
    spawnProcess: (command, args, options) => {
      spawned.push(args);
      cwds.push(options.cwd);
      return startChild ? startChild(args.at(-1)) : {pid: 777, unref: () => {}};
    }});
  return {root, head: git(root, ['rev-parse', 'HEAD']), remote, stateDir, lines, spawned,
    cwds, publish, git};
}

test('a publish says what the local corpus found, and supersedes only once on main', async (t) => {
  // A publish that fails leaves the proof of what is on main running.
  const failing = publishFixture(t, {gateFails: true});
  const onMain = fakeRunning(t, 'd'.repeat(40));
  writeState(failing.stateDir, {sha: 'd'.repeat(40), state: 'running', worker: WORKER,
    pid: onMain.child.pid, files: 9, startedAt: 2, log: '/l'});
  writeState(failing.stateDir, {sha: 'e'.repeat(40), state: 'running', pid: deadPid(),
    files: 3, startedAt: 1, log: '/l'});
  assert.throws(() => failing.publish());
  assert.equal(stateOf(failing.stateDir, 'd'.repeat(40)).state, 'running');
  assert.doesNotThrow(() => process.kill(onMain.child.pid, 0),
    'a publish that never reached main stops nothing');
  assert.match(failing.lines[0], /^publish: !!! the local corpus was LOST for e{40}: its process/u,
    'a run whose process is gone is said lost, first, not running');
  assert.deepEqual(failing.spawned, [], 'and nothing new starts');

  // A publish that reaches main supersedes it and says so, without auto-spawning
  // a detached full-corpus run (owner 3-tier policy 2026-12-04: nightly / explicit
  // --post-merge owns full-corpus runs).
  const passing = publishFixture(t);
  const replaced = fakeRunning(t, 'd'.repeat(40));
  writeState(passing.stateDir, {sha: 'd'.repeat(40), state: 'running', worker: WORKER,
    pid: replaced.child.pid, files: 9, startedAt: 2, log: '/l'});
  writeState(passing.stateDir, {sha: 'e'.repeat(40), state: 'red', files: 3, startedAt: 1,
    log: '/l/e.log'});
  flushCoverageBeforeKill(replaced.child.pid, 'SIGTERM');
  passing.publish();
  await replaced.exited;
  assert.match(passing.lines[0], /^publish: !!! the local corpus was RED for e{40}/u,
    'a red local corpus is the first thing a publish says');
  assert.ok(passing.lines.includes(`publish: local corpus ${'d'.repeat(40)}: superseded ` +
    `(superseded by ${passing.head}), a newer head on main`));
  assert.deepEqual(passing.spawned, [],
    'daytime publish never auto-spawns a background full-corpus run');
});

test('repeated daytime publishes never auto-spawn detached full-corpus runs', (t) => {
  const again = publishFixture(t);
  again.publish();
  again.publish();
  assert.deepEqual(again.spawned, [],
    'daytime publishes supersede stale runs without auto-spawning a local corpus');
});

test('startLocalCorpus runs from the main checkout, not a linked quest worktree', (t) => {
  // Quests publish from linked worktrees that are removed after landing; the
  // detached run must not live in one.
  const fixture = publishFixture(t);
  const quest = path.join(path.dirname(fixture.root), 'quest');
  fixture.git(fixture.root, ['worktree', 'add', '-q', '-b', 'quest', quest, 'HEAD']);
  const spawnedCwds = [];
  startLocalCorpus({
    root: fixture.root,
    stateDir: fixture.stateDir,
    head: fixture.head,
    files: ['b.test.js'],
    spawnProcess: (_exec, _args, options) => {
      spawnedCwds.push(options.cwd);
      return {pid: 777, unref: () => {}};
    },
  });
  assert.equal(spawnedCwds.length, 1);
  assert.equal(fs.realpathSync(spawnedCwds[0]), fs.realpathSync(fixture.root));
});

test('a process whose command line cannot be read is never taken for a local corpus', async (t) => {
  // A zombie answers a signal probe but has no command line left: unknown is
  // not ours, so its record is lost and nothing is signalled.
  if (!fs.existsSync('/proc/self/stat')) return;
  const holder = spawn('sh', ['-c', 'sleep 0 & echo $!; exec sleep 30'],
    {detached: true, stdio: ['ignore', 'pipe', 'ignore']});
  t.after(() => {
    try {
      process.kill(-holder.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  });
  const zombie = Number(await new Promise((resolve) =>
    holder.stdout.once('data', (chunk) => resolve(String(chunk).trim()))));
  const stateOfPid = () => {
    try {
      return fs.readFileSync(`/proc/${zombie}/stat`, 'utf8').split(') ')[1][0];
    } catch {
      return null;
    }
  };
  for (let poll = 0; poll < 100 && stateOfPid() !== 'Z'; poll += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(stateOfPid(), 'Z', 'the probe is a zombie');
  assert.doesNotThrow(() => process.kill(zombie, 0), 'which still answers a signal probe');
  const stateDir = path.join(scratch(t, 'local-corpus-zombie-'), 'state');
  writeState(stateDir, {sha: '5'.repeat(40), state: 'running', pid: zombie, startedAt: 0});
  reconcileLocalCorpus(stateDir);
  assert.equal(stateOf(stateDir, '5'.repeat(40)).state, 'lost');
});

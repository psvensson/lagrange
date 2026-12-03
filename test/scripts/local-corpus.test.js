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
import * as manifestRunner from '../../scripts/checks/acceptance-proof-manifest-runner.js';
import {
  SECTION_KIND, appendExecutionSection, executionReportProblems, fileResultRecord,
} from '../../scripts/test-execution-report.js';

const HEAD = 'a'.repeat(40);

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
function fakeRunning(t) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--',
    '--local-corpus'], {detached: true, stdio: 'ignore'});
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
  const plan = {kind: 'SELECTED', tests: corpus.slice(0, 3).map((file) => ({path: file}))};
  let ranCone = null;
  const status = runDecision(plan, {mode: PROOF_MODE.CHANGE_PROOF, reasons: []}, {
    head: () => HEAD,
    runCone: (tests) => {
      ranCone = tests;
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
  const {owed, files} = localCorpusPlan(process.cwd(), HEAD, {scopeFile});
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
  assert.deepEqual(stateOf(stateDir, HEAD), {sha: HEAD, state: 'running', pid: 4242,
    files: files.length, startedAt: 1234, log: path.join(stateDir, `${HEAD}.log`)});

  // A child that cannot start is recorded lost, never thrown after a publish.
  let onError = null;
  startLocalCorpus({root: '/main', stateDir, head: 'c'.repeat(40), files, env: {},
    spawnProcess: () => ({pid: undefined, unref: () => {}, on: (event, handler) => {
      if (event === 'error') onError = handler;
    }})});
  onError(new Error('spawn EAGAIN'));
  assert.deepEqual({state: stateOf(stateDir, 'c'.repeat(40)).state,
    reason: stateOf(stateDir, 'c'.repeat(40)).reason}, {state: 'lost', reason: 'spawn EAGAIN'});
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
  const running = fakeRunning(t);
  writeState(stateDir, {sha: '1'.repeat(40), state: 'running', pid: running.child.pid,
    startedAt: 3});
  // One whose process is gone, and one whose pid now belongs to a process that
  // is not a local corpus: neither is signalled, both are lost.
  writeState(stateDir, {sha: '2'.repeat(40), state: 'running', pid: deadPid(), startedAt: 2});
  writeState(stateDir, {sha: '3'.repeat(40), state: 'running', pid: process.pid, startedAt: 1});
  writeState(stateDir, {sha: '4'.repeat(40), state: 'green', pid: 1, startedAt: 0,
    receipt: 'corpus-full-v1'});

  // At the start of a publish nothing is signalled: it may never reach main.
  reconcileLocalCorpus(stateDir);
  assert.equal(stateOf(stateDir, '1'.repeat(40)).state, 'running');
  assert.doesNotThrow(() => process.kill(running.child.pid, 0), 'and nothing is stopped');
  assert.equal(stateOf(stateDir, '2'.repeat(40)).state, 'lost');
  assert.equal(stateOf(stateDir, '3'.repeat(40)).state, 'lost',
    'a pid reused by another process is never signalled');

  // The proof of the very commit being published again is not its own
  // successor: it keeps running.
  const same = fakeRunning(t);
  writeState(stateDir, {sha: HEAD, state: 'running', pid: same.child.pid, startedAt: 4});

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

test('the local corpus records the whole-corpus receipt only when green', (t) => {
  const stateDir = path.join(scratch(t, 'local-corpus-run-'), 'state');
  const run = ({gate = 0, record = 0, change = null} = {}) => {
    writeState(stateDir, {sha: HEAD, state: 'running', pid: 1, files: 5, startedAt: 1});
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

  const red = run({gate: 1});
  assert.equal(red.status, 1);
  assert.equal(red.calls.length, 1, 'a red run records nothing');
  assert.equal(red.state.state, 'red');

  const hot = run({gate: THERMAL_REFUSAL_STATUS});
  assert.equal(hot.calls.length, 1, 'a machine that stays hot records nothing');
  assert.deepEqual({state: hot.state.state, reason: hot.state.reason},
    {state: 'lost', reason: 'the machine stayed too hot to run it (thermal-headroom-exhausted)'},
    'the runner\'s refusal is lost, never red: no verdict was reached');

  const unrecorded = run({record: 1});
  assert.equal(unrecorded.status, 1, 'a refused proof receipt returns non-zero');
  assert.deepEqual({
    state: unrecorded.state.state,
    reason: unrecorded.state.reason,
    receipt: unrecorded.state.receipt,
  }, {
    state: 'red',
    reason: 'proof-receipt-not-recorded',
    receipt: 'refused',
  }, 'a refused receipt is red, never green, and names the failed recording');

  const superseded = run({change: {state: 'superseded', supersededBy: 'b'.repeat(40)}});
  assert.equal(superseded.calls.length, 1, 'a superseded run records nothing');
  assert.equal(superseded.state.state, 'superseded', 'and keeps the newer head\'s word');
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
      spawnProcess: () => ({pid: 4242, unref: () => {}})});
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

// A fake run of the exact corpus script - a one-file list, this node, and an
// npm that only stands in for the convergence probes - shows the runner's own
// thermal gate line before its batch: the corpus is covered with no spawn of
// its own.
test('the local corpus script is gated by its runner', (t) => {
  const stateDir = path.join(scratch(t, 'local-corpus-gated-'), 'state');
  writeState(stateDir, {sha: HEAD, state: 'running', pid: 1, files: 1, startedAt: 1});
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
    LAGRANGE_PLACEMENT: 'local'};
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
    write: (line) => lines.push(line),
    wholeCorpus: () => ['a.test.js', 'b.test.js'],
    spawnProcess: (command, args, options) => {
      spawned.push(args);
      cwds.push(options.cwd);
      return startChild ? startChild() : {pid: 777, unref: () => {}};
    }});
  return {root, head: git(root, ['rev-parse', 'HEAD']), remote, stateDir, lines, spawned,
    cwds, publish, git};
}

test('a publish says what the local corpus found, and supersedes only once on main', async (t) => {
  // A publish that fails leaves the proof of what is on main running.
  const failing = publishFixture(t, {gateFails: true});
  const onMain = fakeRunning(t);
  writeState(failing.stateDir, {sha: 'd'.repeat(40), state: 'running', pid: onMain.child.pid,
    files: 9, startedAt: 2, log: '/l'});
  writeState(failing.stateDir, {sha: 'e'.repeat(40), state: 'running', pid: deadPid(),
    files: 3, startedAt: 1, log: '/l'});
  assert.throws(() => failing.publish());
  assert.equal(stateOf(failing.stateDir, 'd'.repeat(40)).state, 'running');
  assert.doesNotThrow(() => process.kill(onMain.child.pid, 0),
    'a publish that never reached main stops nothing');
  assert.match(failing.lines[0], /^publish: !!! the local corpus was LOST for e{40}: its process/u,
    'a run whose process is gone is said lost, first, not running');
  assert.deepEqual(failing.spawned, [], 'and nothing new starts');

  // A publish that reaches main supersedes it, says so, and starts the rest.
  const passing = publishFixture(t);
  const replaced = fakeRunning(t);
  writeState(passing.stateDir, {sha: 'd'.repeat(40), state: 'running', pid: replaced.child.pid,
    files: 9, startedAt: 2, log: '/l'});
  writeState(passing.stateDir, {sha: 'e'.repeat(40), state: 'red', files: 3, startedAt: 1,
    log: '/l/e.log'});
  flushCoverageBeforeKill(replaced.child.pid, 'SIGTERM');
  passing.publish();
  await replaced.exited;
  assert.match(passing.lines[0], /^publish: !!! the local corpus was RED for e{40}/u,
    'a red local corpus is the first thing a publish says');
  assert.ok(passing.lines.includes(`publish: local corpus ${'d'.repeat(40)}: superseded ` +
    `(superseded by ${passing.head}), a newer head on main`));
  assert.deepEqual(passing.spawned.map((args) => args.slice(1)),
    [['--local-corpus', passing.head]], 'the rest of the corpus starts for the pushed commit');
  assert.equal(fs.readFileSync(path.join(passing.stateDir, `${passing.head}.files`), 'utf8'),
    'b.test.js\n', 'without the file the cone proved');
});

test('publishing the same head again starts no second run beside the first', (t) => {
  // A publish that died after its push, run once more: the head is already on
  // main, the push does nothing, and the run the first publish started goes on.
  const again = publishFixture(t, {startChild: () => fakeRunning(t).child});
  again.publish();
  assert.equal(again.spawned.length, 1);
  again.publish();
  assert.equal(again.spawned.length, 1, 'one run for one commit');
  assert.ok(again.lines.includes(
    'publish: local corpus not started: already running for this commit'), again.lines.join('\n'));
  assert.equal(stateOf(again.stateDir, again.head).state, 'running');

  // A green one covers it as well; an unrecorded or lost one is owed again.
  writeState(again.stateDir, {...stateOf(again.stateDir, again.head), state: 'green',
    receipt: 'corpus-full-v1'});
  again.publish();
  assert.equal(again.spawned.length, 1, 'a proved commit is not proved twice');
  writeState(again.stateDir, {...stateOf(again.stateDir, again.head), state: 'red',
    reason: 'proof-receipt-not-recorded', receipt: 'refused'});
  again.publish();
  assert.equal(again.spawned.length, 2, 'an unrecorded run does not cover the commit');
  writeState(again.stateDir, {...stateOf(again.stateDir, again.head), state: 'lost'});
  again.publish();
  assert.equal(again.spawned.length, 3, 'a lost run is started again');
});

test('the local corpus runs from the main checkout, not the worktree that published', (t) => {
  // Quests publish from linked worktrees that are removed after landing; the
  // detached run must not live in one.
  const fixture = publishFixture(t);
  const quest = path.join(path.dirname(fixture.root), 'quest');
  fixture.git(fixture.root, ['worktree', 'add', '-q', '-b', 'quest', quest, 'HEAD']);
  fs.symlinkSync(path.join(fixture.root, 'data'), path.join(quest, 'data'));
  fixture.publish(quest);
  assert.equal(fixture.spawned.length, 1, fixture.lines.join('\n'));
  assert.equal(fs.realpathSync(fixture.cwds[0]), fs.realpathSync(fixture.root));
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

test('two-attempt exact-candidate publication retry reuses completed obligations, unions focused-contracts into local-corpus plan, and measures reduced invocations', (t) => {
  assert.equal(typeof manifestRunner.retainPublicationDiagnostics, 'function');
  const dir = scratch(t, 'publish-retry-savings-');
  const root = path.join(dir, 'repo');
  const remote = path.join(dir, 'remote.git');
  const env = gitProcessEnvironment();
  const git = (cwd, ...args) => {
    const res = spawnGit(args, {cwd, encoding: 'utf8', env});
    if (res.status !== 0) throw new Error(res.stderr || res.stdout);
    return res.stdout.trim();
  };
  fs.mkdirSync(root, {recursive: true});
  git(dir, 'init', '--bare', '--quiet', remote);
  git(root, 'init', '--quiet');
  git(root, 'config', 'user.email', 'retry@example.invalid');
  git(root, 'config', 'user.name', 'Retry Fixture');
  git(root, 'remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(root, '.gitignore'), 'test-output/\nnode_modules/\ndata/\ntools/\n');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"name":"retry","lockfileVersion":3}\n');
  fs.mkdirSync(path.join(root, 'node_modules'), {recursive: true});
  fs.mkdirSync(path.join(root, 'data'), {recursive: true});
  fs.mkdirSync(path.join(root, 'tools'), {recursive: true});
  const counterFile = path.join(dir, 'counts.ndjson');
  const failFlagFile = path.join(dir, 'fail-once.flag');
  fs.writeFileSync(failFlagFile, '1');
  const manifestData = {
    schemaVersion: 1,
    id: 'project-hardening-proof-postpush',
    environment: {inherit: true, set: {FORCE_COLOR: '0'}},
    commands: [
      {
        id: 'focused-contracts',
        executable: process.execPath,
        argv: ['-e', `require('fs').appendFileSync(${JSON.stringify(counterFile)}, 'focused\\n');`],
        timeoutMs: 10000,
        acceptableExitCodes: [0],
        requiredArtifact: {mode: 'captured-output', path: 'test-output/acceptance/focused.json'},
      },
      {
        id: 'static-analysis',
        executable: process.execPath,
        argv: ['-e', `require('fs').appendFileSync(${JSON.stringify(counterFile)}, 'static\\n');`],
        timeoutMs: 10000,
        acceptableExitCodes: [0],
        requiredArtifact: {mode: 'captured-output', path: 'test-output/acceptance/static.json'},
      },
      {
        id: 'change-proof',
        executable: process.execPath,
        argv: ['-e', `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(counterFile)}, 'change\\n'); if (fs.existsSync(${JSON.stringify(failFlagFile)})) { fs.unlinkSync(${JSON.stringify(failFlagFile)}); process.exit(1); }`],
        timeoutMs: 10000,
        acceptableExitCodes: [0],
        requiredArtifact: {mode: 'captured-output', path: 'test-output/acceptance/change.json'},
      },
    ],
  };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifestData, null, 2));
  fs.mkdirSync(path.join(root, '.githooks'), {recursive: true});
  const runnerPath = path.resolve('scripts/run-project-hardening-acceptance.js');
  const hook = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'read -r _local_ref local_sha _remote_ref remote_sha',
    'export LAGRANGE_CHECK_BASE="$remote_sha"',
    'export LAGRANGE_RETRY_FAILED_ONCE=1',
    `"${process.execPath}" "${runnerPath}" --manifest manifest.json`,
  ].join('\n');
  fs.writeFileSync(path.join(root, '.githooks', 'pre-push'), `${hook}\n`, {mode: 0o755});
  git(root, 'add', '.gitignore', 'package-lock.json', 'manifest.json', '.githooks/pre-push');
  git(root, 'commit', '--quiet', '-m', 'base');
  git(root, 'branch', '-M', 'main');
  git(root, 'push', '--quiet', '-u', 'origin', 'main');
  fs.writeFileSync(path.join(root, 'feature.txt'), 'v1\n');
  git(root, 'add', 'feature.txt');
  git(root, 'commit', '--quiet', '-m', 'candidate change');
  const head = git(root, 'rev-parse', 'HEAD');

  assert.throws(() => publishExactHead(root, {}, {queryCi: false, localCorpusDir: path.join(dir, 'lc')}));
  const afterAttempt1 = fs.readFileSync(counterFile, 'utf8').trim().split('\n');
  assert.deepEqual(afterAttempt1, ['focused', 'static', 'change'],
    'attempt 1 runs all 3 manifest commands');

  publishExactHead(root, {}, {queryCi: false, localCorpusDir: path.join(dir, 'lc')});
  const totalInvocations = fs.readFileSync(counterFile, 'utf8').trim().split('\n');
  const attempt2Invocations = totalInvocations.slice(afterAttempt1.length);
  assert.deepEqual(attempt2Invocations, ['change'],
    'attempt 2 reuses focused-contracts and static-analysis (3 -> 1 commands)');
  assert.equal(fs.existsSync(path.join(root, 'test-output/push-gate', head)), false,
    'successful retry cleans up retained diagnostics for the published sha');

  // Verify localCorpusPlan omits unioned focused-contracts + cone testPaths.
  const focusedFile = 'test/release/release-pipeline-proof-reuse.test.js';
  const coneFile = 'test/scripts/push-gate-change-proof.test.js';
  const scopeDir = scratch(t, 'local-corpus-union-');
  writeProofScope({
    head,
    fullCorpus: false,
    plan: {tests: [{path: focusedFile}, {path: coneFile}]},
    scopeRoot: scopeDir,
  });
  const scopeFile = path.join(scopeDir, 'test-output', 'proof-scope.json');
  const plan = localCorpusPlan(process.cwd(), head, {scopeFile});
  assert.equal(plan.owed, LOCAL_CORPUS_OWED.REST);
  assert.equal(plan.files.includes(focusedFile), false,
    'localCorpusPlan must not repeat focused-contracts file recorded in unioned proof-scope');
  assert.equal(plan.files.includes(coneFile), false,
    'localCorpusPlan must not repeat cone file recorded in proof-scope');
});

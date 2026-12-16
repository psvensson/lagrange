import {execFileSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {IMPORT_GRAPH_PATH} from '../../scripts/checks/impact-proof-cone-constants.js';
import {MOVIELENS_DATA_RELATIVE_PATH} from '../../scripts/checks/change-selection-constants.js';
import {reportedGateRun} from '../../scripts/checks/push-gate-change-proof.js';
import {runPlacedTestFiles} from '../../scripts/lab/probe.js';
import {PLACEMENT_EXECUTION_REPORT_PREFIX, relayOutcomeExecutionReport} from
  '../../scripts/lab/placement-execution-report-relay.js';
import {buildExecutionReport, executionReportProblems, fileResultRecord, readExecutionRuns} from
  '../../scripts/test-execution-report.js';

const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const checkout = {head: sha, tree, clean: true};
const envelope = {host: 'lab', node: 'v22.23.2', lockInstalledDigest: 'c'.repeat(64),
  inputs: {[IMPORT_GRAPH_PATH]: 'd'.repeat(64), [MOVIELENS_DATA_RELATIVE_PATH]: 'e'.repeat(64)},
  env: {TAP_TIMEOUT: null, TAP_TIMEOUT_FLOOR: null, LAGRANGE_TEST_MACHINE_FACTOR: '2',
    LAGRANGE_TEST_MAX_OLD_SPACE_MB: null, NODE_OPTIONS: null, CI: null, GITHUB_ACTIONS: null}};
const eligible = {name: 'lab', speed: 1, cores: 4, avoid: []};
const planCosts = (files) => files.map((file) => ({file, ms: 30000, jobs: 1, lane: 'ordinary'}));
function deps(options) {
  return {env: {}, planCosts, commitAt: () => sha, checkBase: () => null,
    discover: async () => ({machines: [eligible]}), write() {}, ...options};
}
const success = (files) => ({status: 0,
  log: files.map((file) => `ok ${file} (1 assertions, 3ms)`).join('\n')});
const planned = Array.from({length: 320}, (_, i) => `test/case-${i}.test.js`);

test('a fast machine takes queued batches without duplicate claims or sensitive files', async () => {
  const local = [];
  const remote = [];
  const sensitive = 'test/scripts/proof-authority.test.js';
  let release;
  const slow = new Promise((resolve) => {
    release = resolve;
  });
  const result = await runPlacedTestFiles([...planned, sensitive], deps({
    async runLocal(files) {
      local.push(...files);
      await slow;
      return 0;
    },
    runRemote({files}) {
      assert.ok(files.length <= 48);
      remote.push(...files);
      if (remote.length > 200) release();
      return {done: Promise.resolve(success(files))};
    },
  }));
  assert.equal(result, 0);
  assert.ok(remote.length > 200);
  assert.ok(local.includes(sensitive));
  assert.deepEqual([...local, ...remote].sort(), [...planned, sensitive].sort());
});

test('one overheated worker is retired and only its unfinished files move', async () => {
  const calls = [];
  const local = [];
  const result = await runPlacedTestFiles(planned, deps({
    runLocal(files) {
      local.push(...files);
      return 0;
    },
    runRemote({files}) {
      calls.push(files);
      return {done: Promise.resolve({status: 75,
        log: success(files.slice(0, 5)).log + '\nthermal: thermal-headroom-exhausted - CPU package 87C >= 85C abort'})};
    },
  }));
  assert.equal(result, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual([...local, ...calls[0].slice(0, 5)].sort(), [...planned].sort());
});

const [first, second] = planned;
const pass = (file) => fileResultRecord({file, ok: true, assertions: 2});
function interrupted(t, {status = 75, suffix = '', cpu = true} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thermal-proof-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const destination = path.join(root, 'sections');
  const start = {kind: 'start', runId: 'original', checkout, envelope, planned: [first, second]};
  const file = {kind: 'file', runId: start.runId, result: pass(first)};
  const frames = [start, file].map((item) =>
    PLACEMENT_EXECUTION_REPORT_PREFIX + JSON.stringify(item));
  const stop = cpu ? 'thermal: thermal-headroom-exhausted - CPU package 87C >= 85C abort' : '';
  relayOutcomeExecutionReport({status, log: [...frames, stop, suffix].join('\n')},
    destination, start.planned);
  const runs = readExecutionRuns(destination);
  runs.push({runId: 'replacement', checkout: {...checkout}, planned: [second],
    envelope: {...envelope, host: 'controller'}, complete: true, exitStatus: 0,
    settled: [pass(second)], results: [pass(second)]});
  return buildExecutionReport({candidate: {sha, tree, clean: true},
    producer: {kind: 'push-gate-predecessor', id: 'thermal'}, commands: [{label: 'run', exitStatus: 0}],
    planned: start.planned, runs});
}

const problems = (report) => executionReportProblems(report, {sha, tree,
  allowPlacement: true, requiredFiles: [first, second]}).problems;

test('only a typed interrupted run with exact remaining coverage is admitted', (t) => {
  const report = interrupted(t);
  assert.deepEqual(problems(report), []);
  assert.ok(executionReportProblems(report, {sha, tree}).problems.length, 'default deny');
  assert.ok(problems({...report, producer: {kind: 'release', id: 'release'}}).length);
  assert.equal(report.runs[0].complete, false, 'no invented end');
  assert.equal(report.runs[0].settled.length, 1);
  for (const options of [{status: 1}, {cpu: false},
    {suffix: PLACEMENT_EXECUTION_REPORT_PREFIX + '{'}]) {
    assert.ok(problems(interrupted(t, options)).length);
  }
  for (const alter of [
    ([a]) => {
      a.checkout.head = 'e'.repeat(40);
    },
    ([a]) => {
      a.envelope.node = 'other';
    },
    ([a]) => {
      a.settled[0].ok = false;
    },
    ([a]) => {
      a.thermalStop.binding = 'bad';
    },
    (runs) => runs.reverse(),
    ([, b]) => {
      b.settled.push({...pass(first), ok: false});
    },
    ([a]) => {
      a.thermalStop.kind = 'other';
    },
    ([a]) => {
      a.thermalStop.runId = 'other';
    },
    ([, b]) => {
      b.envelope.node = 'v20.0.0';
    },
    ([, b]) => {
      b.envelope.env = 'bad';
    },
    ([, b]) => {
      b.envelope.env.NODE_OPTIONS = '--expose-gc';
    },
    ([, b]) => {
      b.envelope.env.TAP_TIMEOUT = '120';
    },
    ([, b]) => {
      b.settled[0].ok = false;
    },
    ([, b]) => {
      b.results = [];
    },
    ([, b]) => {
      b.checkout.clean = false;
    },
    ([, b]) => {
      b.checkout.tree = 'e'.repeat(40);
    },
    ([, b]) => {
      b.envelope.inputs = {};
    },
    ([, b]) => {
      b.results.push(pass(first));
    },
    ([, b]) => {
      b.results[0].ok = false;
    },
    ([, b]) => {
      b.exitStatus = 1;
    },
  ]) {
    const changed = structuredClone(report);
    alter(changed.runs);
    assert.ok(problems(changed).length > 0, String(alter));
  }
});

test('a started worker cannot pass through an uncertain wrapper exit', async () => {
  for (const [status, suffix] of [[137, ''], [1, 'thermal: thermal-headroom-exhausted - CPU'],
    [75, 'thermal: thermal-headroom-exhausted - worker PID namespace unavailable'],
    [255, ''], [null, '']]) {
    const result = await runPlacedTestFiles(planned, deps({
      runLocal: () => 0,
      runRemote({files}) {
        return {done: Promise.resolve({status, log: success(files).log + '\n' + suffix})};
      },
    }));
    assert.notEqual(result, 0);
  }
});

test('a refused controller never restarts to cover queued work', async () => {
  let starts = 0;
  const result = await runPlacedTestFiles(planned, deps({
    runLocal(files) {
      assert.ok(files.length <= 48);
      starts += 1;
      return 75;
    },
    runRemote() {
      return {done: Promise.resolve({status: 75,
        log: 'thermal: thermal-headroom-exhausted - CPU package 87C >= 85C abort'})};
    },
  }));
  assert.equal(result, 75);
  assert.equal(starts, 1);
});

test('automatic placement relays the stopped lane before replacing the missing files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-proof-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const destination = path.join(root, 'sections');
  const files = planned.slice(0, 40);
  let count = 0;
  let missing;
  const result = await runPlacedTestFiles(files, deps({
    env: {LAGRANGE_EXECUTION_REPORT: destination},
    runLocal(group) {
      const runId = 'local-' + ++count;
      const records = group.map(pass);
      const local = {...envelope, host: 'controller',
        env: {...envelope.env, LAGRANGE_TEST_MACHINE_FACTOR: null}};
      for (const section of [{kind: 'start', checkout, envelope: local, planned: group},
        ...records.map((item) => ({kind: 'file', result: item})),
        {kind: 'end', results: records, exitStatus: 0}]) {
        fs.appendFileSync(destination, JSON.stringify({...section, runId}) + '\n');
      }
      return 0;
    },
    runRemote({files: group}) {
      const lane = group.slice(0, -1);
      missing = group.slice(1);
      const frames = [{kind: 'start', checkout, envelope, planned: lane},
        {kind: 'file', result: pass(group[0])}];
      return {done: Promise.resolve({status: 75, log: [
        success(group.slice(0, 1)).log,
        'thermal: thermal-headroom-exhausted - CPU package 86C >= 85C abort',
        ...frames.map((section) => PLACEMENT_EXECUTION_REPORT_PREFIX +
          JSON.stringify({...section, runId: 'stopped'})),
      ].join('\n')})};
    },
  }));
  assert.equal(result, 0);
  const runs = readExecutionRuns(destination);
  assert.equal(JSON.parse(fs.readFileSync(destination, 'utf8').split('\n')[0]).placed, true);
  assert.deepEqual(runs.at(-1).planned, missing);
  const report = buildExecutionReport({candidate: {sha, tree, clean: true},
    producer: {kind: 'push-gate', id: 'relay'}, commands: [{label: 'run', exitStatus: 0}],
    planned: files, runs});
  assert.deepEqual(problems(report), []);
});

test('fresh gate refuses lost evidence and incompatible replacements', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cone-thermal-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
  git('init', '-q');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org',
    'commit', '-qm', 'test', '--allow-empty');
  const current = {head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'),
    clean: true};
  const plan = {tests: [{path: first}, {path: second}]};
  const inputs = {reportRoot: root, checkoutRoot: root, fullCorpus: false, plan, sha: current.head};
  function gate(mode) {
    return reportedGateRun(inputs, (planEnv) => {
      const file = planEnv.LAGRANGE_EXECUTION_REPORT;
      fs.appendFileSync(file, JSON.stringify({kind: 'gate', placed: true}) + '\n');
      if (mode === 'missing') return 0;
      const start = {kind: 'start', runId: 'original', checkout: current, envelope,
        planned: [first, second]};
      const frames = [start, {kind: 'file', runId: start.runId, result: pass(first)}];
      const log = frames.map((item) => PLACEMENT_EXECUTION_REPORT_PREFIX +
        JSON.stringify(item)).join('\n') + '\nthermal: thermal-headroom-exhausted - ' +
        'CPU package 87C >= 85C abort';
      relayOutcomeExecutionReport({status: mode === 'wrong-status' ? 1 : 75, log},
        file, start.planned);
      const next = {...envelope, node: mode === 'different' ? 'v20.0.0' : envelope.node};
      for (const section of [{...start, envelope: next, planned: [second]},
        {kind: 'file', result: pass(second)}, {kind: 'end', results: [pass(second)], exitStatus: 0}]) {
        fs.appendFileSync(file, JSON.stringify({...section, runId: 'next'}) + '\n');
      }
      return 0;
    });
  }
  assert.equal(gate('ok'), 0);
  for (const mode of ['missing', 'wrong-status', 'different']) assert.equal(gate(mode), 1);
});

test('cancellation while a spare starts aborts the new handle', async () => {
  const signals = new EventEmitter();
  let stopped = 0;
  let exit;
  const result = await runPlacedTestFiles(planned.slice(0, 6), deps({
    signals, exit: (status) => {
      exit = status;
    },
    planCosts: (files) => planCosts(files).map((cost) => ({...cost, ms: 60000})),
    discover: async () => ({machines: [eligible, {...eligible, name: 'spare', speed: 4}]}),
    runLocal: () => 0,
    async runRemote({machine}) {
      if (machine.name === eligible.name) return {done: Promise.resolve({status: 98, log: ''})};
      signals.emit('SIGTERM');
      return {done: new Promise(() => {}), abort: () => {
        stopped += 1;
      }};
    },
  }));
  assert.equal(exit, 130);
  assert.equal(result, 130);
  assert.equal(stopped, 1);
});

// The real pre-push hook, with every stage that reads content stubbed, proves
// its control flow behaviourally (proof-authority-integrity): outside an exact
// checkout it hands exactly the pushed commit to the materializer with the
// ref lines and runs no content stage itself; the materializer's status is
// the hook's status; a deletion-only push proves nothing; a manual
// invocation gates HEAD; an annotated tag peels to its commit; and inside a
// checkout the hook refuses a HEAD that is not the pushed commit before any
// content stage runs. A textual witness of the hook cannot see any of this.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';
import {gitProcessEnvironment} from
  '../../scripts/checks/git-process-environment.js';
import {execGit} from '../../scripts/checks/git-invocation.js';

const root = process.cwd();
const UTF8 = 'utf8';
const HOOK = '.githooks/pre-push';
const MATERIALIZER = 'scripts/checks/push-gate-corpus-worktree.js';
const BENCHMARK_FRESHNESS_SCRIPT =
  'scripts/checks/check-pushed-benchmark-freshness.js';
const RESEARCH_ARCHIVE_SCRIPT =
  'scripts/checks/validate-research-archive-push.js';
const STUBBED_SCRIPTS = Object.freeze([
  'scripts/check-circular-dependencies.js',
  'scripts/check-unused-exports.js',
  'scripts/checks/wait-for-thermal-headroom.js',
]);
const ZERO_SHA = '0'.repeat(40);
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-push-flow-'));
const repo = path.join(workspace, 'repo');
const stubBin = path.join(workspace, 'bin');
const calls = path.join(workspace, 'calls.ndjson');
process.on('exit', () => {
  fs.rmSync(workspace, {recursive: true, force: true});
});

function write(relative, contents, mode = 0o644) {
  const absolute = path.join(repo, relative);
  fs.mkdirSync(path.dirname(absolute), {recursive: true});
  fs.writeFileSync(absolute, contents, {encoding: UTF8, mode});
}

function git(args) {
  return execGit(args,
    {cwd: repo, encoding: UTF8, stdio: 'pipe', env: gitProcessEnvironment()}).trim();
}

// Every stub records its name, argv and stdin as one line, then exits with
// the status the test asked for (through PRE_PUSH_FLOW_STATUS_<NAME>).
const recorderSource = (name) =>
  'import fs from \'node:fs\';\n' +
  'const input = fs.readFileSync(0, \'utf8\');\n' +
  'fs.appendFileSync(process.env.PRE_PUSH_FLOW_CALLS, JSON.stringify({\n' +
  `  name: ${JSON.stringify(name)}, argv: process.argv.slice(2), input,\n` +
  '  env: {injections: process.env.LAGRANGE_WORKSPACE_INJECTIONS || null,\n' +
  '    checkBase: process.env.LAGRANGE_CHECK_BASE || null,\n' +
  '    pushedRef: process.env.LAGRANGE_GATE_PUSHED_REF || null}}) + \'\\n\');\n' +
  'process.exit(Number(process.env[\'PRE_PUSH_FLOW_STATUS_\' + ' +
  `${JSON.stringify(name.toUpperCase())}] || 0));\n`;

function buildFixture() {
  fs.mkdirSync(stubBin, {recursive: true});
  write(HOOK, fs.readFileSync(path.join(root, HOOK), UTF8), 0o755);
  write(MATERIALIZER, recorderSource('materializer'));
  write(BENCHMARK_FRESHNESS_SCRIPT, 'process.exit(0);\n');
  write(RESEARCH_ARCHIVE_SCRIPT,
    'process.exit(Number(process.env.PRE_PUSH_FLOW_RESEARCH_ARCHIVE_STATUS ?? 2));\n');
  for (const script of STUBBED_SCRIPTS) write(script, recorderSource('script'));
  write('package.json', '{"name": "pre-push-flow-fixture", "type": "module"}\n');
  write('README.md', 'fixture\n');
  // A JavaScript file inside the lint pathspec, changed by the second commit,
  // so the pushed range is non-empty and the lint stage actually invokes the
  // linter rather than passing xargs an empty list. It sits directly under
  // src/, which the pathspec reached only once it gained :(glob) magic.
  write('src/sample.js', 'export const sample = 1;\n');
  // Never touched again: the range must exclude it, and the whole-tree
  // fallback must include it.
  write('src/deep/untouched.js', 'export const untouched = 1;\n');
  // npm, npx and gh on PATH record their argv (as JSON, so quotes in the gh
  // query survive) and succeed; gh reports that CI is unavailable.
  for (const name of ['npm', 'npx', 'gh']) {
    const stub = path.join(stubBin, name);
    fs.writeFileSync(stub,
      `#!${process.execPath}\n` +
      'const fs = require(\'node:fs\');\n' +
      'fs.appendFileSync(process.env.PRE_PUSH_FLOW_CALLS, JSON.stringify({\n' +
      `  name: ${JSON.stringify(name)}, argv: process.argv.slice(2)}) + '\\n');\n` +
      (name === 'gh' ?
        // gh answers the red-main guard only when a test asks it to.
        // The red-main guard asks for the newest runs, then for the jobs of
        // each run: PRE_PUSH_FLOW_GH_RUNS lists "<id> <headSha>" lines and
        // PRE_PUSH_FLOW_GH_GATE_<id> answers "<status> <conclusion>".
        'const [verb, action, runId] = process.argv.slice(2);\n' +
        'if (verb === \'run\' && action === \'list\' &&\n' +
        '    process.env.PRE_PUSH_FLOW_GH_RUNS !== undefined) {\n' +
        '  console.log(process.env.PRE_PUSH_FLOW_GH_RUNS); process.exit(0);\n}\n' +
        'if (verb === \'run\' && action === \'view\' &&\n' +
        '    process.env[\'PRE_PUSH_FLOW_GH_GATE_\' + runId]) {\n' +
        '  console.log(process.env[\'PRE_PUSH_FLOW_GH_GATE_\' + runId]);\n' +
        '  process.exit(0);\n}\n' +
        'if (process.env.PRE_PUSH_FLOW_GH_SAYS) {\n' +
        '  console.log(process.env.PRE_PUSH_FLOW_GH_SAYS); process.exit(0);\n}\n' +
        'process.exit(1);\n' :
        'process.exit(0);\n'), {mode: 0o755});
  }
  git(['init', '--quiet']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'fixture']);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  write('README.md', 'fixture two\n');
  write('src/sample.js', 'export const sample = 2;\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'second']);
  const second = git(['rev-parse', 'HEAD']);
  // A third commit that changes the lint contract itself, so a range ending
  // here must abandon the range and lint every tracked file.
  write('package.json',
    '{"name": "pre-push-flow-fixture", "type": "module", "version": "2"}\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'lint contract']);
  git(['tag', '-a', 'v-fixture', '-m', 'annotated']);
  // A remote whose main is the FIRST commit: the fast path asks whether the
  // pushed ref's commit is already on origin/main, so this fixture can show
  // both answers - a receipt over `base` is proven there, while the tag over
  // HEAD is not (which is what the tag test above relies on).
  const remote = path.join(workspace, 'remote.git');
  git(['init', '--bare', '--quiet', remote]);
  git(['remote', 'add', 'origin', remote]);
  git(['push', '--quiet', 'origin', `${base}:refs/heads/main`]);
  git(['tag', '-a', 'receipt-fixture', '-m', 'receipt', base]);
  return {base, second, head: git(['rev-parse', 'HEAD']),
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
    receiptTagObject: git(['rev-parse', 'receipt-fixture']),
    tagObject: git(['rev-parse', 'v-fixture'])};
}

const shas = buildFixture();

function runHook(refLines, extraEnv = {}, at = null) {
  fs.writeFileSync(calls, '', UTF8);
  if (at) git(['checkout', '--quiet', '--detach', at]);
  const env = {
    ...gitProcessEnvironment(),
    PATH: `${stubBin}${path.delimiter}${path.dirname(process.execPath)}` +
      `${path.delimiter}/usr/bin${path.delimiter}/bin`,
    PRE_PUSH_FLOW_CALLS: calls,
    ...extraEnv,
  };
  delete env.LAGRANGE_WORKSPACE_INJECTIONS;
  delete env.LAGRANGE_GATE_PUSHED_SHA;
  delete env.LAGRANGE_GATE_RED_MAIN_CHECKED;
  delete env.LAGRANGE_PUSH_SKIP_TESTS;
  delete env.LAGRANGE_PUSH_PROVE_BRANCH;
  Object.assign(env, extraEnv);
  const result = spawnSync('bash', [HOOK],
    {cwd: repo, encoding: UTF8, input: refLines, env});
  if (at) git(['checkout', '--quiet', shas.branch]);
  const recorded = fs.readFileSync(calls, UTF8).split('\n').filter(Boolean)
    .map((line) => JSON.parse(line));
  return {status: result.status, output: `${result.stdout}${result.stderr}`,
    recorded};
}

function materializerCalls(recorded) {
  return recorded.filter((entry) => entry.name === 'materializer');
}

function contentStageCalls(recorded) {
  return recorded.filter((entry) => entry.name !== 'materializer' &&
    entry.name !== 'gh');
}

test('ordinary non-main branch pushes are preservation fast paths', () => {
  const refLine =
    `refs/heads/feature ${shas.head} refs/heads/feature ${ZERO_SHA}\n`;
  const run = runHook(refLine);
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(materializerCalls(run.recorded), [],
    'preservation does not materialize or prove the tree');
  assert.deepEqual(contentStageCalls(run.recorded), [],
    'preservation does not run static or behavioral gates');
  assert.match(run.output, /non-main branch preservation push/u);
  assert.match(run.output, /NOT merge, Quest-land, release, or publication approval/u);
});

test('a non-main branch can explicitly request the full local proof', () => {
  const refLine =
    `refs/heads/feature ${shas.head} refs/heads/feature ${ZERO_SHA}\n`;
  const run = runHook(refLine, {LAGRANGE_PUSH_PROVE_BRANCH: '1'});
  assert.equal(run.status, 0, run.output);
  const [call] = materializerCalls(run.recorded);
  assert.ok(call, 'the explicit proof request materializes the pushed commit');
  assert.equal(call.argv[1], shas.head);
});

test('the hook hands the pushed commit to the materializer and runs no content stage itself', () => {
  const refLine = `refs/heads/main ${shas.head} refs/heads/main ${shas.base}\n`;
  const run = runHook(refLine);
  assert.equal(run.status, 0, run.output);
  const [call, ...more] = materializerCalls(run.recorded);
  assert.ok(call, 'the materializer is invoked');
  assert.deepEqual(more, [], 'exactly once');
  assert.deepEqual(call.argv.slice(0, 2), ['--gate', shas.head],
    'with exactly the pushed commit');
  assert.equal(call.argv[2], '--ref-lines');
  assert.equal(call.env.pushedRef, 'refs/heads/main');
  assert.deepEqual(contentStageCalls(run.recorded), [],
    'no unused-files, lint, ratchet, cycle or export stage ran in the ' +
    'working tree');
  assert.match(run.output, /materialize-pushed-tree/u);
});

test('a mixed main plus side-branch push cannot use preservation fast path', () => {
  const run = runHook(
    `refs/heads/main ${shas.head} refs/heads/main ${shas.base}\n` +
    `refs/heads/topic ${shas.head} refs/heads/topic ${ZERO_SHA}\n`);
  assert.equal(run.status, 0, run.output);
  assert.equal(materializerCalls(run.recorded).length, 1,
    'main in the push keeps the full proof boundary');
  assert.doesNotMatch(run.output, /non-main branch preservation push/u);
});

// The three things the lint stage decides: what reaches eslint, what the
// range excludes, and when the range is abandoned. A stage that silently
// linted nothing would pass a test that only asserted the first.
function lintedPaths(run) {
  const lint = run.recorded.filter((entry) => entry.name === 'npx');
  assert.ok(lint.length > 0, `eslint is invoked: ${run.output}`);
  return lint.flatMap((call) => call.argv);
}

const LINT_ENV = Object.freeze({
  LAGRANGE_WORKSPACE_INJECTIONS: 'node_modules,data',
  LAGRANGE_GATE_RED_MAIN_CHECKED: '1',
  LAGRANGE_PUSH_SKIP_TESTS: '1',
});

test('the corpus ratchet receives the pushed base before any test stage', () => {
  const run = runHook(
    `refs/heads/main ${shas.second} refs/heads/main ${shas.base}\n`,
    {...LINT_ENV, LAGRANGE_GATE_PUSHED_SHA: shas.second,
      LAGRANGE_CHECK_BASE: 'HEAD'}, shas.second);
  assert.equal(run.status, 0, run.output);
  const corpus = materializerCalls(run.recorded)
    .find((call) => call.argv.includes('--integration-prerequisites'));
  assert.ok(corpus, 'the exact checkout reaches the corpus ratchets');
  assert.equal(corpus.env.checkBase, shas.base,
    'ambient HEAD must not hide growth committed after the remote base');
});

test('the lint stage hands eslint file paths and nothing else', () => {
  // The branch's stdout IS the file list, so a progress line printed there
  // arrives at eslint as a filename and the stage dies with xargs' exit 123.
  const run = runHook(
    `refs/heads/main ${shas.second} refs/heads/main ${shas.base}\n`,
    {...LINT_ENV, LAGRANGE_GATE_PUSHED_SHA: shas.second}, shas.second);
  assert.equal(run.status, 0, run.output);
  const linted = lintedPaths(run);
  for (const argument of linted) {
    assert.ok(!argument.startsWith('pre-push:'),
      `a progress line reached eslint as an argument: ${argument}`);
  }
  assert.ok(linted.includes('src/sample.js'),
    `the changed file directly under src/ is linted: ${linted.join(' ')}`);
});

test('the range narrows: a tracked file the push does not touch is not linted', () => {
  const run = runHook(
    `refs/heads/main ${shas.second} refs/heads/main ${shas.base}\n`,
    {...LINT_ENV, LAGRANGE_GATE_PUSHED_SHA: shas.second}, shas.second);
  assert.equal(run.status, 0, run.output);
  assert.ok(!lintedPaths(run).includes('src/deep/untouched.js'),
    'a file outside the pushed range was linted by the push that added it');
  assert.match(run.output, /linting the pushed range/u);
});

test('a change to the lint contract abandons the range and lints every tracked file', () => {
  // eslint's per-file verdict holds only while the configuration and the
  // dependency set that produced it are fixed.
  const run = runHook(
    `refs/heads/main ${shas.head} refs/heads/main ${shas.second}\n`,
    {...LINT_ENV, LAGRANGE_GATE_PUSHED_SHA: shas.head});
  assert.equal(run.status, 0, run.output);
  const linted = lintedPaths(run);
  for (const tracked of ['src/sample.js', 'src/deep/untouched.js']) {
    assert.ok(linted.includes(tracked),
      `${tracked} is linted again: ${linted.join(' ')}`);
  }
  assert.match(run.output, /the lint contract changed/u);
});

test('the materializer\'s status is the hook\'s status', () => {
  const refLine = `refs/heads/main ${shas.head} refs/heads/main ${shas.base}\n`;
  const run = runHook(refLine, {PRE_PUSH_FLOW_STATUS_MATERIALIZER: '3'});
  assert.equal(run.status, 3, run.output);
  assert.match(run.output, /XX FAILED/u);
});

test('an annotated tag as the first pushed ref is peeled to its commit', () => {
  const refLine = `refs/tags/v-fixture ${shas.tagObject} refs/tags/v-fixture ${ZERO_SHA}\n`;
  const run = runHook(refLine);
  assert.equal(run.status, 0, run.output);
  const [call] = materializerCalls(run.recorded);
  assert.ok(call);
  assert.equal(call.argv[1], shas.head,
    'the tag object sha is not a tree; its commit is');
});

test('a deletion-only push proves nothing and a manual invocation gates HEAD', () => {
  const deletionLine = `refs/heads/old ${ZERO_SHA} refs/heads/old ${shas.base}\n`;
  // A non-main deletion is a preservation push unless the full gate is
  // requested; the opt-in reaches the gate's own deletion-only branch.
  const preserved = runHook(deletionLine);
  assert.equal(preserved.status, 0, preserved.output);
  assert.deepEqual(materializerCalls(preserved.recorded), []);
  assert.match(preserved.output, /non-main branch preservation push/u);
  const deletion = runHook(deletionLine, {LAGRANGE_PUSH_PROVE_BRANCH: '1'});
  assert.equal(deletion.status, 0, deletion.output);
  assert.deepEqual(materializerCalls(deletion.recorded), []);
  assert.match(deletion.output, /nothing to prove/u);
  const manual = runHook('');
  assert.equal(manual.status, 0, manual.output);
  const [call] = materializerCalls(manual.recorded);
  assert.equal(call?.argv[1], shas.head, 'HEAD, never the working tree');
});

test('inside a checkout the hook refuses a HEAD that is not the pushed commit before any content stage', () => {
  const foreign = runHook(
    `refs/heads/main ${shas.base} refs/heads/main ${ZERO_SHA}\n`,
    {LAGRANGE_WORKSPACE_INJECTIONS: 'node_modules,data',
      LAGRANGE_GATE_RED_MAIN_CHECKED: '1'});
  assert.equal(foreign.status, 1, foreign.output);
  assert.match(foreign.output, /is not the pushed commit/u);
  assert.deepEqual(contentStageCalls(foreign.recorded), []);
  const exported = runHook(
    `refs/heads/main ${shas.head} refs/heads/main ${ZERO_SHA}\n`,
    {LAGRANGE_WORKSPACE_INJECTIONS: 'node_modules,data',
      LAGRANGE_GATE_PUSHED_SHA: shas.base, LAGRANGE_GATE_RED_MAIN_CHECKED: '1'});
  assert.equal(exported.status, 1, exported.output);
  assert.match(exported.output, /is not the pushed sha/u);
});

// The red-main guard decides on the `gate` job of the newest run whose gate
// has completed, never on the run: the advisory `analysis` job is a separate
// job whose conclusion (and whose still-running tail) must not matter. The
// questions it puts to `gh` are asserted whole (limit, fields, job filter), so
// a guard that reads the run, any job or only the newest run is a red test.
const GUARD_LIST_ARGV = ['run', 'list', '--workflow', 'ci.yml', '--branch', 'main',
  '--limit', '5', '--json', 'databaseId,headSha',
  '--jq', '.[] | "\\(.databaseId) \\(.headSha)"'];
const guardViewArgv = (id) => ['run', 'view', id, '--json', 'jobs', '--jq',
  '[.jobs[] | select(.name == "gate")][0] | "\\(.status) \\(.conclusion)"'];

describe('the red-main guard', () => {
  const refLine = `refs/heads/main ${shas.head} refs/heads/main ${shas.base}\n`;
  const newest = 'b'.repeat(40);
  const runs = `22 ${newest}\n21 ${'a'.repeat(40)}`;
  const ask = (gates, list = runs) => runHook(refLine, {
    PRE_PUSH_FLOW_GH_RUNS: list,
    PRE_PUSH_FLOW_GH_GATE_22: gates[22], PRE_PUSH_FLOW_GH_GATE_21: gates[21]});
  const ghArgv = (run) => run.recorded.filter((entry) => entry.name === 'gh')
    .map((entry) => entry.argv);

  test('reads the newest completed gate job, not the run', () => {
    // The newest gate is still running (its run may be in analysis or queued):
    // the guard looks one run further back and sees that gate green.
    const running = ask({22: 'in_progress null', 21: 'completed success'});
    assert.equal(running.status, 0, running.output);
    assert.deepEqual(ghArgv(running),
      [GUARD_LIST_ARGV, guardViewArgv('22'), guardViewArgv('21')]);

    // A green gate passes even though the run it belongs to may be red because
    // of the analysis job: only the gate job is asked.
    const green = ask({22: 'completed success', 21: 'completed failure'});
    assert.equal(green.status, 0, green.output);
    assert.deepEqual(ghArgv(green), [GUARD_LIST_ARGV, guardViewArgv('22')]);
    assert.doesNotMatch(green.output, /could not query CI status/u);

    // A red gate blocks, naming the red head.
    const red = ask({22: 'completed failure', 21: 'completed success'});
    assert.equal(red.status, 1, red.output);
    assert.match(red.output, new RegExp(`concluded 'failure' at ${newest}`, 'u'));
  });

  test('fails open with a warning when GitHub cannot be read', () => {
    // An unreadable job list, like an unreadable run list, is unavailable
    // (offline), never a decision: the push proceeds and says so.
    const noJobs = runHook(refLine, {PRE_PUSH_FLOW_GH_RUNS: runs});
    assert.equal(noJobs.status, 0, noJobs.output);
    assert.match(noJobs.output, /could not query CI status/u);
    const noList = runHook(refLine);
    assert.equal(noList.status, 0, noList.output);
    assert.match(noList.output, /could not query CI status/u);
    assert.deepEqual(ghArgv(noList), [GUARD_LIST_ARGV]);
  });

  // Fail closed: base blocked on `null null` when no run had completed. A guard
  // that reached no decision must not read as a green main.
  test('fails closed when no completed gate job can be found', () => {
    const empty = ask({}, '');
    assert.equal(empty.status, 1, empty.output);
    assert.match(empty.output, /no ci run on main/u);
    assert.deepEqual(ghArgv(empty), [GUARD_LIST_ARGV]);

    const queued = ask({22: 'queued null', 21: 'in_progress null'});
    assert.equal(queued.status, 1, queued.output);
    assert.match(queued.output, /none of the newest 2 ci runs on main has a completed gate job/u);
    assert.deepEqual(ghArgv(queued),
      [GUARD_LIST_ARGV, guardViewArgv('22'), guardViewArgv('21')]);

    // A renamed gate job reads `null null` in every run: blocked, not passed.
    const renamed = ask({22: 'null null', 21: 'null null'});
    assert.equal(renamed.status, 1, renamed.output);
    assert.match(renamed.output, /none of the newest 2 ci runs on main has a completed gate job/u);
  });
});

test('inside a checkout of the pushed commit the content stages run in place, in the declared order', () => {
  const run = runHook(
    `refs/heads/main ${shas.head} refs/heads/main ${ZERO_SHA}\n`,
    {LAGRANGE_WORKSPACE_INJECTIONS: 'node_modules,data',
      LAGRANGE_GATE_PUSHED_SHA: shas.head, LAGRANGE_GATE_RED_MAIN_CHECKED: '1',
      LAGRANGE_PUSH_SKIP_TESTS: '1'});
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(materializerCalls(run.recorded).map((entry) => entry.argv),
    [['--integration-prerequisites']], 'the ratchets run in place, nothing is re-materialized');
  const names = run.recorded.map((entry) => entry.name);
  assert.deepEqual(names.filter((name) => name === 'gh'), [],
    'the red-main guard is not queried twice');
  assert.ok(run.recorded.some((entry) => entry.name === 'npm' &&
    entry.argv.includes('test:gate:postpush')),
  'a stale skip flag cannot suppress the initial behavioral proof');
  assert.ok(names.indexOf('npm') < names.indexOf('materializer'),
    'unused-files precedes the ratchets');
  assert.match(run.output, /proving .* \(ref refs\/heads\/main\)/u,
    'the identity line names the checkout and the pushed ref');
});

// Recording a proof receipt pushes refs/lagrange-proofs/<contract>/<sha>, an
// annotated tag over a commit that is already proven and on origin/main. It
// introduces no tree, so it must not re-enter the gate: before this arm, a
// whole-corpus receipt push started linting every tracked file and would have
// re-run the corpus, so the recording timed out and no receipt was ever
// written (canary-proof-reuse, 2026-09-18).
test('a proof-receipt push of a commit already on main skips the gate entirely', () => {
  const ref = `refs/lagrange-proofs/corpus-full-v1/${shas.base}`;
  const run = runHook(
    `${ref} ${shas.receiptTagObject} ${ref} ${ZERO_SHA}\n`);
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(materializerCalls(run.recorded), [],
    'no tree is materialized for a receipt');
  assert.deepEqual(contentStageCalls(run.recorded), [],
    'and no content stage runs: the gate must not re-enter itself');
  assert.match(run.output, /skipping gate/u);
});

test('a receipt for a commit that is NOT on main still gates', () => {
  const ref = `refs/lagrange-proofs/corpus-full-v1/${shas.head}`;
  const run = runHook(`${ref} ${shas.tagObject} ${ref} ${ZERO_SHA}\n`);
  assert.equal(run.status, 0, run.output);
  const [call] = materializerCalls(run.recorded);
  assert.equal(call?.argv[1], shas.head,
    'an unproven commit is proved, receipt-shaped ref or not');
});

test('a receipt pushed alongside a branch gates on the branch', () => {
  const receipt = `refs/lagrange-proofs/corpus-full-v1/${shas.base}`;
  const run = runHook(
    `refs/heads/main ${shas.head} refs/heads/main ${shas.base}\n` +
    `${receipt} ${shas.receiptTagObject} ${receipt} ${ZERO_SHA}\n`);
  assert.equal(run.status, 0, run.output);
  const [call] = materializerCalls(run.recorded);
  assert.equal(call?.argv[1], shas.head,
    'one receipt in the ref lines cannot exempt the source push beside it');
});

test('research-archive-route exit 0 admits without downstream product stages, exit 1 refuses fail-closed, exit 2 continues ordinary gate', () => {
  const line = `refs/heads/main ${shas.head} refs/heads/main ${shas.base}\n`;
  const exactEnv = {
    LAGRANGE_GATE_PUSHED_SHA: shas.head,
    LAGRANGE_GATE_RED_MAIN_CHECKED: '1',
    LAGRANGE_WORKSPACE_INJECTIONS: 'node_modules',
  };
  const admitted = runHook(line, {...exactEnv, PRE_PUSH_FLOW_RESEARCH_ARCHIVE_STATUS: '0'});
  assert.equal(admitted.status, 0, admitted.output);
  assert.deepEqual(contentStageCalls(admitted.recorded), [],
    'admitted research archive runs zero downstream product stages');

  const refused = runHook(line, {...exactEnv, PRE_PUSH_FLOW_RESEARCH_ARCHIVE_STATUS: '1'});
  assert.equal(refused.status, 1, refused.output);
  assert.deepEqual(contentStageCalls(refused.recorded), [],
    'refused research archive stops before downstream product stages');

  const ordinary = runHook(line, {...exactEnv, PRE_PUSH_FLOW_RESEARCH_ARCHIVE_STATUS: '2'});
  assert.equal(ordinary.status, 0, ordinary.output);
  assert.ok(contentStageCalls(ordinary.recorded).length > 0,
    'non-archive exit 2 proceeds into ordinary gate stages');
});

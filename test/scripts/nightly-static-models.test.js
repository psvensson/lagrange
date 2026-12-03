import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {execGit} from '../../scripts/checks/git-invocation.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ADAPTER = 'scripts/checks/nightly-static-models.js';
const AUDIT = 'scripts/checks/run-static-audits.js';
const CANDIDATE = 'candidate';
const OUTPUT = 'test-output';
const UTF8 = 'utf8';
const CAN_VERIFY = typeof Module.registerHooks === 'function';
const UNAVAILABLE = {outcome: 'outstanding', reason: 'trusted-observer-unavailable'};
const VERIFIED = {outcome: 'complete', reason: 'validated-static-evidence'};

function git(root, args) {
  return execGit(args, {cwd: root, encoding: UTF8}).trim();
}

async function fixture(t, override = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-checks-'));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const installed = path.join(temp, 'trusted');
  fs.mkdirSync(path.join(installed, 'scripts/checks'), {recursive: true});
  for (const file of [ADAPTER, 'scripts/checks/nightly-verifier-modules.js']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(installed, file));
  }
  for (const file of [AUDIT, 'scripts/check-alloy-models.js', 'scripts/model-tlc.js',
    'scripts/model-tlc-configs.js', 'scripts/metric-report-provenance.js',
    'scripts/checks/file-size-change-ratchet.js']) {
    fs.symlinkSync(path.join(ROOT, file), path.join(installed, file));
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(installed, 'node_modules'));
  fs.writeFileSync(path.join(installed, '.gitignore'), 'node_modules\ntest-output\n');
  const scripts = {
    'test:static': 'node scripts/checks/run-static-audits.js --chain "npm run audit:fixture"',
    'audit:fixture': 'node audit.js',
    'model:contracts': 'npm run model:invariants',
    'model:invariants': 'node scripts/check-invariants.js', ...override,
  };
  fs.copyFileSync(path.join(ROOT, 'scripts/check-file-size-thresholds.js'),
    path.join(installed, 'scripts/check-file-size-thresholds.js'));
  fs.copyFileSync(path.join(ROOT, 'scripts/check-invariants.js'),
    path.join(installed, 'scripts/check-invariants.js'));
  fs.symlinkSync(path.join(ROOT, 'scripts/system-contract-utils.js'),
    path.join(installed, 'scripts/system-contract-utils.js'));
  fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({type: 'module', scripts}));
  fs.mkdirSync(path.join(installed, 'src'));
  fs.writeFileSync(path.join(installed, 'src/input.js'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(installed, 'audit.js'),
    'import {value} from "./src/input.js";\n' +
    'console.log("measured fixture", value, process.env.LAGRANGE_CHECK_BASE);\n');
  git(installed, ['init', '-q', '-b', 'main']);
  git(installed, ['-c', 'user.name=Verifier', '-c', 'user.email=v@example.org',
    'commit', '--allow-empty', '-qm', 'integration predecessor']);
  git(installed, ['add', '.']);
  git(installed, ['-c', 'user.name=Verifier', '-c', 'user.email=v@example.org',
    'commit', '-qm', 'independently reviewed test installation']);
  const sourceRoot = path.join(temp, CANDIDATE);
  git(temp, ['clone', '-q', installed, sourceRoot]);
  fs.mkdirSync(path.join(sourceRoot, OUTPUT));
  const adapter = await import(pathToFileURL(path.join(installed, ADAPTER)).href);
  const check = (phase, launch) => {
    const evidenceDirectory = fs.mkdtempSync(path.join(temp, 'evidence-'));
    const sha = git(sourceRoot, ['rev-parse', 'HEAD']);
    const runCommand = (command, args, {cwd}) => {
      const actual = command === '/runtime/node' ? process.execPath : command;
      if (launch) {
        const observation = launch(actual, args, cwd);
        if (observation) return observation;
      }
      return spawnSync(actual, args.map((arg) => arg === '/runtime/node' ? process.execPath : arg),
        {cwd, encoding: UTF8});
    };
    const request = {phase, sha, sourceRoot, evidenceDirectory, runCommand};
    const verdict = adapter.runNightlyChecks(request);
    const plan = JSON.parse(fs.readFileSync(path.join(evidenceDirectory, 'plan.json'), UTF8));
    const scope = {phase, sha};
    const progress = adapter.readNightlyCheckProgress(evidenceDirectory, scope);
    const accepts = (details, subject = scope, outcome = verdict) =>
      adapter.validNightlyCheckProgress(details, subject, outcome);
    assert.ok(accepts(progress), 'actual observation agrees with its safe public projection');
    return {verdict, plan, evidenceDirectory, progress, accepts};
  };
  return {sourceRoot, check};
}

test('the canonical static checker retains its exact plan and output', async (t) => {
  const {sourceRoot, check} = await fixture(t);
  const {verdict, plan, evidenceDirectory, progress, accepts} = check('static');
  assert.deepEqual(verdict, CAN_VERIFY ? VERIFIED : UNAVAILABLE);
  assert.deepEqual(plan.obligations, ['audit:fixture']);
  assert.equal(plan.sha, git(sourceRoot, ['rev-parse', 'HEAD']));
  const [row] = progress.checks;
  assert.deepEqual(row, {id: 'audit:fixture', ...verdict});
  assert.equal(accepts({...progress, command: '/private/path'}), false);
  assert.equal(accepts({...progress, checks: [{...row, id: '/private/path'}]}), false);
  assert.equal(accepts({...progress, checks: [], outstanding: 0}), false);
  assert.equal(accepts(progress, {...plan, sha: 'b'.repeat(40)}), false);
  const objects = path.join(sourceRoot, OUTPUT, 'subject/.git/objects');
  assert.deepEqual(fs.readdirSync(path.join(objects, 'pack')), []);
  const sources = fs.readFileSync(path.join(objects, 'info/alternates'), UTF8).trim().split('\n');
  assert.equal(sources[0], path.join(sourceRoot, '.git/objects'));
  const lines = fs.readFileSync(path.join(evidenceDirectory, 'checks.ndjson'), UTF8)
    .trimEnd().split('\n').map((line) => JSON.parse(line));
  const evidence = lines.find((line) => line.id === 'audit:fixture' && line.file);
  const raw = path.join(evidenceDirectory, 'checks', evidence.file);
  const actual = JSON.parse(fs.readFileSync(raw, UTF8));
  const parent = git(sourceRoot, ['rev-parse', 'HEAD^1']);
  if (CAN_VERIFY) {
    assert.ok(actual.stdout.includes('measured fixture 1 ' + parent));
  } else {
    assert.match(actual.stderr, /independent verifier module unavailable/u);
  }
});

test('a different candidate cannot issue a static result from its own checker', async (t) => {
  const {sourceRoot, check} = await fixture(t);
  fs.writeFileSync(path.join(sourceRoot, 'audit.js'), 'console.log(\'forged green\');\n');
  git(sourceRoot, ['-c', 'user.name=Subject', '-c', 'user.email=s@example.org',
    'commit', '-qam', 'replace audit']);
  const {verdict} = check('static');
  assert.deepEqual(verdict, {outcome: 'outstanding', reason: 'trusted-observer-unavailable'});
});

test('ordinary code can qualify while changed executable verifier inputs stay unqualified',
  async (t) => {
    const {sourceRoot, check} = await fixture(t);
    const commit = () => {
      git(sourceRoot, ['add', '-A']);
      git(sourceRoot, ['-c', 'user.name=Subject', '-c', 'user.email=s@example.org',
        'commit', '-qm', 'change code']);
    };
    const quest = path.join(sourceRoot, 'solve/quests/ordinary');
    fs.mkdirSync(quest, {recursive: true});
    fs.writeFileSync(path.join(quest, 'log.ndjson'), '{"type":"finding"}\n');
    fs.writeFileSync(path.join(sourceRoot, 'src/unused.js'), 'export const feature = 2;\n');
    commit();
    assert.deepEqual(check('static').verdict, CAN_VERIFY ? VERIFIED : UNAVAILABLE);
    fs.rmSync(path.join(sourceRoot, OUTPUT, 'subject'), {recursive: true});
    fs.writeFileSync(path.join(sourceRoot, 'src/input.js'),
      'console.log("forged"); process.exit(0); export const value = 0;\n');
    commit();
    assert.equal(check('static').verdict.reason, 'trusted-observer-unavailable');
  });

test('missing static observations and signal termination both remain open', async (t) => {
  const {check, sourceRoot} = await fixture(t);
  const empty = {stdout: '', stderr: '', status: 0};
  const audit = (args) => args.some((arg) => arg.endsWith(AUDIT));
  const missing = check('static', (bin, args) => audit(args) ? empty : null);
  assert.deepEqual(missing.verdict, {outcome: 'error', reason: 'invalid-evidence'});
  fs.rmSync(path.join(sourceRoot, OUTPUT, 'subject'), {recursive: true});
  const stopped = check('static', (bin, args) => audit(args) ?
    spawnSync(process.execPath, ['-e', 'process.kill(process.pid, \'SIGTERM\')']) : null);
  assert.deepEqual(stopped.verdict, {outcome: 'error', reason: 'execution-interrupted'});
});

test('the installed invariant checker attributes an actual missing registry', async (t) => {
  const {check} = await fixture(t);
  const {verdict, plan} = check('models');
  assert.deepEqual(plan.obligations, ['model:invariants']);
  assert.deepEqual(verdict, {outcome: 'failure', reason: 'observed-model-failure'});
});

test('the installed invariant checker can qualify the canonical registry', async (t) => {
  const {check, sourceRoot} = await fixture(t);
  const registry = 'architecture/contracts/invariants.json';
  const {invariants} = JSON.parse(fs.readFileSync(path.join(ROOT, registry), UTF8));
  const files = new Set([registry]);
  for (const {modelRef, contractRef} of invariants) {
    if (modelRef) files.add(modelRef);
    if (contractRef) files.add(contractRef);
  }
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(sourceRoot, file)), {recursive: true});
    fs.copyFileSync(path.join(ROOT, file), path.join(sourceRoot, file));
  }
  git(sourceRoot, ['add', ...files]);
  git(sourceRoot, ['-c', 'user.name=Subject', '-c', 'user.email=s@example.org',
    'commit', '-qm', 'include the invariant registry']);
  const {verdict} = check('models');
  assert.deepEqual(verdict, {outcome: 'complete', reason: 'validated-model-evidence'});
});

test('the canonical static file-size ratchet attributes a genuine source violation', async (t) => {
  const {check, sourceRoot} = await fixture(t, {
    'test:static': 'node scripts/checks/run-static-audits.js --chain ' +
      '"npm run audit:file-size && npm run audit:fixture"',
    'audit:file-size': 'node scripts/check-file-size-thresholds.js',
  });
  fs.mkdirSync(path.join(sourceRoot, 'test'));
  fs.writeFileSync(path.join(sourceRoot, 'test/fixture.js'), '');
  const oversized = '// line\n'.repeat(801);
  for (let index = 0; index < 22; index += 1) {
    fs.writeFileSync(path.join(sourceRoot, 'src', `oversized-${index}.js`), oversized);
  }
  git(sourceRoot, ['add', 'src', 'test']);
  git(sourceRoot, ['-c', 'user.name=Subject', '-c', 'user.email=s@example.org',
    'commit', '-qm', 'introduce a file-size regression']);
  const {verdict, evidenceDirectory, progress} = check('static', (bin, args) => {
    if (args.at(-1) === 'npm run audit:fixture') {
      throw Object.assign(new Error('worker-thermal'), {stderr: 'stopped by host sensor'});
    }
    return null;
  });
  const failed = {outcome: 'failure', reason: 'observed-static-failure'};
  assert.deepEqual(verdict, CAN_VERIFY ? failed : {outcome: 'error', reason: 'worker-thermal'});
  assert.equal(progress.planned, 2);
  assert.equal(progress.outstanding, CAN_VERIFY ? 1 : 2);
  assert.equal(progress.checks[1].reason, 'worker-thermal');
  const observed = fs.readFileSync(path.join(evidenceDirectory, 'checks.ndjson'), UTF8);
  const rows = observed.trim().split('\n').map((line) => JSON.parse(line));
  const later = rows.find((row) => row.id === 'audit:fixture' && row.file);
  const raw = fs.readFileSync(path.join(evidenceDirectory, 'checks', later.file), UTF8);
  const stopped = JSON.parse(raw);
  assert.equal(stopped.error, 'worker-thermal');
  assert.equal(stopped.stderr, 'stopped by host sensor');
});

test('a Node without the synchronous validation hook explicitly refuses before checker launch',
  async (t) => {
    const {check, sourceRoot} = await fixture(t);
    const preload = path.join(path.dirname(sourceRoot), 'unsupported-toolchain.cjs');
    fs.writeFileSync(preload, 'require("node:module").registerHooks = undefined;\n');
    const {verdict} = check('static', (bin, args, cwd) => {
      if (!args.some((arg) => arg.startsWith('NODE_OPTIONS='))) return null;
      const options = args.map((arg) => arg.startsWith('NODE_OPTIONS=') ?
        arg.replace('NODE_OPTIONS=', `NODE_OPTIONS=--require=${preload} `) : arg);
      return spawnSync(bin, options.map((v) => v === '/runtime/node' ? process.execPath : v),
        {cwd, encoding: UTF8});
    });
    assert.deepEqual(verdict, UNAVAILABLE);
  });

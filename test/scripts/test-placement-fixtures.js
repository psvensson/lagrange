// Machines and lanes the placement witnesses share (test-placement.test.js and
// test-placement-lab-split.test.js): a placement candidate, the controller,
// the runner's lane names and a fake fleet inventory.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {spawnGit} from '../../scripts/checks/git-invocation.js';

export const CONTROLLER = Object.freeze({name: '(controller)', controller: true, speed: 1});

export function lab(name, speed, extra = {}) {
  return {name, controller: false, speed, avoid: [], gapsKey: 'k', ...extra};
}

export const LANE = Object.freeze({ORDINARY: 'ordinary', EXCLUSIVE: 'exclusive',
  BOOTSTRAP: 'bootstrap', EXTERNAL: 'external-toolchain'});

// A fake inventory: the machines, their measured facts and the controller's.
export function fakeInventory() {
  const ready = {ready: true, missing: [], gaps: []};
  const cap = (extra = {}) => ({repoPath: '/srv/lagrange', cpuSampleMs: 260, cores: 12,
    memKiB: 16 * 1024 * 1024, nodeVersion: 'v22.22.3', repo: {head: 'c'.repeat(40)}, ...extra});
  const fleet = [
    {name: '(controller)', controller: true,
      capability: {cpuSampleMs: 200, cores: 20, memKiB: 32 * 1024 * 1024}, readiness: ready},
    {name: 'alpha', capability: cap(), readiness: ready},
    {name: 'beta', capability: cap({cpuSampleMs: 150, cores: 8}), readiness: ready},
    {name: 'gamma', capability: cap(), readiness: {ready: false, missing: ['no-repository'],
      gaps: []}},
  ];
  const nodes = Object.fromEntries(fleet.filter((entry) => !entry.controller)
    .map((entry) => [entry.name, {name: entry.name, ssh: `peer@${entry.name}`}]));
  return {fleet, state: {nodes}};
}

// The import-graph producer a fixture commit carries unless a witness asks
// for the real one: it says where and how it ran, and writes the graph.
export const IMPORT_GRAPH_PRODUCER = 'scripts/generate-global-owner-debt-inventory.js';
export const PRODUCER_STUB = [
  'import {execSync} from \'node:child_process\';',
  'import fs from \'node:fs\';',
  'const head = execSync(\'git rev-parse HEAD\', {encoding: \'utf8\'}).trim();',
  'process.stderr.write(`producer ${process.argv.slice(2).join(\' \')} at ${head}\\n`);',
  'if (process.env.PRODUCER_FAILS) process.exit(1);',
  'if (process.env.PRODUCER_REWRITES) fs.appendFileSync(process.env.PRODUCER_REWRITES, \'\\n\');',
  'fs.mkdirSync(\'test-output/analysis\', {recursive: true});',
  'fs.writeFileSync(\'test-output/analysis/global-owner-debt-import-graph.json\', \'{}\');',
  '',
].join('\n');

// The placed commit carries its regenerated seal, as every commit does
// through the pre-commit hook: a stale one is refused on the lab machine.
export function sealPlacedCommit(controller) {
  const modules = path.join(controller, 'node_modules');
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), modules);
  const env = gitProcessEnvironment();
  delete env.NODE_TEST_CONTEXT;
  const sealed = spawnSync(process.execPath, [IMPORT_GRAPH_PRODUCER, '--refresh-import-graph-only'],
    {cwd: controller, env, encoding: 'utf8'});
  fs.unlinkSync(modules);
  assert.equal(sealed.status, 0, sealed.stderr);
}

// Waits, bounded, for the witness to create the gate file; writes an initial
// TAP diagnostic line on JS entry so `.tap` size > 0 proves preload ran.
export function gateTestSource(gate) {
  return [
    'import assert from \'node:assert/strict\';',
    'import fs from \'node:fs\';',
    'import {test} from \'node:test\';',
    'process.stdout.write(\'# started\\n\');',
    'test(\'waits for the witness\', async () => {',
    `  for (let poll = 0; poll < 2400 && !fs.existsSync(${JSON.stringify(gate)}); poll += 1) {`,
    '    await new Promise((resolve) => setTimeout(resolve, 50));',
    '  }',
    `  assert.ok(fs.existsSync(${JSON.stringify(gate)}));`,
    '});',
    '',
  ].join('\n');
}

export function worktreeTap(parent, runId, file) {
  return path.join(parent, runId, '.tap', 'test-results', `${file}.tap`);
}

export async function waitForNonEmptyFile(filePath) {
  for (let poll = 0; poll < 1200; poll += 1) {
    const stat = fs.statSync(filePath, {throwIfNoEntry: false});
    if (stat && stat.size > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for non-empty ${filePath}`);
}

function runFixtureGit(cwd, ...args) {
  const result = spawnGit(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    {cwd, encoding: 'utf8', env: gitProcessEnvironment()});
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function populateLabNodeCheckout(node) {
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(node, 'node_modules'));
  fs.mkdirSync(path.join(node, 'data', 'examples'), {recursive: true});
  fs.writeFileSync(path.join(node, 'data', 'examples', 'witness.txt'), 'x');
  fs.mkdirSync(path.join(node, 'tools'), {recursive: true});
  fs.writeFileSync(path.join(node, 'tools', 'tla2tools.jar'), 'x');
  fs.mkdirSync(path.join(node, 'tools', 'alloy-6.2.0'));
  const parent = path.join(node, 'test-output', 'placement-worktrees');
  fs.mkdirSync(path.join(parent, 'old-run'), {recursive: true});
  fs.writeFileSync(path.join(parent, 'old-run.bundle'), 'x');
  fs.writeFileSync(path.join(parent, 'old-run.files'), 'x');
  const basis = runFixtureGit(node, 'rev-parse', 'HEAD');
  runFixtureGit(node, 'update-ref', 'refs/lagrange-placement/old-run', basis);
  return basis;
}

export function createPlacementTemplates({
  resultsFile, resultsText, sealedGraphTest, sealedGraphSource,
  linkUniverseTest, linkUniverseSource,
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-templates-'));
  const baseRepo = path.join(dir, 'base');
  const baseNode = path.join(dir, 'node');
  const baseController = path.join(dir, 'controller');
  runFixtureGit(dir, 'clone', '-q', '--shared', process.cwd(), baseRepo);
  fs.cpSync(baseRepo, baseNode, {recursive: true, verbatimSymlinks: true});
  const basis = populateLabNodeCheckout(baseNode);
  fs.cpSync(baseRepo, baseController, {recursive: true, verbatimSymlinks: true});
  fs.appendFileSync(path.join(baseController, 'README.md'), '\nplacement witness\n');
  runFixtureGit(baseController, 'rm', '-q', '-r', 'data/storage-load');
  fs.mkdirSync(path.join(baseController, 'test-output', 'reports'), {recursive: true});
  fs.writeFileSync(path.join(baseController, resultsFile), resultsText);
  fs.writeFileSync(path.join(baseController, IMPORT_GRAPH_PRODUCER), PRODUCER_STUB);
  fs.writeFileSync(path.join(baseController, sealedGraphTest), sealedGraphSource);
  fs.writeFileSync(path.join(baseController, linkUniverseTest), linkUniverseSource);
  runFixtureGit(baseController, 'add', '-f', resultsFile, sealedGraphTest, linkUniverseTest);
  return {
    baseRepo,
    baseNode,
    baseController,
    basis,
    cleanup: () => fs.rmSync(dir, {recursive: true, force: true}),
  };
}

const MINIMAL_SEALED_ROOT_FILES = Object.freeze([
  '.gitignore',
  'package.json',
  'package-lock.json',
  'dependency-cruiser.config.cjs',
]);

// Minimal real-script repository exercising the real import-graph producer,
// committed seal verification, and workspace-link candidate filtering without
// cruising all 6,000 repository files twice.
export function createMinimalRealProducerRepos({
  scratch, sealedGraphTest, sealedGraphSource, linkUniverseTest, linkUniverseSource,
}) {
  const seed = path.join(scratch, 'seed');
  fs.mkdirSync(path.join(seed, 'src'), {recursive: true});
  fs.mkdirSync(path.join(seed, 'test', 'scripts'), {recursive: true});
  for (const name of MINIMAL_SEALED_ROOT_FILES) {
    fs.copyFileSync(path.join(process.cwd(), name), path.join(seed, name));
  }
  fs.writeFileSync(path.join(seed, 'dependency-policy.json'),
    JSON.stringify({optionalExternals: {}}));
  fs.cpSync(path.join(process.cwd(), 'scripts'), path.join(seed, 'scripts'), {
    recursive: true, verbatimSymlinks: true,
  });
  fs.writeFileSync(path.join(seed, 'src', 'sample-dep.js'), 'export const sample = 1;\n');
  fs.writeFileSync(path.join(seed, 'src', 'sample-owner.js'),
    'import {sample} from \'./sample-dep.js\';\nexport const readSample = () => sample;\n');
  runFixtureGit(seed, 'init', '-q');
  runFixtureGit(seed, 'add', '.');
  runFixtureGit(seed, 'commit', '-qm', 'minimal placement base');
  const node = path.join(scratch, 'node');
  const controller = path.join(scratch, 'controller');
  runFixtureGit(scratch, 'clone', '-q', '--shared', seed, node);
  runFixtureGit(scratch, 'clone', '-q', '--shared', seed, controller);
  const basis = populateLabNodeCheckout(node);
  fs.mkdirSync(path.dirname(path.join(controller, sealedGraphTest)), {recursive: true});
  fs.writeFileSync(path.join(controller, sealedGraphTest), sealedGraphSource);
  fs.writeFileSync(path.join(controller, linkUniverseTest), linkUniverseSource);
  sealPlacedCommit(controller);
  runFixtureGit(controller, 'add', '-f', sealedGraphTest, linkUniverseTest,
    'test/shards/impact-graph-seal.json');
  runFixtureGit(controller, 'commit', '-qam', 'placement witness');
  const sha = runFixtureGit(controller, 'rev-parse', 'HEAD');
  return {node, controller, basis, sha};
}

export async function waitForProcessGroupExit(groupId, maxPolls = 40) {
  for (let poll = 0; poll < maxPolls; poll += 1) {
    try {
      process.kill(-groupId, 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } catch (error) {
      if (error?.code === 'ESRCH') return true;
      throw error;
    }
  }
  return false;
}

export function processesUnder(dir) {
  if (!fs.existsSync('/proc/self/cwd')) return [];
  return fs.readdirSync('/proc').filter((entry) => /^\d+$/u.test(entry)).filter((pid) => {
    try {
      return fs.readlinkSync(`/proc/${pid}/cwd`).startsWith(dir);
    } catch {
      return false;
    }
  });
}

export function exitOf(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', resolve);
  });
}

export function leftovers(repo) {
  const parent = path.join(repo, 'test-output', 'placement-worktrees');
  return {
    worktrees: runFixtureGit(repo, 'worktree', 'list', '--porcelain').split('\n')
      .filter((line) => line.startsWith('worktree ')).length,
    refs: runFixtureGit(repo, 'for-each-ref', 'refs/lagrange-placement'),
    files: fs.existsSync(parent) ? fs.readdirSync(parent) : [],
  };
}

export function labLockFixture(scratch, env) {
  const dir = path.join(scratch, 'lab-lock');
  const calls = path.join(scratch, 'flock-calls');
  const real = spawnSync('sh', ['-c', 'command -v flock'], {encoding: 'utf8'}).stdout.trim();
  const stubs = path.join(scratch, 'stub-bin');
  fs.mkdirSync(stubs);
  fs.writeFileSync(path.join(stubs, 'flock'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexec '${real}' "$@"\n`, {mode: 0o755});
  env.PATH = `${stubs}${path.delimiter}${env.PATH}`;
  env.LAB_LOCK_DIR = dir;
  env.LAGRANGE_LAB_AGENT = 'claude:placement-witness';
  return {dir, lock: path.join(dir, 'machine.lock'),
    holder: path.join(dir, 'machine.holder.json'),
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [])};
}

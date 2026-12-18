// Machines and lanes the placement witnesses share (test-placement.test.js and
// test-placement-lab-split.test.js): a placement candidate, the controller,
// the runner's lane names and a fake fleet inventory.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';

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

const RELATIVE_IMPORT_PATTERN =
  /(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/gu;
const TEMPLATE_SEED_SCRIPTS = Object.freeze([
  'scripts/run-classified-test-files.js',
  'scripts/run-test-files.js',
  'scripts/lab/probe.js',
  'scripts/lab/placement-worker.js',
  'scripts/lab/placement-subreaper.py',
  'scripts/checks/wait-for-thermal-headroom.js',
  'scripts/checks/thermal-watchdog.js',
  'scripts/checks/census-pre-kill-flush.js',
]);
const TEMPLATE_ROOT_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  '.gitignore',
  'README.md',
]);

function runTemplateGit(cwd, ...args) {
  const result = spawnGit(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    {cwd, encoding: 'utf8', env: gitProcessEnvironment()});
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function collectRelativeImportClosure(repoRoot, seedPaths) {
  const visited = new Set();
  const pending = [...seedPaths];
  while (pending.length > 0) {
    const relPath = pending.pop();
    if (visited.has(relPath)) continue;
    const absPath = path.join(repoRoot, relPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue;
    visited.add(relPath);
    const source = fs.readFileSync(absPath, 'utf8');
    for (const match of source.matchAll(RELATIVE_IMPORT_PATTERN)) {
      const specifier = match[1] || match[2];
      const resolved = path.resolve(path.dirname(absPath), specifier);
      const nextRel = path.relative(repoRoot, resolved).split(path.sep).join('/');
      if (!nextRel.startsWith('..') && !visited.has(nextRel)) {
        pending.push(nextRel);
      }
    }
  }
  return [...visited].sort();
}

/**
 * Build one immutable minimal Git template repository containing only the real
 * runner/placement closure plus the named fixture unit tests (~55 files instead
 * of the full 11,900-file repository), so policy/lifecycle cases clone private
 * writable copies in milliseconds while preserving genuine Git operations.
 * @param {string} repoRoot
 * @param {string[]} fixtureTests
 * @return {{root: string, head: string, tree: string, fileCount: number,
 *   assertUnchanged: () => void, cleanup: () => void}}
 */
export function createMinimalPlacementTemplate(repoRoot, fixtureTests) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-minimal-template-'));
  const closure = collectRelativeImportClosure(
    repoRoot,
    [...TEMPLATE_SEED_SCRIPTS, ...fixtureTests],
  );
  const toCopy = [...new Set([...TEMPLATE_ROOT_FILES, ...closure])];
  for (const relPath of toCopy) {
    const src = path.join(repoRoot, relPath);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(root, relPath);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.copyFileSync(src, dest);
  }
  // Tracked entry deleted by labFixture controller commits to verify ignored
  // workspace links never resurrect tracked deletions.
  const storageStub = path.join(root, 'data', 'storage-load', 'stub.txt');
  fs.mkdirSync(path.dirname(storageStub), {recursive: true});
  fs.writeFileSync(storageStub, 'tracked-stub\n');
  const scriptsTestKeep = path.join(root, 'test', 'scripts', '.gitkeep');
  fs.mkdirSync(path.dirname(scriptsTestKeep), {recursive: true});
  fs.writeFileSync(scriptsTestKeep, '');
  const producerPath = path.join(root, IMPORT_GRAPH_PRODUCER);
  fs.mkdirSync(path.dirname(producerPath), {recursive: true});
  fs.writeFileSync(producerPath, PRODUCER_STUB);
  runTemplateGit(root, 'init', '-q');
  runTemplateGit(root, 'config', 'maintenance.auto', 'false');
  runTemplateGit(root, 'config', 'gc.auto', '0');
  runTemplateGit(root, 'add', '.');
  runTemplateGit(root, 'add', '-f', 'data/storage-load/stub.txt');
  runTemplateGit(root, 'commit', '-qm', 'minimal placement template');
  const head = runTemplateGit(root, 'rev-parse', 'HEAD');
  const tree = runTemplateGit(root, 'rev-parse', 'HEAD^{tree}');
  return {
    root,
    head,
    tree,
    fileCount: runTemplateGit(root, 'ls-files').split('\n').filter(Boolean).length,
    assertUnchanged() {
      assert.equal(runTemplateGit(root, 'rev-parse', 'HEAD'), head,
        'immutable placement template HEAD must not change across cases');
      assert.equal(runTemplateGit(root, 'rev-parse', 'HEAD^{tree}'), tree,
        'immutable placement template tree must not change across cases');
      assert.equal(runTemplateGit(root, 'status', '--porcelain'), '',
        'immutable placement template must stay clean (zero cross-case leakage)');
      assert.equal(
        runTemplateGit(root, 'worktree', 'list', '--porcelain')
          .split('\n').filter((line) => line.startsWith('worktree ')).length,
        1,
        'immutable placement template must keep zero leaked worktrees',
      );
      assert.equal(runTemplateGit(root, 'for-each-ref', 'refs/lagrange-placement'), '',
        'immutable placement template must keep zero leaked placement refs');
    },
    cleanup() {
      fs.rmSync(root, {recursive: true, force: true});
    },
  };
}

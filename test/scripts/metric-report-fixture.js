import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PRODUCERS = [
  'check-complexity.js', 'check-cognitive-complexity.js',
  'check-circular-dependencies.js', 'check-duplication.js',
  'check-file-size-thresholds.js',
];

function fixtureEnvironment() {
  const env = gitProcessEnvironment();
  delete env.LAGRANGE_CHECK_BASE;
  delete env.LAGRANGE_WORKSPACE_INJECTIONS;
  return env;
}

function runFixtureGit(cwd, env, args) {
  const result = spawnGit(args, {cwd, env, encoding: 'utf8'});
  if (result.status !== 0) {
    const detail = [
      result.stderr?.trim(),
      result.stdout?.trim(),
      result.error?.message,
    ].filter(Boolean).join('; ');
    throw new Error(
      `metric fixture git ${args.join(' ')} failed (status=${result.status}): ${detail || 'no output'}`,
    );
  }
  return result;
}

function removeRootIfCreated(root) {
  if (root) fs.rmSync(root, {recursive: true, force: true});
}

function attachCleanup(target, root) {
  if (typeof target?.after === 'function') {
    target.after(() => removeRootIfCreated(root));
  } else if (typeof target?.teardown === 'function') {
    target.teardown(() => removeRootIfCreated(root));
  }
}

function populateMetricFixtureFiles(root) {
  for (const directory of ['src', 'scripts', 'test']) {
    fs.mkdirSync(path.join(root, directory));
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'));
  for (const name of ['package.json', 'package-lock.json',
    'dependency-cruiser.config.cjs', 'dependency-policy.json', 'knip.json']) {
    fs.copyFileSync(path.join(ROOT, name), path.join(root, name));
  }
  const scripts = [...PRODUCERS, 'check-unused-exports.js',
    'baselines/complexity-ratchet-baseline.json',
    'baselines/unused-exports-ratchet-baseline.json',
    'inventory-ordinal-segments.js',
    'checks/change-proof-string-collections.js',
    'checks/change-selection-constants.js',
    'checks/changed-paths.js',
    'checks/file-size-change-ratchet.js',
    'checks/git-invocation.js',
    'checks/git-process-environment.js',
    'checks/impact-proof-cone-constants.js',
    'checks/test-primary-classification-constants.js',
    'checks/test-resource-classification-constants.js',
    'checks/test-subsystem-classification-constants.js', ...fs.readdirSync(path.join(ROOT, 'scripts'))
      .filter((name) => name.startsWith('metric-') && name.endsWith('.js'))];
  for (const name of scripts) {
    fs.mkdirSync(path.dirname(path.join(root, 'scripts', name)), {recursive: true});
    fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(root, 'scripts', name));
  }
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\ntest-output/\n');
  fs.writeFileSync(path.join(root, 'dependency-policy.json'),
    JSON.stringify({optionalExternals: {}}));
  fs.writeFileSync(path.join(root, 'eslint.config.js'), 'export default [];\n');
  fs.writeFileSync(path.join(root, 'src/subject.js'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(root, 'test/subject.test.js'),
    Array.from({length: 30}, (_, index) => `export const value${index} = ${index};`).join('\n'));
}

function initMetricFixtureGit(root) {
  const env = fixtureEnvironment();
  runFixtureGit(root, env, ['init', '--quiet']);
  runFixtureGit(root, env, ['config', 'maintenance.auto', 'false']);
  runFixtureGit(root, env, ['config', 'gc.auto', '0']);
  runFixtureGit(root, env, ['config', 'user.name', 'fixture']);
  runFixtureGit(root, env, ['config', 'user.email', 'fixture@example.invalid']);
  runFixtureGit(root, env, ['add', '.']);
  runFixtureGit(root, env, ['commit', '--quiet', '-m', 'seed metric fixture']);
}

function parseMetricFixtureArg(arg) {
  if (!arg || typeof arg !== 'object') return {testContext: null, options: null};
  if (typeof arg.after === 'function' || typeof arg.teardown === 'function') {
    return {testContext: arg, options: null};
  }
  return {testContext: null, options: arg};
}

export function createMetricFixture(testContextOrOptions) {
  const {testContext, options} = parseMetricFixtureArg(testContextOrOptions);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-provenance-'));
  try {
    if (options && options.onRootCreated) options.onRootCreated(root);
    populateMetricFixtureFiles(root);
    if (options && options.beforeGitInit) options.beforeGitInit(root);
    initMetricFixtureGit(root);
  } catch (error) {
    removeRootIfCreated(root);
    throw error;
  }
  attachCleanup(testContext, root);
  return root;
}

export function runMetricProducer(root, producer, args = []) {
  const result = spawnSync(process.execPath, [`scripts/${producer}`, ...args], {
    cwd: root, encoding: 'utf8', env: fixtureEnvironment(),
  });
  if (![0, 1].includes(result.status)) {
    throw new Error(result.stderr || result.error?.message || 'producer failed');
  }
  return result;
}

export function runScriptAsync(root, scriptPath, args = [], extraEnv = {}) {
  const env = {...fixtureEnvironment(), ...extraEnv};
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      resolve({status, signal, stdout, stderr});
    });
  });
}

export async function runWithConcurrency(items, concurrency, worker) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer (got ${concurrency})`);
  }
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;
  let firstError = null;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({length: workerCount}, async () => {
    while (!failed && nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      try {
        results[current] = await worker(items[current], current);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        break;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw firstError;
  return results;
}

export const BASELINE_CONCURRENCY = 2;

const PORTABLE_PRODUCERS = Object.freeze([
  'check-complexity.js',
  'check-cognitive-complexity.js',
  'check-duplication.js',
  'check-file-size-thresholds.js',
  'check-unused-exports.js',
]);

export function cloneMetricFixture(templateRoot, t, prefix = 'metric-provenance-copy-') {
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    fs.cpSync(templateRoot, copyRoot, {recursive: true, verbatimSymlinks: true});
  } catch (error) {
    removeRootIfCreated(copyRoot);
    throw error;
  }
  attachCleanup(t, copyRoot);
  return copyRoot;
}

function snapshotSealedArtifactDigests(root) {
  const roots = [
    path.join(root, 'test-output', 'analysis'),
    path.join(root, '.git', 'lagrange-metric-reports'),
  ];
  const entries = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push(`${rel}=${digest}`);
      }
    }
  };
  for (const dir of roots) walk(dir);
  entries.sort();
  return entries.join('\n');
}

function buildBaselineHandle({
  unsealedRoot, sealedRoot, coldRuns, env,
  unsealedHead, sealedHead, sealedArtifactSnapshot,
}) {
  return {
    unsealedRoot,
    sealedRoot,
    coldRuns,
    assertUnchanged() {
      for (const [label, dir, expectedHead] of [
        ['unsealed', unsealedRoot, unsealedHead],
        ['sealed', sealedRoot, sealedHead],
      ]) {
        const head = runFixtureGit(dir, env, ['rev-parse', 'HEAD']).stdout.trim();
        if (head !== expectedHead) {
          throw new Error(`metric baseline template (${label}) HEAD mutated across tests`);
        }
        const status = runFixtureGit(dir, env, ['status', '--porcelain']).stdout.trim();
        if (status !== '') {
          throw new Error(`metric baseline template (${label}) dirty after tests: ${status}`);
        }
      }
      if (snapshotSealedArtifactDigests(sealedRoot) !== sealedArtifactSnapshot) {
        throw new Error('metric baseline template sealed report digests mutated across tests');
      }
    },
    cleanup() {
      removeRootIfCreated(sealedRoot);
      removeRootIfCreated(unsealedRoot);
    },
  };
}

export async function createSealedMetricBaseline({
  producers = PORTABLE_PRODUCERS,
  concurrency = BASELINE_CONCURRENCY,
  runProducer = runScriptAsync,
  onRootsCreated = null,
  createFixture = createMetricFixture,
} = {}) {
  let unsealedRoot = null;
  let sealedRoot = null;
  try {
    unsealedRoot = await createFixture();
    sealedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-provenance-sealed-'));
    fs.cpSync(unsealedRoot, sealedRoot, {recursive: true, verbatimSymlinks: true});
    if (typeof onRootsCreated === 'function') {
      await onRootsCreated({unsealedRoot, sealedRoot});
    }
    const env = fixtureEnvironment();
    const coldRuns = new Map();
    const runs = await runWithConcurrency(
      producers,
      concurrency,
      async (script) => {
        const result = await runProducer(sealedRoot, `scripts/${script}`);
        if (result.status !== 0) {
          throw new Error(
            `sealed baseline producer ${script} failed (${result.status}): ` +
            `${result.stdout}${result.stderr}`,
          );
        }
        return [script, result];
      },
    );
    for (const [script, result] of runs) coldRuns.set(script, result);
    const unsealedHead = runFixtureGit(unsealedRoot, env, ['rev-parse', 'HEAD']).stdout.trim();
    const sealedHead = runFixtureGit(sealedRoot, env, ['rev-parse', 'HEAD']).stdout.trim();
    const sealedArtifactSnapshot = snapshotSealedArtifactDigests(sealedRoot);
    return buildBaselineHandle({
      unsealedRoot,
      sealedRoot,
      coldRuns,
      env,
      unsealedHead,
      sealedHead,
      sealedArtifactSnapshot,
    });
  } catch (error) {
    removeRootIfCreated(sealedRoot);
    removeRootIfCreated(unsealedRoot);
    throw error;
  }
}

export function addComplexTest(root) {
  const file = path.join(root, 'test/subject.test.js');
  const previous = fs.statSync(file);
  const branches = Array.from({length: 13}, (_, index) =>
    `  if (value === ${index}) return ${index};`).join('\n');
  fs.writeFileSync(file, `export function branch(value) {\n${branches}\n  return -1;\n}\n` +
    Array.from({length: 30}, (_, index) => `export const value${index} = ${index};`).join('\n'));
  fs.utimesSync(file, previous.atime, previous.mtime);
}

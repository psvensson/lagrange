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

function runFixtureGit(cwd, env, args, spawnGitFn = spawnGit) {
  const result = spawnGitFn(args, {cwd, env, encoding: 'utf8'});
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

function mergeDefinedOptions(defaults, overrides) {
  const merged = {...defaults};
  if (!overrides) return merged;
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function invokeOptionalHook(hook, value) {
  if (typeof hook === 'function') hook(value);
}

function settleCleanupErrors(cleanupErrors, originalError) {
  if (cleanupErrors.length === 0) return cleanupErrors;
  if (originalError !== null && originalError !== undefined) {
    if (typeof originalError === 'object' && Object.isExtensible(originalError)) {
      originalError.cleanupErrors = Array.isArray(originalError.cleanupErrors) ?
        [...originalError.cleanupErrors, ...cleanupErrors] :
        cleanupErrors;
    }
    return cleanupErrors;
  }
  if (cleanupErrors.length === 1) throw cleanupErrors[0].error;
  const pathsSummary = cleanupErrors.map((entry) => entry.path).join(', ');
  const aggregate = new AggregateError(
    cleanupErrors.map((entry) => entry.error),
    `Failed to clean up ${cleanupErrors.length} fixture paths: ${pathsSummary}`,
  );
  aggregate.cleanupErrors = cleanupErrors;
  throw aggregate;
}

export function cleanupOwnedPaths(paths, options = {}) {
  const rmSync = options.rmSync ?? fs.rmSync;
  const originalError = options.originalError ?? null;
  const cleanupErrors = [];
  const seen = new Set();
  for (let index = paths.length - 1; index >= 0; index -= 1) {
    const targetPath = paths[index];
    if (!targetPath || seen.has(targetPath)) continue;
    seen.add(targetPath);
    try {
      rmSync(targetPath, {recursive: true, force: true});
    } catch (cleanupError) {
      cleanupErrors.push({path: targetPath, error: cleanupError});
    }
  }
  return settleCleanupErrors(cleanupErrors, originalError);
}

function attachCleanup(target, cleanupFn) {
  if (typeof target?.after === 'function') {
    target.after(cleanupFn);
  } else if (typeof target?.teardown === 'function') {
    target.teardown(cleanupFn);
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
  const rmSync = options?.rmSync ?? fs.rmSync;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-provenance-'));
  try {
    invokeOptionalHook(options?.onRootCreated, root);
    populateMetricFixtureFiles(root);
    invokeOptionalHook(options?.beforeGitInit, root);
    initMetricFixtureGit(root);
  } catch (error) {
    cleanupOwnedPaths([root], {rmSync, originalError: error});
    throw error;
  }
  attachCleanup(testContext, () => cleanupOwnedPaths([root], {rmSync}));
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

export function cloneMetricFixture(
  templateRoot, t, prefix = 'metric-provenance-copy-', options = {},
) {
  const rmSync = options.rmSync ?? fs.rmSync;
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    fs.cpSync(templateRoot, copyRoot, {recursive: true, verbatimSymlinks: true});
  } catch (error) {
    cleanupOwnedPaths([copyRoot], {rmSync, originalError: error});
    throw error;
  }
  attachCleanup(t, () => cleanupOwnedPaths([copyRoot], {rmSync}));
  return copyRoot;
}

const DEFAULT_SIBLING_WORKTREE_OPTIONS = Object.freeze({
  templateRoot: null,
  mkdtempSync: fs.mkdtempSync,
  spawnGitFn: spawnGit,
  symlinkSync: fs.symlinkSync,
  rmSync: fs.rmSync,
  onPrimaryCreated: null,
  onSiblingParentCreated: null,
  beforeSymlink: null,
});

function linkSiblingNodeModules(primaryRoot, siblingRoot, symlinkSync) {
  const siblingModules = path.join(siblingRoot, 'node_modules');
  if (!fs.existsSync(siblingModules)) {
    symlinkSync(
      fs.realpathSync(path.join(primaryRoot, 'node_modules')),
      siblingModules,
    );
  }
}

export function createSiblingWorktreeFixture(t, options) {
  const config = mergeDefinedOptions(DEFAULT_SIBLING_WORKTREE_OPTIONS, options);
  if (!config.templateRoot) {
    throw new TypeError('createSiblingWorktreeFixture requires templateRoot');
  }
  const ownedPaths = [];
  try {
    const primaryRoot = cloneMetricFixture(
      config.templateRoot, null, 'metric-provenance-copy-', {rmSync: config.rmSync},
    );
    ownedPaths.push(primaryRoot);
    invokeOptionalHook(config.onPrimaryCreated, primaryRoot);

    const siblingParent = config.mkdtempSync(
      path.join(os.tmpdir(), 'metric-provenance-sibling-'),
    );
    ownedPaths.push(siblingParent);
    invokeOptionalHook(config.onSiblingParentCreated, {primaryRoot, siblingParent});

    const siblingRoot = path.join(siblingParent, 'worktree');
    runFixtureGit(
      primaryRoot,
      fixtureEnvironment(),
      ['worktree', 'add', '--quiet', '--detach', siblingRoot, 'HEAD'],
      config.spawnGitFn,
    );

    const siblingModules = path.join(siblingRoot, 'node_modules');
    invokeOptionalHook(config.beforeSymlink, {
      primaryRoot, siblingParent, siblingRoot, siblingModules,
    });
    linkSiblingNodeModules(primaryRoot, siblingRoot, config.symlinkSync);

    const commonGitDir = path.join(primaryRoot, '.git');
    attachCleanup(t, () => cleanupOwnedPaths(ownedPaths, {rmSync: config.rmSync}));
    return {primaryRoot, siblingRoot, commonGitDir};
  } catch (error) {
    cleanupOwnedPaths(ownedPaths, {rmSync: config.rmSync, originalError: error});
    throw error;
  }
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
  unsealedRoot, sealedRoot, ownedPaths, rmSync, coldRuns, env,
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
    cleanup({originalError = null} = {}) {
      return cleanupOwnedPaths(ownedPaths, {rmSync, originalError});
    },
  };
}

const DEFAULT_BASELINE_OPTIONS = Object.freeze({
  producers: PORTABLE_PRODUCERS,
  concurrency: BASELINE_CONCURRENCY,
  runProducer: runScriptAsync,
  onRootsCreated: null,
  createFixture: createMetricFixture,
  rmSync: fs.rmSync,
});

export async function createSealedMetricBaseline(options) {
  const {
    producers, concurrency, runProducer, onRootsCreated, createFixture, rmSync,
  } = mergeDefinedOptions(DEFAULT_BASELINE_OPTIONS, options);
  const ownedPaths = [];
  try {
    const unsealedRoot = await createFixture();
    ownedPaths.push(unsealedRoot);
    const sealedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-provenance-sealed-'));
    ownedPaths.push(sealedRoot);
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
      ownedPaths,
      rmSync,
      coldRuns,
      env,
      unsealedHead,
      sealedHead,
      sealedArtifactSnapshot,
    });
  } catch (error) {
    cleanupOwnedPaths(ownedPaths, {rmSync, originalError: error});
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

// End-to-end tests for:
//   1. `npm run check` and `npm run check:daily` two-phase wrapper validation,
//      pre-phase-1 refusal of misspelled previews / mixed modes / invalid args,
//      and single shared base resolution across Phase 1 and Phase 2.
//   2. Effective-plan reuse in `push-gate-change-proof.js --explain` and the
//      execution banner (predecessor refusals, predecessor + retained union,
//      additive full-corpus obligations, duplication, and planned vs requested
//      placement reporting).
//   3. Genuinely read-only `npm run test:plan` and `npm run test:plan:json`
//      plus clear distinction from developer selection (`select-change-tests.js`).

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  formatCheckWorkflowHelp,
  parseCheckWorkflowArgs,
} from '../../scripts/checks/change-selection-cli.js';
import {
  CHECK_BASE_ENV,
  PROOF_MODE,
  PROOF_SCOPE_PATH,
  PUSH_FULL_CORPUS_ENV,
  RANGE_SOURCE,
  REFUSAL_RELEASE_PROOF_REQUIRED,
  REFUSAL_UNKNOWN_SCOPE,
  SELECTION_PRECISE,
  SELECTION_REFUSED,
  WORKSPACE_INJECTION_ENV,
  proofMachineryChanges,
} from '../../scripts/checks/change-selection-constants.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  IMPORT_GRAPH_PATH,
  IMPORT_GRAPH_SEAL_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {
  emitMachinePlan,
  renderDecision,
  runDecision,
} from '../../scripts/checks/push-gate-change-proof.js';
import {
  EXECUTION_ROUTE,
  buildEffectivePushProofPlan,
} from '../../scripts/checks/push-gate-effective-plan.js';
import {
  renderPushGateExecutionBanner,
  renderPushGateExplain,
  renderPushGatePlanSummary,
} from '../../scripts/checks/push-gate-plan-summary.js';
import {runCheckWorkflow} from '../../scripts/checks/run-check-workflow.js';
import {
  EXECUTION_SECTIONS_ENV,
  SECTION_KIND,
  appendExecutionSection,
  describeCheckout,
} from '../../scripts/test-execution-report.js';
import {buildManifest as buildPrimaryManifest}
  from '../../scripts/checks/test-primary-classification.js';
import {
  buildResourceManifest,
  resourceManifestDigest,
} from '../../scripts/checks/test-resource-classification.js';

const ROOT = process.cwd();
const UTF8 = 'utf8';
const NPM = 'npm';
const SEEDED_SCOPE_BYTES = `${JSON.stringify({
  sha: '1'.repeat(40),
  fullCorpus: false,
  kind: 'PRECISE',
  tests: 1,
  testPaths: ['test/sentinel.test.js'],
})}\n`;

const WORKFLOW_MODULE_FILES = Object.freeze([
  'scripts/entrypoint-identity.js',
  'scripts/checks/run-check-workflow.js',
  'scripts/checks/change-selection-cli.js',
  'scripts/checks/change-selection-constants.js',
  'scripts/checks/changed-paths.js',
  'scripts/checks/change-proof-string-collections.js',
  'scripts/checks/git-invocation.js',
  'scripts/checks/git-process-environment.js',
  'scripts/checks/test-resource-classification-constants.js',
]);

function cleanFixtureEnv(extra = {}) {
  const env = gitProcessEnvironment();
  for (const key of [CHECK_BASE_ENV, WORKSPACE_INJECTION_ENV, PUSH_FULL_CORPUS_ENV,
    'LAGRANGE_PLACEMENT']) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith('LAGRANGE_FLEET_')) delete env[key];
  }
  return {...env, ...extra};
}

function createNpmWorkflowFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-check-workflow-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  for (const relativePath of WORKFLOW_MODULE_FILES) {
    const dest = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.copyFileSync(path.join(ROOT, relativePath), dest);
  }

  const staticSentinel = path.join(dir, 'test-output', 'static-sentinel.ndjson');
  const workerSentinel = path.join(dir, 'test-output', 'worker-sentinel.ndjson');
  const scopePath = path.join(dir, PROOF_SCOPE_PATH);

  const writeSentinelScript = (relativePath, phaseName, sentinelPath) => {
    const dest = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.writeFileSync(
      dest,
      'import fs from \'node:fs\';\n' +
      'import path from \'node:path\';\n' +
      `const sentinel = ${JSON.stringify(sentinelPath)};\n` +
      'fs.mkdirSync(path.dirname(sentinel), {recursive: true});\n' +
      'fs.appendFileSync(sentinel, `${JSON.stringify({\n' +
      `  phase: ${JSON.stringify(phaseName)},\n` +
      '  argv: process.argv.slice(2),\n' +
      `  checkBase: process.env[${JSON.stringify(CHECK_BASE_ENV)}] ?? null,\n` +
      '})}\\n`, \'utf8\');\n' +
      `if (${JSON.stringify(phaseName)} === 'static' && process.env.FIXTURE_STATIC_EXIT) {\n` +
      '  process.exit(Number(process.env.FIXTURE_STATIC_EXIT));\n' +
      '}\n' +
      `if (${JSON.stringify(phaseName)} !== 'static' && process.env.FIXTURE_PHASE2_EXIT) {\n` +
      '  process.exit(Number(process.env.FIXTURE_PHASE2_EXIT));\n' +
      '}\n',
      UTF8,
    );
  };

  writeSentinelScript('scripts/check-fast-static.js', 'static', staticSentinel);
  writeSentinelScript('scripts/select-change-tests.js', 'developer', workerSentinel);
  writeSentinelScript('scripts/checks/push-gate-change-proof.js', 'daily', workerSentinel);

  fs.writeFileSync(path.join(dir, '.gitignore'), 'test-output/\nnode_modules\n', UTF8);
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({
      name: 'lagrange-check-workflow-fixture',
      type: 'module',
      scripts: {
        'test': 'node scripts/select-change-tests.js',
        'check': 'node scripts/checks/run-check-workflow.js developer',
        'check:daily': 'node scripts/checks/run-check-workflow.js daily',
      },
    }, null, 2)}\n`,
    UTF8,
  );
  fs.writeFileSync(path.join(dir, 'README.md'), '# base\n', UTF8);

  const git = (args) => execGit(
    args, {cwd: dir, encoding: UTF8, env: gitProcessEnvironment()},
  ).trim();
  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'fixture']);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'base commit']);
  const baseSha = git(['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(dir, 'README.md'), '# head\n', UTF8);
  git(['add', 'README.md']);
  git(['commit', '--quiet', '-m', 'head commit']);
  const headSha = git(['rev-parse', 'HEAD']);

  fs.mkdirSync(path.dirname(scopePath), {recursive: true});
  fs.writeFileSync(scopePath, SEEDED_SCOPE_BYTES, UTF8);

  const resetSentinels = () => {
    fs.rmSync(staticSentinel, {force: true});
    fs.rmSync(workerSentinel, {force: true});
    fs.writeFileSync(scopePath, SEEDED_SCOPE_BYTES, UTF8);
  };
  const readEntries = (file) => {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, UTF8)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  return {
    dir,
    baseSha,
    headSha,
    scopePath,
    staticSentinel,
    workerSentinel,
    resetSentinels,
    readStatic: () => readEntries(staticSentinel),
    readWorkers: () => readEntries(workerSentinel),
  };
}

function createDisposableGateRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-gate-explain-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  fs.writeFileSync(path.join(dir, '.gitignore'), 'test-output/\nnode_modules\n', UTF8);
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n', UTF8);
  fs.mkdirSync(path.join(dir, 'test/shards'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'test/manifests'), {recursive: true});
  fs.mkdirSync(path.join(dir, path.dirname(IMPORT_GRAPH_PATH)), {recursive: true});
  fs.mkdirSync(path.join(dir, 'src/cli'), {recursive: true});

  const testFiles = [
    'test/alpha.test.js',
    'test/beta.test.js',
    'test/gamma.test.js',
  ];
  for (const file of testFiles) {
    fs.writeFileSync(
      path.join(dir, file),
      'import assert from \'node:assert/strict\';\nimport {test} from \'node:test\';\ntest(\'ok\', () => assert.ok(true));\n',
      UTF8,
    );
  }
  for (const srcRel of [
    'src/utils/canonical-json-data.js',
    'src/boot/node-runtime-support.js',
    'src/diagnostics/source-fingerprint.js',
  ]) {
    const dest = path.join(dir, srcRel);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.copyFileSync(path.join(ROOT, srcRel), dest);
  }
  fs.mkdirSync(path.join(dir, 'examples/service-data-affinity'), {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'examples/service-data-affinity/run-movielens-3node-e2e.js'),
    'export {};\n',
    UTF8,
  );
  fs.writeFileSync(path.join(dir, 'src/cli/sample.js'), 'export const value = 1;\n', UTF8);

  const digests = {
    sourceDigest: 'fixture',
    producerInputDigest: 'fixture',
    resolverStateDigest: 'fixture',
    snapshotDigest: 'fixture',
  };
  fs.writeFileSync(
    path.join(dir, 'test/shards/safety-spine.json'),
    `${JSON.stringify({tests: ['test/alpha.test.js', 'test/beta.test.js']})}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'test/shards/impact-contracts.json'),
    `${JSON.stringify({
      schemaVersion: 2,
      id: 'impact-contracts',
      description: 'Disposable fixture contract registry',
      contracts: {
        'fixture-cli-contract': {
          description: 'Fixture contract for CLI sample',
          owners: ['src/cli/sample.js', 'test/shards/safety-spine.json'],
          tests: ['test/beta.test.js'],
        },
      },
      coupledPairs: {
        'fixture-coupled-pair': {
          description: 'Fixture coupled pair',
          endpoints: [
            {id: 'endpoint-a', owners: ['src/cli/sample.js']},
            {id: 'endpoint-b', owners: ['test/shards/safety-spine.json']},
          ],
          contract: 'fixture-cli-contract',
          witnessTests: ['test/beta.test.js'],
        },
      },
    }, null, 2)}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'test/shards/primary-classes.json'),
    `${JSON.stringify(buildPrimaryManifest(dir), null, 2)}\n`,
    UTF8,
  );
  const resourceManifest = buildResourceManifest(dir);
  resourceManifest.classes['test/alpha.test.js'] = 'ordinary';
  resourceManifest.classes['test/beta.test.js'] = 'cpu-heavy';
  resourceManifest.classes['test/gamma.test.js'] = 'exclusive';
  resourceManifest.counts = {
    'ordinary': 1, 'cpu-heavy': 1, 'external-toolchain': 0, 'exclusive': 1,
  };
  resourceManifest.digest = resourceManifestDigest(resourceManifest.classes);
  fs.writeFileSync(
    path.join(dir, 'test/shards/resource-classes.json'),
    `${JSON.stringify(resourceManifest, null, 2)}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'test/shards/subsystem-classes.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      classes: {
        'test/alpha.test.js': 'cli-tooling',
        'test/beta.test.js': 'cli-tooling',
        'test/gamma.test.js': 'test-infrastructure',
      },
      observations: {
        'test/alpha.test.js': {files: [], dirs: [], scripts: []},
        'test/beta.test.js': {files: [], dirs: [], scripts: []},
        'test/gamma.test.js': {files: [], dirs: [], scripts: []},
      },
    })}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, IMPORT_GRAPH_PATH),
    `${JSON.stringify({schemaVersion: 1, importers: {}, ...digests})}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, IMPORT_GRAPH_SEAL_PATH),
    `${JSON.stringify({importGraphSchemaVersion: 1, ...digests})}\n`,
    UTF8,
  );
  fs.copyFileSync(
    path.join(ROOT, 'test/manifests/project-hardening-proof-postpush-manifest.json'),
    path.join(dir, 'test/manifests/project-hardening-proof-postpush-manifest.json'),
  );
  fs.writeFileSync(
    path.join(dir, 'test/manifests/developer-smoke-proof-manifest.json'),
    `${JSON.stringify({commands: [{id: 'beta', argv: ['test/beta.test.js']}]})}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({
      name: 'lagrange-gate-explain-fixture',
      type: 'module',
      engines: {node: '>=22.20.0 <23.0.0'},
      scripts: {
        'test': 'node --preserve-symlinks-main scripts/select-change-tests.js',
        'test:all': 'node scripts/run-classified-test-files.js --primary unit',
        'test:plan': 'node --preserve-symlinks-main scripts/checks/push-gate-change-proof.js --plan-summary',
        'test:plan:json': 'node --preserve-symlinks-main scripts/checks/push-gate-change-proof.js --plan-json',
      },
    }, null, 2)}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'package-lock.json'),
    `${JSON.stringify({lockfileVersion: 3, packages: {'': {}}})}\n`,
    UTF8,
  );

  // Commit symlink to scripts so `git archive <base> -- package.json scripts src`
  // can extract a real predecessor machinery tree in predecessor-refusal CLI tests.
  fs.symlinkSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'));
  const git = (args) => execGit(
    args, {cwd: dir, encoding: UTF8, env: gitProcessEnvironment()},
  ).trim();
  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'fixture']);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);

  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const scopePath = path.join(dir, PROOF_SCOPE_PATH);
  fs.mkdirSync(path.dirname(scopePath), {recursive: true});
  fs.writeFileSync(scopePath, SEEDED_SCOPE_BYTES, UTF8);

  const env = cleanFixtureEnv({
    [WORKSPACE_INJECTION_ENV]: 'node_modules',
  });
  return {dir, baseSha, scopePath, env, git};
}

test('run-check-workflow is classified as selection-machinery in PROOF_MACHINERY_RULES', () => {
  assert.deepEqual(
    proofMachineryChanges(['scripts/checks/run-check-workflow.js']),
    ['changed selection-machinery: scripts/checks/run-check-workflow.js'],
  );
});

test('real npm run check and npm run check:daily refuse misspelled previews, mixed modes, invalid args, and unresolvable bases BEFORE Phase 1 with zero static work, zero workers, and intact proof-scope.json', (t) => {
  const fx = createNpmWorkflowFixture(t);
  const env = cleanFixtureEnv();

  const cases = [
    {route: 'check', args: ['--dry-run'], hint: /npm test -- --explain/u},
    {route: 'check', args: ['--dryrun'], hint: /npm run test:plan/u},
    {route: 'check', args: ['--plan'], hint: /npm run test:plan/u},
    {route: 'check', args: ['--preview'], hint: /npm run test:plan/u},
    {route: 'check', args: ['--explain'], hint: /does not accept --explain.*npm test -- --explain/su},
    {route: 'check', args: ['--list'], hint: /does not accept --list.*npm test -- --list/su},
    {route: 'check', args: ['--head', 'HEAD'], hint: /does not accept --head/u},
    {route: 'check', args: ['--plan-summary'], hint: /does not accept --plan-summary.*npm run test:plan/su},
    {route: 'check', args: ['--plan-json'], hint: /does not accept --plan-json.*npm run test:plan:json/su},
    {route: 'check', args: ['--base', fx.baseSha, '--explain'], hint: /does not accept --explain/u},
    {route: 'check', args: ['--base', fx.baseSha, '--list'], hint: /does not accept --list/u},
    {route: 'check', args: ['--base'], hint: /missing value for --base/u},
    {route: 'check', args: ['--base', '--help'], hint: /missing value for --base/u},
    {route: 'check', args: ['--base='], hint: /missing value for --base/u},
    {route: 'check', args: ['--base', fx.baseSha, '--base', fx.headSha], hint: /duplicate option --base/u},
    {route: 'check', args: ['--help=1'], hint: /boolean flag does not take a value/u},
    {route: 'check', args: ['test/alpha.test.js'], hint: /unexpected positional argument/u},
    {route: 'check', args: ['--', 'test/alpha.test.js'], hint: /unexpected positional argument/u},
    {route: 'check', args: ['--'], hint: /unexpected argument separator/u},
    {route: 'check', args: ['--base', 'nonexistent-ref-xyz'], hint: /does not name a commit/u},

    {route: 'check:daily', args: ['--dry-run'], hint: /npm run test:plan/u},
    {route: 'check:daily', args: ['--plan'], hint: /npm run test:plan/u},
    {route: 'check:daily', args: ['--preview'], hint: /npm run test:plan/u},
    {route: 'check:daily', args: ['--plan-summary'], hint: /does not accept --plan-summary.*npm run test:plan/su},
    {route: 'check:daily', args: ['--plan-json'], hint: /does not accept --plan-json.*npm run test:plan:json/su},
    {route: 'check:daily', args: ['--explain'], hint: /does not accept --explain.*push-gate-change-proof\.js --explain/su},
    {route: 'check:daily', args: ['--list'], hint: /does not accept --list.*npm test -- --list/su},
    {route: 'check:daily', args: ['--head', 'HEAD'], hint: /does not accept --head/u},
    {route: 'check:daily', args: ['--base', fx.baseSha, '--plan-summary'], hint: /does not accept --plan-summary/u},
    {route: 'check:daily', args: ['--base', fx.baseSha, '--explain'], hint: /does not accept --explain/u},
    {route: 'check:daily', args: ['--plan-summary=true'], hint: /does not accept --plan-summary/u},
    {route: 'check:daily', args: ['--base', '0'.repeat(40)], hint: /does not name a commit/u},
  ];

  for (const entry of cases) {
    fx.resetSentinels();
    const res = spawnSync(NPM, ['run', '-s', entry.route, '--', ...entry.args], {
      cwd: fx.dir,
      encoding: UTF8,
      env,
    });
    assert.equal(res.status, 1, `expected exit 1 for npm run ${entry.route} -- ${entry.args.join(' ')}`);
    assert.deepEqual(fx.readStatic(), [],
      `Phase 1 static work must NEVER start for npm run ${entry.route} -- ${entry.args.join(' ')}`);
    assert.deepEqual(fx.readWorkers(), [],
      `Phase 2 worker must NEVER start for npm run ${entry.route} -- ${entry.args.join(' ')}`);
    assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES,
      `proof-scope.json must stay untouched for npm run ${entry.route} -- ${entry.args.join(' ')}`);
    assert.match(res.stderr, entry.hint,
      `expected actionable hint for npm run ${entry.route} -- ${entry.args.join(' ')}; got:\n${res.stderr}`);
  }

  // Help exits 0 with zero static work, zero workers, and intact proof-scope.json.
  for (const [route, pattern] of [
    ['check', /npm run check.*npm test -- --explain/su],
    ['check:daily', /npm run check:daily.*npm run test:plan/su],
  ]) {
    for (const helpFlag of ['--help', '-h']) {
      fx.resetSentinels();
      const res = spawnSync(NPM, ['run', '-s', route, '--', helpFlag], {
        cwd: fx.dir,
        encoding: UTF8,
        env,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, pattern);
      assert.deepEqual(fx.readStatic(), []);
      assert.deepEqual(fx.readWorkers(), []);
      assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);
    }
  }
});

test('real npm run check and npm run check:daily resolve ONE shared base for both Phase 1 and Phase 2 and stop immediately on Phase 1 failure', (t) => {
  const fx = createNpmWorkflowFixture(t);

  // Explicit --base (both full SHA and symbolic HEAD~1) overrides ambient LAGRANGE_CHECK_BASE
  // and delivers the EXACT same pinned commit SHA to BOTH Phase 1 and Phase 2.
  for (const [route, expectedPhase2] of [['check', 'developer'], ['check:daily', 'daily']]) {
    for (const baseArg of [fx.baseSha, 'HEAD~1']) {
      fx.resetSentinels();
      const res = spawnSync(NPM, ['run', '-s', route, '--', '--base', baseArg], {
        cwd: fx.dir,
        encoding: UTF8,
        env: cleanFixtureEnv({[CHECK_BASE_ENV]: fx.headSha}),
      });
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const staticCalls = fx.readStatic();
      const workerCalls = fx.readWorkers();
      assert.equal(staticCalls.length, 1);
      assert.equal(workerCalls.length, 1);
      assert.deepEqual(staticCalls[0], {
        phase: 'static',
        argv: ['--base', fx.baseSha],
        checkBase: fx.baseSha,
      });
      assert.deepEqual(workerCalls[0], {
        phase: expectedPhase2,
        argv: ['--base', fx.baseSha],
        checkBase: fx.baseSha,
      });
    }

    // Without --base, ambient LAGRANGE_CHECK_BASE is resolved once and shared identically.
    fx.resetSentinels();
    const byEnv = spawnSync(NPM, ['run', '-s', route], {
      cwd: fx.dir,
      encoding: UTF8,
      env: cleanFixtureEnv({[CHECK_BASE_ENV]: 'HEAD~1'}),
    });
    assert.equal(byEnv.status, 0, byEnv.stderr || byEnv.stdout);
    assert.deepEqual(fx.readStatic(), [{phase: 'static', argv: [], checkBase: fx.baseSha}]);
    assert.deepEqual(fx.readWorkers(), [{phase: expectedPhase2, argv: [], checkBase: fx.baseSha}]);

    // Worktree-only (no --base, no LAGRANGE_CHECK_BASE, no origin/main): both phases see null base.
    fx.resetSentinels();
    const worktreeOnly = spawnSync(NPM, ['run', '-s', route], {
      cwd: fx.dir,
      encoding: UTF8,
      env: cleanFixtureEnv(),
    });
    assert.equal(worktreeOnly.status, 0, worktreeOnly.stderr || worktreeOnly.stdout);
    assert.deepEqual(fx.readStatic(), [{phase: 'static', argv: [], checkBase: null}]);
    assert.deepEqual(fx.readWorkers(), [{phase: expectedPhase2, argv: [], checkBase: null}]);

    // Phase 1 failure stops immediately and NEVER spawns Phase 2.
    fx.resetSentinels();
    const staticFailed = spawnSync(NPM, ['run', '-s', route, '--', '--base', fx.baseSha], {
      cwd: fx.dir,
      encoding: UTF8,
      env: cleanFixtureEnv({FIXTURE_STATIC_EXIT: '7'}),
    });
    assert.equal(staticFailed.status, 7);
    assert.equal(fx.readStatic().length, 1);
    assert.deepEqual(fx.readWorkers(), [], 'Phase 2 must never start when Phase 1 fails');
  }

  // Invalid ambient LAGRANGE_CHECK_BASE fails closed BEFORE Phase 1.
  fx.resetSentinels();
  const badEnv = spawnSync(NPM, ['run', '-s', 'check:daily'], {
    cwd: fx.dir,
    encoding: UTF8,
    env: cleanFixtureEnv({[CHECK_BASE_ENV]: 'not-a-commit-ref'}),
  });
  assert.equal(badEnv.status, 1);
  assert.deepEqual(fx.readStatic(), []);
  assert.deepEqual(fx.readWorkers(), []);
  assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);
});

test('runCheckWorkflow unit control rejects missing/unknown modes and surfaces spawn errors cleanly', () => {
  const errLines = [];
  const outLines = [];
  let spawns = 0;
  const spySpawn = () => {
    spawns += 1;
    return {status: 0};
  };
  assert.equal(
    runCheckWorkflow([], {spawn: spySpawn, writeErr: (t) => errLines.push(t)}),
    1,
  );
  assert.equal(
    runCheckWorkflow(['release'], {spawn: spySpawn, writeErr: (t) => errLines.push(t)}),
    1,
  );
  assert.equal(spawns, 0);
  assert.match(errLines.join(''), /unknown check workflow mode/u);

  assert.equal(
    runCheckWorkflow(['daily', '--help'], {
      spawn: spySpawn,
      writeOut: (t) => outLines.push(t),
    }),
    0,
  );
  assert.equal(spawns, 0);
  assert.equal(outLines.join(''), formatCheckWorkflowHelp('daily'));

  const spawnErrLines = [];
  const errored = runCheckWorkflow(['developer'], {
    resolveBase: () => ({ok: true, base: null, explicit: false, source: RANGE_SOURCE.WORKTREE}),
    spawn: () => ({error: new Error('spawn-enoent'), status: null}),
    writeErr: (t) => spawnErrLines.push(t),
  });
  assert.equal(errored, 1);
  assert.match(spawnErrLines.join(''), /spawn-enoent/u);
  assert.equal(parseCheckWorkflowArgs('developer', ['--base=abc']).base, 'abc');
});

test('effective push-gate explain and execution banner surface predecessor refusals, predecessor + retained union, additive full-corpus obligations, duplication, and planned vs requested placement', async (t) => {
  const fx = createDisposableGateRepo(t);
  const resourceClasses = {
    'test/alpha.test.js': 'ordinary',
    'test/beta.test.js': 'cpu-heavy',
    'test/gamma.test.js': 'exclusive',
  };
  const estimateStub = (_root, files) => ({
    lanes: [{lane: 'ordinary', jobs: 2, fileCount: files.length, estimatedMs: files.length * 100, unknownCount: 0}],
    totalEstimatedMs: files.length * 100,
    unknownCount: 0,
  });

  const machineryPlan = {
    kind: SELECTION_PRECISE,
    inert: false,
    refusalCode: null,
    refusals: [],
    changedPaths: ['scripts/checks/push-gate-change-proof.js'],
    spineCount: 1,
    selectedCount: 1,
    tests: [{path: 'test/alpha.test.js', reasons: ['changed-test']}],
    runLiveE2e: false,
  };
  const baseRange = {base: fx.baseSha, source: RANGE_SOURCE.FLAG};
  const dailyDecision = {mode: PROOF_MODE.CHANGE_PROOF, reasons: []};

  // 1. Predecessor refusal (deleted curated test): --explain exits 1 and names refusal with zero cleanup leaks.
  let removedDeletedPred = false;
  let deletedOutput = '';
  const deletedEffective = await emitMachinePlan({
    checkoutRoot: fx.dir,
    range: baseRange,
    records: [{status: 'modified', oldPath: null, path: 'scripts/checks/push-gate-change-proof.js'}],
    plan: machineryPlan,
    decision: dailyDecision,
    loadPredecessorFn: async () => ({
      predecessor: {
        base: fx.baseSha,
        directory: fx.dir,
        hasPlacedRunner: true,
        hasProgressSupport: true,
        retained: {
          required: [],
          outstanding: ['test/deleted-spine.test.js (test/shards/safety-spine.json)'],
        },
        plan: () => ({tests: [{path: 'test/beta.test.js'}], runLiveE2e: false, refusals: []}),
        planTestPaths: (p) => p.tests.map((e) => e.path),
        remove: () => {
          removedDeletedPred = true;
        },
      },
    }),
    buildPlan: (args) => buildEffectivePushProofPlan({...args, estimateLanes: estimateStub}),
    format: (effective) => renderPushGateExplain(
      renderDecision(baseRange, machineryPlan, dailyDecision),
      effective,
      {resourceClasses, requestedPlacement: 'auto'},
    ),
    write: (text) => {
      deletedOutput += text;
    },
  });
  assert.equal(removedDeletedPred, true, 'predecessor temp extraction must always be removed');
  assert.equal(deletedEffective.ok, false);
  assert.equal(deletedEffective.exitCode, 1, 'predecessor refusal must exit 1 in --explain');
  assert.equal(deletedEffective.route, EXECUTION_ROUTE.REFUSED);
  assert.match(deletedOutput, /effective route: refused/u);
  assert.match(deletedOutput, /deleted predecessor obligations: test\/deleted-spine\.test\.js/u);
  assert.match(deletedOutput, /predecessor refusal: .*deleted by the candidate/u);
  assert.match(deletedOutput, /effective refusal \(PREDECESSOR_REFUSED\):/u);
  assert.match(deletedOutput, /planned placement: none \(refused\); requested-placement: auto/u);
  assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);

  // 2. Predecessor selection refusal (predecessor refuses selection): exits 1 and names refusal.
  let predSelectionRefusalOut = '';
  const predSelectionRefusal = await emitMachinePlan({
    checkoutRoot: fx.dir,
    range: baseRange,
    records: [{status: 'modified', oldPath: null, path: 'scripts/checks/push-gate-change-proof.js'}],
    plan: machineryPlan,
    decision: dailyDecision,
    loadPredecessorFn: async () => ({
      predecessor: {
        base: fx.baseSha,
        directory: fx.dir,
        hasPlacedRunner: false,
        hasProgressSupport: false,
        retained: {required: [], outstanding: []},
        plan: () => ({
          kind: SELECTION_REFUSED,
          refusalCode: REFUSAL_UNKNOWN_SCOPE,
          refusals: ['SAFE TEST SCOPE UNKNOWN: unmapped.xyz'],
          tests: [],
        }),
        planTestPaths: () => [],
        remove: () => {},
      },
    }),
    buildPlan: (args) => buildEffectivePushProofPlan({...args, estimateLanes: estimateStub}),
    format: (effective) => renderPushGateExplain(
      renderDecision(baseRange, machineryPlan, dailyDecision),
      effective,
      {resourceClasses, requestedPlacement: 'local'},
    ),
    write: (text) => {
      predSelectionRefusalOut += text;
    },
  });
  assert.equal(predSelectionRefusal.exitCode, 1);
  assert.match(predSelectionRefusalOut, /predecessor refusal: the predecessor refuses the selection: UNKNOWN_SCOPE/u);
  assert.match(predSelectionRefusalOut, /requested-placement: local/u);

  // 3. Predecessor + retained tests: reports candidate, predecessor-selected, retained,
  //    unique effective counts, combined lane counts, live checks, and planned vs requested placement.
  const predecessorWithRetained = {
    base: fx.baseSha,
    directory: fx.dir,
    hasPlacedRunner: true,
    hasProgressSupport: true,
    retained: {required: ['test/gamma.test.js'], outstanding: []},
    plan: () => ({tests: [{path: 'test/beta.test.js'}], runLiveE2e: true, refusals: []}),
    planTestPaths: (p) => p.tests.map((e) => e.path),
  };

  const placedEffective = buildEffectivePushProofPlan({
    root: fx.dir,
    range: baseRange,
    plan: machineryPlan,
    decision: dailyDecision,
    predecessor: predecessorWithRetained,
    describeCheckoutFn: () => ({head: fx.baseSha, tree: 'a'.repeat(40), clean: true}),
    closureCheck: () => ({identical: true}),
    estimateLanes: estimateStub,
  });
  assert.equal(placedEffective.exitCode, 0);
  assert.equal(placedEffective.route, EXECUTION_ROUTE.PREDECESSOR_PLACED);
  const placedExplain = renderPushGateExplain(
    renderDecision(baseRange, machineryPlan, dailyDecision),
    placedEffective,
    {resourceClasses, requestedPlacement: 'auto'},
  );
  assert.match(placedExplain, /effective route: predecessor-placed/u);
  assert.match(placedExplain, /effective tests: 3 unique \(1 candidate, 1 predecessor-selected, 1 retained, 0 additive full-corpus\)/u);
  assert.match(placedExplain, /effective lanes: exclusive=1, external-toolchain=0, cpu-heavy=1, ordinary=1/u);
  assert.match(placedExplain, /planned placement: eligible for placement \(execution-closure-identical\); requested-placement: auto/u);
  assert.match(placedExplain, /live checks: movielens-3node/u);

  const localEffective = buildEffectivePushProofPlan({
    root: fx.dir,
    range: baseRange,
    plan: machineryPlan,
    decision: dailyDecision,
    predecessor: predecessorWithRetained,
    describeCheckoutFn: () => ({head: fx.baseSha, tree: 'a'.repeat(40), clean: true}),
    closureCheck: () => ({identical: false, reason: 'closure-changed: scripts/run-test-files.js'}),
    estimateLanes: estimateStub,
  });
  assert.equal(localEffective.route, EXECUTION_ROUTE.PREDECESSOR_LOCAL);
  const localExplain = renderPushGateExplain(
    renderDecision(baseRange, machineryPlan, dailyDecision),
    localEffective,
    {resourceClasses, requestedPlacement: 'auto'},
  );
  assert.match(localExplain, /effective route: predecessor-local/u);
  assert.match(localExplain, /planned placement: local execution \(closure-changed: scripts\/run-test-files\.js\); requested-placement: auto/u);

  // Banner uses effective tests (NOT candidate-only) and separates planned route/placement from requested placement.
  const localBanner = renderPushGateExecutionBanner(localEffective, {
    resourceClasses,
    requestedPlacement: 'auto',
  });
  assert.match(localBanner, /planned-route: predecessor-local; effective-tests: 3 unique \(1 candidate, 1 predecessor-selected, 1 retained, 0 additive full-corpus\)/u);
  assert.match(localBanner, /effective-lanes: exclusive=1, external-toolchain=0, cpu-heavy=1, ordinary=1; planned-placement: local execution \(closure-changed: scripts\/run-test-files\.js\); requested-placement: auto/u);

  // 4. Additive LAGRANGE_PUSH_FULL_CORPUS=1: reports additive full-corpus count, combined lanes, and duplication required!
  const fullDecision = {
    mode: PROOF_MODE.FULL_CORPUS,
    reasons: [`operator: ${PUSH_FULL_CORPUS_ENV} is set`],
  };
  const ordinaryPlan = {
    kind: SELECTION_PRECISE,
    inert: false,
    refusalCode: null,
    refusals: [],
    changedPaths: ['src/cli/sample.js'],
    spineCount: 1,
    selectedCount: 1,
    tests: [{path: 'test/alpha.test.js', reasons: ['direct-importer']}],
    runLiveE2e: true,
  };
  const fullEffective = buildEffectivePushProofPlan({
    root: fx.dir,
    range: baseRange,
    plan: ordinaryPlan,
    decision: fullDecision,
    corpusFilesFn: () => ['test/alpha.test.js', 'test/beta.test.js', 'test/gamma.test.js'],
    estimateLanes: estimateStub,
  });
  assert.equal(fullEffective.exitCode, 0);
  assert.equal(fullEffective.route, EXECUTION_ROUTE.FULL_CORPUS);
  assert.deepEqual(fullEffective.tests.fullCorpus, [
    'test/alpha.test.js', 'test/beta.test.js', 'test/gamma.test.js',
  ]);
  assert.equal(fullEffective.staticObligations.duplicationRequired, true);
  const fullExplain = renderPushGateExplain(
    renderDecision(baseRange, ordinaryPlan, fullDecision),
    fullEffective,
    {resourceClasses, requestedPlacement: 'local'},
  );
  assert.match(fullExplain, /effective route: full-corpus/u);
  assert.match(fullExplain, /effective tests: 3 unique \(1 candidate, 0 predecessor-selected, 0 retained, 3 additive full-corpus\)/u);
  assert.match(fullExplain, /effective lanes: exclusive=1, external-toolchain=0, cpu-heavy=1, ordinary=1/u);
  assert.match(fullExplain, /duplication check: required/u);
  assert.match(fullExplain, /planned placement: classified-runner \(per-batch placement decided at dispatch\); requested-placement: local/u);

  const fullSummary = renderPushGatePlanSummary(fullEffective, {
    baseCommit: fx.baseSha,
    exactCheckout: true,
    checkoutRoot: fx.dir,
  });
  assert.match(fullSummary, /1 candidate, 0 predecessor-selected, 0 retained, 3 additive full-corpus, 3 unique effective/u);
  assert.match(fullSummary, /Duplication check in the change proof: required/u);

  // 5. Unsatisfied release-proof refusal exits 1 in effective explain.
  const releasePlan = {
    kind: SELECTION_REFUSED,
    inert: false,
    refusalCode: REFUSAL_RELEASE_PROOF_REQUIRED,
    refusals: ['Dockerfile alters shipped surface'],
    changedPaths: ['Dockerfile'],
    spineCount: 1,
    selectedCount: 0,
    tests: [],
    runLiveE2e: true,
  };
  const releaseEffective = buildEffectivePushProofPlan({
    root: fx.dir,
    range: baseRange,
    plan: releasePlan,
    decision: {mode: PROOF_MODE.FULL_CORPUS, reasons: ['selection refused: RELEASE_PROOF_REQUIRED']},
    releaseProofCheck: () => false,
    estimateLanes: estimateStub,
  });
  assert.equal(releaseEffective.exitCode, 1);
  assert.equal(releaseEffective.route, EXECUTION_ROUTE.REFUSED);
});

test('real CLI push-gate --explain, npm run test:plan, and npm run test:plan:json are strictly read-only, reflect LAGRANGE_PUSH_FULL_CORPUS=1, and stay distinct from select-change-tests', (t) => {
  const fx = createDisposableGateRepo(t);
  const statusBefore = fx.git(['status', '--porcelain']);

  // 1. npm run test:plan and npm run test:plan:json on clean HEAD: strictly read-only.
  const planSummary = spawnSync(NPM, ['run', '-s', 'test:plan', '--', '--base', fx.baseSha], {
    cwd: fx.dir,
    encoding: UTF8,
    env: fx.env,
  });
  assert.equal(planSummary.status, 0, planSummary.stderr || planSummary.stdout);
  assert.match(planSummary.stdout, /Publication proof preview \(read-only\)/u);
  assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);

  const planJson = spawnSync(NPM, ['run', '-s', 'test:plan:json', '--', '--base', fx.baseSha], {
    cwd: fx.dir,
    encoding: UTF8,
    env: fx.env,
  });
  assert.equal(planJson.status, 0, planJson.stderr || planJson.stdout);
  const parsedJson = JSON.parse(planJson.stdout);
  assert.equal(parsedJson.ok, true);
  assert.equal(parsedJson.route, EXECUTION_ROUTE.INERT);
  assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);

  // 2. Real CLI --explain with LAGRANGE_PUSH_FULL_CORPUS=1 on an ordinary source edit:
  //    reports additive full-corpus, all 3 lane-classified corpus tests, duplication required,
  //    and leaves proof-scope.json untouched.
  fs.writeFileSync(path.join(fx.dir, 'src/cli/sample.js'), 'export const value = 2;\n', UTF8);
  const fullExplain = spawnSync(
    process.execPath,
    ['--preserve-symlinks-main', 'scripts/checks/push-gate-change-proof.js', '--base', fx.baseSha, '--explain'],
    {
      cwd: fx.dir,
      encoding: UTF8,
      env: {...fx.env, [PUSH_FULL_CORPUS_ENV]: '1', LAGRANGE_PLACEMENT: 'local'},
    },
  );
  assert.equal(fullExplain.status, 0, fullExplain.stderr || fullExplain.stdout);
  assert.match(fullExplain.stdout, /proof range:/u);
  assert.match(fullExplain.stdout, /test stage: full-corpus/u);
  assert.match(fullExplain.stdout, /effective route: full-corpus/u);
  assert.match(fullExplain.stdout, /3 additive full-corpus/u);
  assert.match(fullExplain.stdout, /effective lanes: exclusive=1, external-toolchain=0, cpu-heavy=1, ordinary=1/u);
  assert.match(fullExplain.stdout, /duplication check: required/u);
  assert.match(fullExplain.stdout, /requested-placement: local/u);
  assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);

  // 3. Developer selection (`select-change-tests.js --explain` & `--list`) stays distinct from daily gate.
  const devExplain = spawnSync(
    process.execPath,
    ['--preserve-symlinks-main', 'scripts/select-change-tests.js', '--base', fx.baseSha, '--explain'],
    {cwd: fx.dir, encoding: UTF8, env: fx.env},
  );
  assert.equal(devExplain.status, 0, devExplain.stderr || devExplain.stdout);
  assert.match(devExplain.stdout, /^changed:/mu);
  assert.match(devExplain.stdout, /^subsystems:/mu);
  assert.doesNotMatch(devExplain.stdout, /\[push-gate-change-proof\]|Publication proof preview/u);
  assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);

  const devList = spawnSync(
    process.execPath,
    ['--preserve-symlinks-main', 'scripts/select-change-tests.js', '--base', fx.baseSha, '--list'],
    {cwd: fx.dir, encoding: UTF8, env: fx.env},
  );
  assert.equal(devList.status, 0, devList.stderr || devList.stdout);
  assert.match(devList.stdout, /test\/alpha\.test\.js/u);
  assert.match(devList.stdout, /test\/beta\.test\.js/u);
  assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);

  // Restore src/cli/sample.js and confirm zero unexpected checkout mutations.
  fs.writeFileSync(path.join(fx.dir, 'src/cli/sample.js'), 'export const value = 1;\n', UTF8);
  assert.equal(fx.git(['status', '--porcelain']), statusBefore);
});

test('real CLI push-gate --explain fails closed on predecessor refusal and cleans up temporary extraction without touching proof-scope.json', (t) => {
  const fx = createDisposableGateRepo(t);
  // Delete a curated safety-spine test and drop it from safety-spine.json while keeping its
  // subsystem-classes entry (so candidate selection stays CHANGE_PROOF and reaches predecessor
  // loading, where the base predecessor refuses because the curated obligation was deleted!).
  fs.writeFileSync(
    path.join(fx.dir, 'test/shards/safety-spine.json'),
    `${JSON.stringify({tests: ['test/beta.test.js']})}\n`,
    UTF8,
  );
  fs.rmSync(path.join(fx.dir, 'test/alpha.test.js'));
  fs.writeFileSync(
    path.join(fx.dir, 'test/shards/primary-classes.json'),
    `${JSON.stringify(buildPrimaryManifest(fx.dir), null, 2)}\n`,
    UTF8,
  );
  const updatedResource = buildResourceManifest(fx.dir);
  updatedResource.classes['test/beta.test.js'] = 'cpu-heavy';
  updatedResource.classes['test/gamma.test.js'] = 'exclusive';
  updatedResource.counts = {
    'ordinary': 0, 'cpu-heavy': 1, 'external-toolchain': 0, 'exclusive': 1,
  };
  updatedResource.digest = resourceManifestDigest(updatedResource.classes);
  fs.writeFileSync(
    path.join(fx.dir, 'test/shards/resource-classes.json'),
    `${JSON.stringify(updatedResource, null, 2)}\n`,
    UTF8,
  );
  fx.git(['add', '-A']);
  fx.git(['commit', '--quiet', '-m', 'delete curated spine test']);

  const refusedExplain = spawnSync(
    process.execPath,
    [
      '--preserve-symlinks-main',
      'scripts/checks/push-gate-change-proof.js',
      '--base',
      fx.baseSha,
      '--explain',
    ],
    {cwd: fx.dir, encoding: UTF8, env: fx.env},
  );
  assert.equal(refusedExplain.status, 1,
    `predecessor refusal must exit 1 in --explain; stdout:\n${refusedExplain.stdout}\nstderr:\n${refusedExplain.stderr}`);
  assert.match(refusedExplain.stdout, /effective route: refused/u,
    `stdout:\n${refusedExplain.stdout}\nstderr:\n${refusedExplain.stderr}`);
  assert.match(refusedExplain.stdout, /deleted predecessor obligations: test\/alpha\.test\.js/u);
  assert.match(refusedExplain.stdout, /predecessor refusal:/u);
  assert.match(refusedExplain.stdout, /effective refusal \(PREDECESSOR_REFUSED\):/u);
  assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES,
    'proof-scope.json must stay untouched on predecessor refusal');
  const predDir = path.join(fx.dir, 'test-output', 'predecessor-proof');
  assert.deepEqual(
    fs.existsSync(predDir) ? fs.readdirSync(predDir) : [],
    [],
    'temporary predecessor extraction directory must be cleaned up',
  );
});

test('real CLI push-gate execution emits effective-plan banner with planned route, effective lanes, and requested placement before dispatch', (t) => {
  const fx = createDisposableGateRepo(t);
  // Replace symlinked scripts with a real copy where run-classified-test-files.js is a tripwire
  // that exits non-zero immediately so we observe the real executeGateDecision banner without
  // executing live E2E or real test workers.
  fs.rmSync(path.join(fx.dir, 'scripts'));
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(fx.dir, 'scripts'), {recursive: true});
  const tripwirePath = path.join(fx.dir, 'test-output', 'gate-runner-tripwire.json');
  fs.writeFileSync(
    path.join(fx.dir, 'scripts/run-classified-test-files.js'),
    'import fs from \'node:fs\';\n' +
    'import path from \'node:path\';\n' +
    'export function estimateFileCosts(lanePlan) {\n' +
    '  const out = [];\n' +
    '  for (const lane of lanePlan) {\n' +
    '    for (const file of lane.files) out.push({file, jobs: 1, ms: 100});\n' +
    '  }\n' +
    '  return out;\n' +
    '}\n' +
    'export function laneJobsCap() { return 1; }\n' +
    'export function lastResultsRoots() { return []; }\n' +
    'export function planClassifiedTestFiles(_root, files) {\n' +
    '  return [{resourceClass: \'ordinary\', files}];\n' +
    '}\n' +
    'export function runClassifiedTestFiles() { return 0; }\n' +
    'export async function runPlacedClassifiedTestFiles() { return 0; }\n' +
    'if (process.argv[1] && process.argv[1].endsWith(\'run-classified-test-files.js\')) {\n' +
    '  const stdin = fs.readFileSync(0, \'utf8\').trim().split(\'\\n\').filter(Boolean);\n' +
    `  fs.mkdirSync(path.dirname(${JSON.stringify(tripwirePath)}), {recursive: true});\n` +
    `  fs.writeFileSync(${JSON.stringify(tripwirePath)}, JSON.stringify(stdin), 'utf8');\n` +
    '  process.exit(9);\n' +
    '}\n',
    UTF8,
  );
  fx.git(['add', 'scripts']);
  fx.git(['commit', '--quiet', '-m', 'copy scripts with tripwire runner']);
  const copiedBase = fx.git(['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(fx.dir, 'src/cli/sample.js'), 'export const value = 3;\n', UTF8);
  fx.git(['add', 'src/cli/sample.js']);
  fx.git(['commit', '--quiet', '-m', 'modify sample']);
  const run = spawnSync(
    process.execPath,
    ['scripts/checks/push-gate-change-proof.js', '--base', copiedBase],
    {
      cwd: fx.dir,
      encoding: UTF8,
      env: cleanFixtureEnv({LAGRANGE_PLACEMENT: 'local'}),
    },
  );
  assert.equal(run.status, 9, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  assert.match(run.stdout, /planned-route: cone; effective-tests: 2 unique \(2 candidate, 0 predecessor-selected, 0 retained, 0 additive full-corpus\)/u);
  assert.match(run.stdout, /effective-lanes: exclusive=0, external-toolchain=0, cpu-heavy=1, ordinary=1; planned-placement: classified-runner \(per-batch placement decided at dispatch\); requested-placement: local/u);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(tripwirePath, UTF8)),
    ['test/alpha.test.js', 'test/beta.test.js'],
  );
});

test('real repository npm run check and check:daily refuse misspelled previews and mixed modes immediately', () => {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const scopePath = path.join(ROOT, 'test-output', 'proof-scope.json');
  const hadScope = fs.existsSync(scopePath);
  const priorScope = hadScope ? fs.readFileSync(scopePath, UTF8) : null;
  for (const [script, extraArgs, expectedPattern] of [
    ['check', ['--dry-run'], /unknown option "--dry-run"/u],
    ['check', ['--explain'], /unsupported option for wrapper "--explain"/u],
    ['check', ['--base', 'origin/main', '--list'], /unsupported option for wrapper "--list"/u],
    ['check:daily', ['--plan'], /unknown option "--plan"/u],
    ['check:daily', ['--plan-summary'], /unsupported option for wrapper "--plan-summary"/u],
    ['check:daily', ['--base', 'origin/main', '--plan-json'], /unsupported option for wrapper "--plan-json"/u],
  ]) {
    const res = spawnSync(npmBin, ['run', '-s', script, '--', ...extraArgs], {
      cwd: ROOT,
      encoding: UTF8,
    });
    assert.equal(res.status, 1, `${script} ${extraArgs.join(' ')} must exit 1`);
    assert.match(res.stderr, expectedPattern);
    assert.doesNotMatch(res.stdout, /fast-static:|proof range:/u,
      'refusal must happen before Phase 1 static checks start');
  }
  // npm strips `--dry-run` before `--` into `npm_config_dry_run=true`; wrappers must still refuse!
  for (const [script, expectedHint] of [
    ['check', /npm test -- --explain/u],
    ['check:daily', /npm run test:plan/u],
  ]) {
    const res = spawnSync(npmBin, ['run', '-s', script, '--dry-run'], {
      cwd: ROOT,
      encoding: UTF8,
    });
    assert.equal(res.status, 1, `${script} --dry-run (before --) must exit 1`);
    assert.match(res.stderr, /npm_config_dry_run \(--dry-run\) is refused/u);
    assert.match(res.stderr, expectedHint);
    assert.doesNotMatch(res.stdout, /fast-static:|proof range:/u,
      'npm_config_dry_run refusal must happen before Phase 1 static checks start');
  }
  const helpDaily = spawnSync(npmBin, ['run', '-s', 'check:daily', '--', '--help'], {
    cwd: ROOT,
    encoding: UTF8,
  });
  assert.equal(helpDaily.status, 0);
  assert.match(helpDaily.stdout, /npm run test:plan/u);
  if (hadScope) assert.equal(fs.readFileSync(scopePath, UTF8), priorScope);
  else assert.equal(fs.existsSync(scopePath), false);
});

test('Finding 4A: real npm wrappers and direct npm test refuse pre-separator stripped flags and accept post-separator forms on both sides of "--"', (t) => {
  // 1. Pre-separator refusals on npm run check & npm run check:daily (inert phase sentinels).
  const wf = createNpmWorkflowFixture(t);
  const env = cleanFixtureEnv();
  const wrapperPreSepCases = [
    {route: 'check', args: ['--preview'], err: /npm_config_preview \(--preview\)/u},
    {route: 'check', args: ['--dry-run'], err: /npm_config_dry_run \(--dry-run\)/u},
    {route: 'check', args: ['--explain'], err: /npm_config_explain \(--explain\)/u},
    {route: 'check', args: ['--plan'], err: /--plan/u},
    {route: 'check', args: ['--plan-summary'], err: /npm_config_plan_summary \(--plan-summary\)/u},
    {route: 'check', args: [`--base=${wf.baseSha}`], err: /npm_config_base \(--base\)/u},
    {route: 'check', args: ['--base', wf.baseSha], err: /npm_config_base \(--base\)/u},
    {route: 'check', args: [`--head=${wf.headSha}`], err: /npm_config_heading \(--head\)/u},
    {route: 'check:daily', args: ['--preview'], err: /npm_config_preview \(--preview\)/u},
    {route: 'check:daily', args: ['--plan-summary'], err: /npm_config_plan_summary \(--plan-summary\)/u},
    {route: 'check:daily', args: ['--plan-json'], err: /npm_config_plan_json \(--plan-json\)/u},
    {route: 'check:daily', args: [`--base=${wf.baseSha}`], err: /npm_config_base \(--base\)/u},
  ];
  for (const entry of wrapperPreSepCases) {
    wf.resetSentinels();
    const res = spawnSync(NPM, ['run', '-s', entry.route, ...entry.args], {
      cwd: wf.dir, encoding: UTF8, env,
    });
    assert.equal(res.status, 1, `npm run ${entry.route} ${entry.args.join(' ')} must exit 1`);
    assert.match(res.stderr, entry.err, res.stderr);
    assert.match(res.stderr, /--/u);
    assert.deepEqual(wf.readStatic(), []);
    assert.deepEqual(wf.readWorkers(), []);
    assert.equal(fs.readFileSync(wf.scopePath, UTF8), SEEDED_SCOPE_BYTES);
  }

  // 2. Direct npm test & npm run test:plan / test:plan:json against disposable repo with worker tripwire.
  const fx = createDisposableGateRepo(t);
  fs.rmSync(path.join(fx.dir, 'scripts'));
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(fx.dir, 'scripts'), {recursive: true});
  const runnerTripwire = path.join(fx.dir, 'test-output', 'npm-runner-tripwire.ndjson');
  fs.writeFileSync(
    path.join(fx.dir, 'scripts/run-classified-test-files.js'),
    'import fs from \'node:fs\';\nimport path from \'node:path\';\n' +
    `const log = ${JSON.stringify(runnerTripwire)};\n` +
    'const trip = (n) => { fs.mkdirSync(path.dirname(log), {recursive: true}); ' +
    'fs.appendFileSync(log, `${n}\\n`, \'utf8\'); };\n' +
    'export function estimateFileCosts(lanes) { return lanes.flatMap((l) => l.files.map((f) => ({file: f, jobs: 1, ms: 50}))); }\n' +
    'export function laneJobsCap() { return 1; }\nexport function lastResultsRoots() { return []; }\n' +
    'export function planClassifiedTestFiles(_r, files) { return [{resourceClass: \'ordinary\', files}]; }\n' +
    'export function runClassifiedTestFiles() { trip(\'runClassifiedTestFiles\'); return 99; }\n' +
    'export async function runPlacedClassifiedTestFiles() { trip(\'runPlacedClassifiedTestFiles\'); return 99; }\n',
    UTF8,
  );
  fs.writeFileSync(path.join(fx.dir, 'package.json'), `${JSON.stringify({
    name: 'lagrange-npm-boundary-fixture',
    type: 'module',
    engines: {node: '>=22.20.0 <23.0.0'},
    scripts: {
      'test': 'node scripts/select-change-tests.js',
      'test:plan': 'node scripts/checks/push-gate-change-proof.js --plan-summary',
      'test:plan:json': 'node scripts/checks/push-gate-change-proof.js --plan-json',
    },
  }, null, 2)}\n`, UTF8);
  fx.git(['add', 'scripts', 'package.json']);
  fx.git(['commit', '--quiet', '-m', 'install worker tripwire']);
  const commitBase = fx.git(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(fx.dir, 'src/cli/sample.js'), 'export const value = 42;\n', UTF8);
  fx.git(['add', 'src/cli/sample.js']);
  fx.git(['commit', '--quiet', '-m', 'modify sample']);
  const commitHead = fx.git(['rev-parse', 'HEAD']);

  const npmEnv = cleanFixtureEnv();
  const readTripwire = () => (fs.existsSync(runnerTripwire) ?
    fs.readFileSync(runnerTripwire, UTF8).trim().split('\n').filter(Boolean) : []);
  for (const entry of [
    {argv: ['test', '-s', '--explain'], err: /npm_config_explain \(--explain\)/u},
    {argv: ['test', '-s', '--list'], err: /npm_config_list \(--list\)/u},
    {argv: ['test', '-s', '--preview'], err: /npm_config_preview \(--preview\)/u},
    {argv: ['test', '-s', '--dry-run'], err: /npm_config_dry_run \(--dry-run\)/u},
    {argv: ['test', '-s', `--base=${commitBase}`], err: /npm_config_base \(--base\)/u},
    {argv: ['test', '-s', `--head=${commitHead}`], err: /npm_config_heading \(--head\)/u},
    {argv: ['run', '-s', 'test:plan', `--base=${commitBase}`], err: /npm_config_base \(--base\)/u},
    {argv: ['run', '-s', 'test:plan:json', `--base=${commitBase}`], err: /npm_config_base \(--base\)/u},
  ]) {
    fs.rmSync(runnerTripwire, {force: true});
    fs.writeFileSync(fx.scopePath, SEEDED_SCOPE_BYTES, UTF8);
    const res = spawnSync(NPM, entry.argv, {cwd: fx.dir, encoding: UTF8, env: npmEnv});
    assert.equal(res.status, 1, `npm ${entry.argv.join(' ')} must exit 1`);
    assert.match(res.stderr, entry.err, res.stderr);
    assert.deepEqual(readTripwire(), [], `zero workers on npm ${entry.argv.join(' ')}`);
    assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);
  }

  // 3. Post-separator accepted documented forms.
  for (const [argv, expectPattern, forbidPattern] of [
    [['test', '-s', '--', '--explain'], /^changed:/mu, /src\/cli\/sample\.js/u],
    [['test', '-s', '--', '--list'], /test\/alpha\.test\.js/u, null],
    [['test', '-s', '--', '--base', commitBase, '--explain'], /src\/cli\/sample\.js/u, null],
    [['run', '-s', 'test:plan', '--', '--base', commitBase], new RegExp(`Base: ${commitBase} \\(source flag\\)`, 'u'), null],
  ]) {
    fs.writeFileSync(fx.scopePath, SEEDED_SCOPE_BYTES, UTF8);
    const res = spawnSync(NPM, argv, {cwd: fx.dir, encoding: UTF8, env: npmEnv});
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, expectPattern, res.stdout);
    if (forbidPattern) assert.doesNotMatch(res.stdout, forbidPattern);
    assert.deepEqual(readTripwire(), []);
    assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);
  }
});

function createTripwiredGateRepo(t, tripwireName, packageName) {
  const fx = createDisposableGateRepo(t);
  fs.rmSync(path.join(fx.dir, 'scripts'));
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(fx.dir, 'scripts'), {recursive: true});
  const tripwireFile = path.join(fx.dir, 'test-output', tripwireName);
  const tripSnippet =
    'import fs from \'node:fs\';\nimport path from \'node:path\';\n' +
    `const TRIP_FILE = ${JSON.stringify(tripwireFile)};\n` +
    'function recordTrip(k) { fs.mkdirSync(path.dirname(TRIP_FILE), {recursive: true}); ' +
    'fs.appendFileSync(TRIP_FILE, `${k}\\n`, \'utf8\'); }\n';
  fs.writeFileSync(path.join(fx.dir, 'scripts/check-duplication.js'),
    `${tripSnippet}recordTrip('duplication');\nprocess.exit(41);\n`, UTF8);
  fs.writeFileSync(path.join(fx.dir, 'scripts/checks/test-resource-classification-prerequisites.js'),
    `${tripSnippet}` +
    'export function prepareSelectedObligations() { recordTrip(\'prepare\'); return {refusals: []}; }\n' +
    'export function refusalsHere() { return []; }\nexport function reportRefusals() { return 1; }\n' +
    'export function isMachineWideRefusal() { return false; }\n', UTF8);
  fs.writeFileSync(path.join(fx.dir, 'examples/service-data-affinity/run-movielens-3node-e2e.js'),
    `${tripSnippet}recordTrip('live-e2e');\nprocess.exit(44);\n`, UTF8);
  fs.writeFileSync(path.join(fx.dir, 'scripts/run-classified-test-files.js'),
    `${tripSnippet}` +
    'export function estimateFileCosts(lanes) { return lanes.flatMap((l) => l.files.map((f) => ({file: f, jobs: 1, ms: 50}))); }\n' +
    'export function laneJobsCap() { return 1; }\nexport function lastResultsRoots() { return []; }\n' +
    'export function planClassifiedTestFiles(_r, files) { ' +
    'if (process.env.FIXTURE_FAIL_LANE_ESTIMATE === \'1\') throw new Error(\'advisory-timing-boom\'); ' +
    'recordTrip(\'plan-lanes\'); return [{resourceClass: \'ordinary\', files}]; }\n' +
    'export function runClassifiedTestFiles() { recordTrip(\'run-classified\'); return 42; }\n' +
    'export async function runPlacedClassifiedTestFiles() { recordTrip(\'run-placed\'); return 42; }\n' +
    'if (process.argv[1] && process.argv[1].endsWith(\'run-classified-test-files.js\')) { ' +
    'recordTrip(\'run-classified-cli\'); process.exit(42); }\n', UTF8);
  fs.writeFileSync(path.join(fx.dir, 'package.json'), `${JSON.stringify({
    name: packageName, type: 'module', engines: {node: '>=22.20.0 <23.0.0'},
    scripts: {
      'test': 'node scripts/select-change-tests.js',
      'test:all': 'node scripts/run-classified-test-files.js --primary unit',
      'test:plan': 'node scripts/checks/push-gate-change-proof.js --plan-summary',
      'test:plan:json': 'node scripts/checks/push-gate-change-proof.js --plan-json',
    },
  }, null, 2)}\n`, UTF8);
  const readTrips = () => (fs.existsSync(tripwireFile) ?
    fs.readFileSync(tripwireFile, UTF8).trim().split('\n').filter(Boolean) : []);
  const resetState = () => {
    fs.rmSync(tripwireFile, {force: true});
    fs.mkdirSync(path.dirname(fx.scopePath), {recursive: true});
    fs.writeFileSync(fx.scopePath, SEEDED_SCOPE_BYTES, UTF8);
  };
  return {fx, tripwireFile, readTrips, resetState};
}

test('Finding 4B: authoritative predecessor refusal with LAGRANGE_PUSH_FULL_CORPUS=1 stops before preparation/duplication/E2E/corpus, clears scope on execution, and keeps advisory estimates non-gating', (t) => {
  // 1. Programmatic runDecision: deleted curated predecessor + LAGRANGE_PUSH_FULL_CORPUS=1.
  const progEvents = [];
  const progLines = [];
  const deletedPred = {
    base: 'b'.repeat(40),
    retained: {required: [], outstanding: ['test/alpha.test.js (test/shards/safety-spine.json)']},
    plan: () => ({tests: [{path: 'test/beta.test.js'}], runLiveE2e: true, refusals: []}),
    planTestPaths: (p) => p.tests.map((e) => e.path),
  };
  const machineryPlan = {
    kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
    changedPaths: ['test/shards/safety-spine.json', 'package.json'],
    tests: [{path: 'test/beta.test.js', reasons: ['safety-spine']}], runLiveE2e: true,
  };
  const forbidPred = (step) => () => assert.fail(`must not ${step} on predecessor refusal`);
  const refusedStatus = runDecision(
    machineryPlan,
    {mode: PROOF_MODE.FULL_CORPUS, reasons: [`operator: ${PUSH_FULL_CORPUS_ENV} is set`]},
    {
      head: () => 'a'.repeat(40), predecessor: deletedPred,
      clearScope: () => progEvents.push('clearScope'), write: (line) => progLines.push(line),
      prepare: forbidPred('prepare'), runDuplication: forbidPred('run duplication'),
      runFull: forbidPred('run full corpus'), runCone: forbidPred('run cone'),
      runLiveE2e: forbidPred('run live E2E'), writeScope: forbidPred('write scope'),
      record: forbidPred('record receipt'),
    },
  );
  assert.equal(refusedStatus, 1);
  assert.deepEqual(progEvents, ['clearScope']);
  assert.match(progLines.join(''), /\[push-gate-change-proof\] required at the base and deleted by the candidate.*test\/alpha\.test\.js/u);

  // 2. Real CLI Codex counterexample: disposable repo with tripwires for duplication, preparation,
  //    classification/runner, live E2E, and corpus + deleted curated predecessor + LAGRANGE_PUSH_FULL_CORPUS=1.
  const {fx, tripwireFile, readTrips, resetState} = createTripwiredGateRepo(
    t, 'codex-4b-tripwires.ndjson', 'lagrange-codex-4b-fixture',
  );
  fx.git(['add', '-A']);
  fx.git(['commit', '--quiet', '-m', 'base with 4B tripwires']);
  const tripBase = fx.git(['rev-parse', 'HEAD']);

  // 2a. Additive LAGRANGE_PUSH_FULL_CORPUS=1 happy path (no refusal) + advisory lane estimation non-gating.
  fs.writeFileSync(path.join(fx.dir, 'src/cli/sample.js'), 'export const value = 99;\n', UTF8);
  fx.git(['add', 'src/cli/sample.js']);
  fx.git(['commit', '--quiet', '-m', 'ordinary source change']);
  const ordinaryHead = fx.git(['rev-parse', 'HEAD']);
  const ordinaryCheckout = describeCheckout(fx.dir);
  const happyEvents = [];
  const happyScopes = [];
  const happyPlan = {
    kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
    changedPaths: ['src/cli/sample.js'],
    tests: [{path: 'test/alpha.test.js', reasons: ['direct']}], runLiveE2e: true,
  };
  const happyStatus = runDecision(
    happyPlan,
    {mode: PROOF_MODE.FULL_CORPUS, reasons: [`operator: ${PUSH_FULL_CORPUS_ENV} is set`]},
    {
      head: () => ordinaryHead, checkoutRoot: fx.dir, reportRoot: fx.dir,
      waitForLoad: () => ({outcome: 'ok'}),
      prepare: () => (happyEvents.push('prepare'), {refusals: []}),
      runDuplication: () => (happyEvents.push('duplication'), 0),
      runFull: ({env: runEnv}) => {
        happyEvents.push('full');
        const files = ['test/alpha.test.js', 'test/beta.test.js', 'test/gamma.test.js'];
        const results = files.map((file) => ({
          file, ok: true, assertions: 1,
          attempts: [{attempt: 1, ok: true, assertions: 1, reasons: []}],
        }));
        appendExecutionSection(runEnv[EXECUTION_SECTIONS_ENV], {
          kind: SECTION_KIND.START, runId: 'full-1',
          checkout: ordinaryCheckout, argv: files, planned: files,
        });
        appendExecutionSection(runEnv[EXECUTION_SECTIONS_ENV], {
          kind: SECTION_KIND.END, runId: 'full-1', exitStatus: 0, results,
        });
        return 0;
      },
      runLiveE2e: () => (happyEvents.push('live-e2e'), 0),
      writeScope: (scope) => happyScopes.push(scope),
      record: () => {},
    },
  );
  assert.equal(happyStatus, 0);
  assert.deepEqual(happyEvents, ['prepare', 'duplication', 'full', 'live-e2e']);
  assert.equal(happyScopes.length, 1);
  assert.equal(happyScopes[0].fullCorpus, true);

  const rangeFlag = {base: tripBase, source: RANGE_SOURCE.FLAG};
  const coneDecision = {mode: PROOF_MODE.CHANGE_PROOF, reasons: []};
  const advisoryThrowing = buildEffectivePushProofPlan({
    root: fx.dir, range: rangeFlag, plan: happyPlan, decision: coneDecision,
    estimateLanes: () => {
      throw new Error('advisory-timing-boom');
    },
  });
  const advisoryNormal = buildEffectivePushProofPlan({
    root: fx.dir, range: rangeFlag, plan: happyPlan, decision: coneDecision,
    estimateLanes: (_r, files) => ({
      lanes: [{lane: 'ordinary', jobs: 1, fileCount: files.length, estimatedMs: 50, unknownCount: 0}],
      totalEstimatedMs: 50, unknownCount: 0,
    }),
  });
  assert.deepEqual(
    [advisoryThrowing.ok, advisoryThrowing.exitCode, advisoryThrowing.route,
      advisoryThrowing.refusalCode, advisoryThrowing.refusals,
      advisoryThrowing.laneEstimates.advisory, advisoryThrowing.advisoryWarnings.length,
      advisoryThrowing.planDigest],
    [true, 0, EXECUTION_ROUTE.CONE, null, [], true, 1, advisoryNormal.planDigest],
  );
  assert.match(advisoryThrowing.laneEstimates.unavailableReason, /advisory-timing-boom/u);
  const advisorySummary = renderPushGatePlanSummary(
    advisoryThrowing, {baseCommit: tripBase, exactCheckout: true, checkoutRoot: fx.dir},
  );
  assert.match(advisorySummary, /Test lane estimate \(advisory\): unavailable/u);
  const advisoryExplain = renderPushGateExplain(
    renderDecision(rangeFlag, happyPlan, coneDecision), advisoryThrowing, {},
  );
  assert.match(advisoryExplain, /advisory warning: lane-estimation-unavailable: advisory-timing-boom/u);

  // Real CLI execution with throwing lane estimation still dispatches cone (NOT falsely refused!).
  fs.rmSync(tripwireFile, {force: true});
  const advisoryCli = spawnSync(
    process.execPath, ['scripts/checks/push-gate-change-proof.js', '--base', tripBase],
    {cwd: fx.dir, encoding: UTF8, env: cleanFixtureEnv({FIXTURE_FAIL_LANE_ESTIMATE: '1'})},
  );
  assert.equal(advisoryCli.status, 42, `stdout:\n${advisoryCli.stdout}\nstderr:\n${advisoryCli.stderr}`);
  assert.match(advisoryCli.stdout, /planned-route: cone/u);
  const advisoryTrips = readTrips();
  assert.ok(advisoryTrips.includes('run-classified-cli'),
    `advisory lane failure must not block cone execution; trips: ${JSON.stringify(advisoryTrips)}`);

  // 2b. Delete a curated safety-spine test and test real CLI with LAGRANGE_PUSH_FULL_CORPUS=1.
  fs.writeFileSync(path.join(fx.dir, 'test/shards/safety-spine.json'),
    `${JSON.stringify({tests: ['test/beta.test.js']})}\n`, UTF8);
  fs.rmSync(path.join(fx.dir, 'test/alpha.test.js'));
  fs.writeFileSync(path.join(fx.dir, 'test/shards/primary-classes.json'),
    `${JSON.stringify(buildPrimaryManifest(fx.dir), null, 2)}\n`, UTF8);
  const updatedResource = buildResourceManifest(fx.dir);
  updatedResource.classes['test/beta.test.js'] = 'cpu-heavy';
  updatedResource.classes['test/gamma.test.js'] = 'exclusive';
  updatedResource.counts = {'ordinary': 0, 'cpu-heavy': 1, 'external-toolchain': 0, 'exclusive': 1};
  updatedResource.digest = resourceManifestDigest(updatedResource.classes);
  fs.writeFileSync(path.join(fx.dir, 'test/shards/resource-classes.json'),
    `${JSON.stringify(updatedResource, null, 2)}\n`, UTF8);
  fx.git(['add', '-A']);
  fx.git(['commit', '--quiet', '-m', 'delete curated spine test']);

  const fullEnv = cleanFixtureEnv({[PUSH_FULL_CORPUS_ENV]: '1'});

  // Read-only --explain, --plan-summary, --plan-json with LAGRANGE_PUSH_FULL_CORPUS=1 leave proof-scope.json untouched.
  for (const modeFlag of ['--explain', '--plan-summary', '--plan-json']) {
    resetState();
    const preview = spawnSync(
      process.execPath, ['scripts/checks/push-gate-change-proof.js', '--base', tripBase, modeFlag],
      {cwd: fx.dir, encoding: UTF8, env: fullEnv},
    );
    assert.equal(preview.status, 1, `${modeFlag} must exit 1 on predecessor refusal`);
    assert.deepEqual(readTrips(), [], `${modeFlag} must trigger zero tripwires`);
    assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);
  }

  // Real execution with LAGRANGE_PUSH_FULL_CORPUS=1 stops early with exit 1, 0 tripwires, and clears stale proof-scope.json!
  resetState();
  const execRefused = spawnSync(
    process.execPath, ['scripts/checks/push-gate-change-proof.js', '--base', tripBase],
    {cwd: fx.dir, encoding: UTF8, env: fullEnv},
  );
  assert.equal(execRefused.status, 1, `stdout:\n${execRefused.stdout}\nstderr:\n${execRefused.stderr}`);
  assert.match(execRefused.stdout, /required at the base and deleted by the candidate.*test\/alpha\.test\.js/u);
  assert.deepEqual(readTrips(), [],
    'execution refusal on deleted predecessor with LAGRANGE_PUSH_FULL_CORPUS=1 must trigger ZERO prepare/duplication/classification/E2E/corpus calls');
  assert.equal(fs.existsSync(fx.scopePath), false, 'failed execution MUST clear stale proof-scope.json');
  const predDir = path.join(fx.dir, 'test-output', 'predecessor-proof');
  assert.deepEqual(fs.existsSync(predDir) ? fs.readdirSync(predDir) : [], []);
});

test('CP4 Item 4: malformed post-push manifest in both revisions refuses preview inertly, halts CLI/programmatic execution before dispatch with scope cleared, and preserves predecessor cleanup', (t) => {
  const {fx, readTrips, resetState} = createTripwiredGateRepo(
    t, 'cp4-item4-tripwires.ndjson', 'lagrange-cp4-item4-fixture',
  );
  // Commit malformed post-push manifest JSON in BOTH base and head so changedPaths stays ordinary.
  fs.writeFileSync(
    path.join(fx.dir, 'test/manifests/project-hardening-proof-postpush-manifest.json'),
    '{not-json', UTF8,
  );
  fx.git(['add', '-A']);
  fx.git(['commit', '--quiet', '-m', 'base with malformed manifest']);
  const malformedBase = fx.git(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(fx.dir, 'src/cli/sample.js'), 'export const value = 7;\n', UTF8);
  fx.git(['add', 'src/cli/sample.js']);
  fx.git(['commit', '--quiet', '-m', 'ordinary cone change']);
  const ordinaryHead = fx.git(['rev-parse', 'HEAD']);
  const env = cleanFixtureEnv();

  // 1. Previews (--plan-summary, --plan-json, --explain): refuse exit 1, 0 tripwires, scope intact.
  for (const modeFlag of ['--plan-summary', '--plan-json', '--explain']) {
    resetState();
    const preview = spawnSync(
      process.execPath, ['scripts/checks/push-gate-change-proof.js', '--base', malformedBase, modeFlag],
      {cwd: fx.dir, encoding: UTF8, env},
    );
    assert.equal(preview.status, 1, `${modeFlag} must exit 1 on malformed manifest`);
    assert.match(preview.stdout, /MANIFEST_UNREADABLE/u);
    if (modeFlag === '--plan-json') {
      const parsed = JSON.parse(preview.stdout);
      assert.deepEqual(
        [parsed.ok, parsed.route, parsed.refusalCode, parsed.changedPaths],
        [false, EXECUTION_ROUTE.REFUSED, 'MANIFEST_UNREADABLE', ['src/cli/sample.js']],
      );
    }
    assert.deepEqual(readTrips(), [], `${modeFlag} must trigger zero tripwires`);
    assert.equal(fs.readFileSync(fx.scopePath, UTF8), SEEDED_SCOPE_BYTES);
  }

  // 2. Ordinary cone CLI execution: refuses exit 1, clears stale scope, 0 tripwires.
  resetState();
  const coneExec = spawnSync(
    process.execPath, ['scripts/checks/push-gate-change-proof.js', '--base', malformedBase],
    {cwd: fx.dir, encoding: UTF8, env},
  );
  assert.equal(coneExec.status, 1, `stdout:\n${coneExec.stdout}\nstderr:\n${coneExec.stderr}`);
  for (const pat of [
    /test stage: change-proof/u, /live-e2e: movielens-3node/u, /planned-route: refused/u,
    /MANIFEST_UNREADABLE/u, /unreadable manifest .*project-hardening-proof-postpush-manifest\.json/u,
  ]) assert.match(coneExec.stdout, pat);
  assert.equal(fs.existsSync(fx.scopePath), false, 'failed execution must clear stale proof-scope.json');
  assert.deepEqual(readTrips(), [], 'refused execution must trigger zero prepare/duplication/test/live work');

  // 3. Programmatic runDecision parity (Codex observe.mjs scenario): clears scope, 0 downstream calls.
  const progEvents = [];
  const progOut = [];
  const forbidden = (label) => () => assert.fail(`must not run ${label} on unreadable manifest`);
  const progStatus = runDecision(
    {
      kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
      changedPaths: ['src/cli/sample.js'],
      tests: [{path: 'test/alpha.test.js', reasons: ['direct']}], runLiveE2e: true,
    },
    {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    {
      checkoutRoot: fx.dir, reportRoot: fx.dir, head: () => ordinaryHead,
      clearScope: () => progEvents.push('clear-scope'),
      prepare: forbidden('prepare'), runDuplication: forbidden('duplication'),
      runCone: forbidden('cone'), runFull: forbidden('full'), runLiveE2e: forbidden('live-e2e'),
      writeScope: forbidden('writeScope'), record: forbidden('record'),
      write: (line) => progOut.push(line),
    },
  );
  assert.equal(progStatus, 1);
  assert.deepEqual(progEvents, ['clear-scope']);
  assert.match(progOut.join(''), /unreadable manifest .*project-hardening-proof-postpush-manifest\.json/u);

  // 4. Proof-machinery change + malformed manifest in both revisions: predecessor extraction cleans up!
  fs.appendFileSync(path.join(fx.dir, 'scripts/checks/run-check-workflow.js'), '\n// cp4 witness\n', UTF8);
  fx.git(['add', 'scripts/checks/run-check-workflow.js']);
  fx.git(['commit', '--quiet', '-m', 'touch proof machinery']);
  resetState();
  const machineryExec = spawnSync(
    process.execPath, ['scripts/checks/push-gate-change-proof.js', '--base', malformedBase],
    {cwd: fx.dir, encoding: UTF8, env},
  );
  assert.equal(machineryExec.status, 1, `stdout:\n${machineryExec.stdout}\nstderr:\n${machineryExec.stderr}`);
  for (const pat of [/proof machinery changed/u, /planned-route: refused/u, /MANIFEST_UNREADABLE/u]) {
    assert.match(machineryExec.stdout, pat);
  }
  assert.equal(fs.existsSync(fx.scopePath), false, 'failed machinery execution must clear stale scope');
  assert.deepEqual(readTrips(), [], 'refused machinery execution must trigger zero tripwires');
  const predDir = path.join(fx.dir, 'test-output', 'predecessor-proof');
  assert.equal(fs.existsSync(predDir), true, 'predecessor extraction directory should have been created');
  assert.deepEqual(fs.readdirSync(predDir), [], 'predecessor temporary directory must be cleaned up');
});

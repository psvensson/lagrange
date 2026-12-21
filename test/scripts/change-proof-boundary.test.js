// Contract for the EXECUTABLE boundary of the change proof.
//
// Every other selection test calls the library. This one calls the command,
// because `npm test` is what a developer and a gate actually invoke, and the
// properties that matter live in the process boundary rather than in the plan:
//
//   exit status        a refusal that exits 0 is worse than no proof at all
//   zero test spawns   a refusal must not half-run a suite and then give up
//   printed words      the caller has to be able to READ why it refused
//
// Proved against a DISPOSABLE repository whose classified scheduler is a
// tripwire. The
// tripwire is what makes "invoked zero behavioural tests" an observation rather
// than an inference: it records the argv it was called with, so an unexpected
// execution leaves evidence instead of merely costing time. It also turns the
// positive cases into exact assertions about WHICH files would have run,
// without running a single one of them.
//
// The fixture is a copy rather than this checkout because the interesting
// inputs - an unclassifiable new file, an uncommitted dependency edit - must be
// constructed, and constructing them here would mean writing to the developer's
// tree, which is precisely what this workflow promises never to do.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  CHECK_BASE_ENV,
  PROOF_SCOPE_PATH,
  WORKSPACE_INJECTION_ENV,
} from '../../scripts/checks/change-selection-constants.js';
import {
  IMPORT_GRAPH_PATH,
  IMPORT_GRAPH_SEAL_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {testsForSubsystem} from '../../scripts/check-subsystem.js';
import {loadSafetySpine} from '../../scripts/select-change-tests.js';
import {
  observersOf,
} from '../../scripts/checks/test-subsystem-classification.js';
import {
  SUBSYSTEM_MANIFEST_PATH,
} from '../../scripts/checks/test-subsystem-classification-constants.js';
import {createChangeProofFixture} from './change-proof-fixture.js';
import {execGit} from '../../scripts/checks/git-invocation.js';

const root = process.cwd();
const UTF8 = 'utf8';
const BANNER = 'MODULAR PROOF NOT SAFE';
const RELEASE_COMMAND = 'npm run check:release';
// Any word a reader could mistake for a behavioural result.
const SUCCESS_WORDS = /\b(pass|passed|passing|ok \d+|# pass)\b/i;

const {fixtureEnv, proofFor, repo} = createChangeProofFixture({
  root,
  checkBaseEnvironment: CHECK_BASE_ENV,
  workspaceInjectionEnvironment: WORKSPACE_INJECTION_ENV,
});

function withDependency(name) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), UTF8));
  manifest.dependencies = {...manifest.dependencies, [name]: '1.0.0'};
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const spine = loadSafetySpine(root);

test('the npm vocabulary is wired to the change proof', () => {
  // The single biggest behavioural lever in this workflow is that `npm test` is
  // NOT the whole suite. Repointing it at a broad script would silently restore
  // the old cost model while every contract below kept passing, so the wiring
  // is pinned here rather than left to a commit message.
  const scripts = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), UTF8)).scripts;
  assert.match(scripts.test, /select-change-tests\.js/,
    'npm test must be the change-proof orchestrator');
  assert.ok(!/test:sharded|test:fast|test:gate|test:ci/.test(scripts.test),
    'npm test must not be a broad suite alias');
  assert.equal(scripts.check, 'node scripts/checks/run-check-workflow.js developer',
    'npm run check must route through the strict two-phase developer check wrapper');
  assert.equal(scripts['check:daily'], 'node scripts/checks/run-check-workflow.js daily',
    'npm run check:daily must route through the strict two-phase daily gate wrapper');
});

test('an unclassifiable path refuses at the command boundary', () => {
  const proof = proofFor({'src/brand-new-unmapped-area/thing.js': 'export {};\n'});
  assert.notEqual(proof.status, 0,
    'a refusal that exits 0 would be read as a passing proof');
  assert.equal(proof.invocation, null,
    'a refusal must invoke ZERO behavioural tests, not a partial suite');
  assert.ok(proof.output.includes(BANNER),
    `the refusal must carry "${BANNER}"; got:\n${proof.output}`);
  assert.ok(proof.output.includes('UNKNOWN_SCOPE'),
    'the refusal must name its machine-readable reason code');
  assert.ok(!SUCCESS_WORDS.test(proof.output),
    `a refusal must not print anything readable as success:\n${proof.output}`);
});

test('an unclassifiable path does NOT suggest the release proof', () => {
  // check:release would "work" here, and that is exactly the problem: an
  // unmapped path is a taxonomy defect, and pointing operators at the most
  // expensive command teaches them to route around the fix.
  const proof = proofFor({'src/brand-new-unmapped-area/thing.js': 'export {};\n'});
  assert.ok(!proof.output.includes(RELEASE_COMMAND),
    `an unknown-scope refusal must not suggest ${RELEASE_COMMAND}`);
});

test('an UNCOMMITTED dependency edit refuses and names the release proof', () => {
  // The change is in the working tree only. Deriving the changed package fields
  // from committed revisions would report "no fields changed" and let the
  // broadest change in the repository take the modular path.
  const proof = proofFor({'package.json': withDependency('fixture-package')});
  assert.notEqual(proof.status, 0);
  assert.equal(proof.invocation, null,
    'a refusal must invoke ZERO behavioural tests');
  assert.ok(proof.output.includes(BANNER));
  assert.ok(proof.output.includes('RELEASE_PROOF_REQUIRED'),
    'the refusal must name its machine-readable reason code');
  assert.ok(proof.output.includes(RELEASE_COMMAND),
    'a release-proof refusal must say which stronger proof to run');
  assert.ok(!SUCCESS_WORDS.test(proof.output),
    `a refusal must not print anything readable as success:\n${proof.output}`);
});

test('a scripts-only package edit stays on the modular path', () => {
  // The commit that made `npm test` mean this command was itself a scripts-only
  // package.json edit. If that had demanded a release proof, the workflow would
  // have been unable to change its own test command.
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), UTF8));
  manifest.scripts = {...manifest.scripts, 'fixture:probe': 'node --version'};
  const proof = proofFor(
    {'package.json': `${JSON.stringify(manifest, null, 2)}\n`});
  assert.ok(!proof.output.includes(BANNER),
    `a scripts-only edit must not refuse; got:\n${proof.output}`);
  assert.notEqual(proof.invocation, null,
    'a scripts-only edit must select a real proof, not nothing');
});

test('a docs-only change executes the safety spine and the document\'s observers', () => {
  // A document cannot change behaviour, but a test that READS the document
  // (a documentation audit walking docs/) is that document's observer and
  // runs with it (proof-authority-integrity); nothing else does.
  const docPath = 'docs/development/note.md';
  const proof = proofFor({[docPath]: '# note\n'});
  assert.equal(proof.status, 0);
  assert.notEqual(proof.invocation, null,
    'inert does not mean unproved: the spine is unconditional');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, SUBSYSTEM_MANIFEST_PATH), UTF8));
  const observers = observersOf(manifest.observations, docPath,
    manifest.classes).map((observer) => observer.test);
  assert.deepEqual([...proof.invocation].sort(),
    [...new Set([...spine, ...observers])].sort(),
    'a docs-only change must run the spine, the observers, and nothing more');
});

test('a source change executes its owning subsystem AND the spine', () => {
  const proof = proofFor({'src/raft/fixture-consensus-thing.js': 'export {};\n'});
  assert.equal(proof.status, 0);
  const invoked = new Set(proof.invocation);
  for (const spineTest of spine) {
    assert.ok(invoked.has(spineTest),
      `${spineTest} is spine: it must run for every non-refused change`);
  }
  const owned = testsForSubsystem('storage-raft');
  assert.ok(owned.length > 0, 'the fixture subsystem must be non-empty');
  for (const ownedTest of owned) {
    assert.ok(invoked.has(ownedTest),
      `${ownedTest} owns the changed source: it must run`);
  }
});

test('the command never writes to the repository it inspects', () => {
  // The same read-only promise the static layer makes. Asserted here because
  // the orchestrator is the one that spawns other processes, and a spawned
  // generator writing to the tree would be invisible to a library-level test.
  const before = execGit(['status', '--porcelain'],
    {cwd: repo, encoding: UTF8});
  proofFor({'docs/development/note.md': '# note\n'});
  const after = execGit(['status', '--porcelain'],
    {cwd: repo, encoding: UTF8});
  assert.equal(after, before);
});

const SEEDED_SCOPE_BYTES = `${JSON.stringify({
  sha: '1'.repeat(40), fullCorpus: false, kind: 'PRECISE', tests: 1, testPaths: ['test/a.test.js'],
})}\n`;

function createDisposableGateRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-gate-cli-boundary-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, '.gitignore'), 'test-output/\n', UTF8);
  fs.writeFileSync(path.join(dir, 'README.md'), '# disposable\n', UTF8);
  fs.mkdirSync(path.join(dir, 'test/shards'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'test/manifests'), {recursive: true});
  fs.mkdirSync(path.join(dir, path.dirname(IMPORT_GRAPH_PATH)), {recursive: true});
  fs.writeFileSync(path.join(dir, 'test/sample.test.js'), 'import \'node:test\';\n', UTF8);
  const digests = {
    sourceDigest: 'fixture',
    producerInputDigest: 'fixture',
    resolverStateDigest: 'fixture',
    snapshotDigest: 'fixture',
  };
  fs.writeFileSync(
    path.join(dir, 'test/shards/safety-spine.json'),
    `${JSON.stringify({tests: ['test/sample.test.js']})}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'test/shards/impact-contracts.json'),
    `${JSON.stringify({schemaVersion: 1, contracts: [], coupledPairs: []})}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'test/shards/primary-classes.json'),
    `${JSON.stringify({schemaVersion: 1, files: {'test/sample.test.js': 'unit'}})}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'test/shards/resource-classes.json'),
    `${JSON.stringify({schemaVersion: 1, files: {'test/sample.test.js': 'ordinary'}})}\n`,
    UTF8,
  );
  fs.writeFileSync(
    path.join(dir, 'test/shards/subsystem-classes.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      classes: {'test/sample.test.js': 'test-infrastructure'},
      observations: {'test/sample.test.js': {files: [], dirs: [], scripts: []}},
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
    path.join(root, 'test/manifests/pre-push-stages.json'),
    path.join(dir, 'test/manifests/pre-push-stages.json'),
  );
  fs.copyFileSync(
    path.join(root, 'test/manifests/project-hardening-proof-postpush-manifest.json'),
    path.join(dir, 'test/manifests/project-hardening-proof-postpush-manifest.json'),
  );
  fs.writeFileSync(
    path.join(dir, 'test/manifests/developer-smoke-proof-manifest.json'),
    `${JSON.stringify({commands: [{id: 'sample', files: ['test/sample.test.js']}]})}\n`,
    UTF8,
  );
  execGit(['init', '--quiet'], {cwd: dir, encoding: UTF8});
  execGit(['config', 'user.email', 'fixture@example.invalid'], {cwd: dir, encoding: UTF8});
  execGit(['config', 'user.name', 'fixture'], {cwd: dir, encoding: UTF8});
  execGit(['add', '.'], {cwd: dir, encoding: UTF8});
  execGit(['commit', '--quiet', '-m', 'base'], {cwd: dir, encoding: UTF8});
  const links = ['scripts', 'src', 'node_modules', 'package.json', 'package-lock.json'];
  for (const name of links) {
    fs.symlinkSync(path.join(root, name), path.join(dir, name));
  }
  const env = {
    ...fixtureEnv(),
    [WORKSPACE_INJECTION_ENV]: links.join(','),
  };
  return {dir, env};
}

test('select-change-tests rejects unknown/misspelled flags, missing values, conflicts, and positionals with zero workers and intact proof-scope.json', () => {
  const sentinelPath = path.join(path.dirname(repo), 'runner-invocation.json');
  const scopePath = path.join(repo, PROOF_SCOPE_PATH);
  const excludePath = path.join(repo, '.git', 'info', 'exclude');
  const priorExclude = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, UTF8) : null;
  fs.mkdirSync(path.dirname(scopePath), {recursive: true});
  try {
    fs.writeFileSync(excludePath, `${priorExclude || ''}\ntest-output/\n`, UTF8);
    fs.writeFileSync(scopePath, SEEDED_SCOPE_BYTES, UTF8);
    const invalidCases = [
      {args: ['--dry-run'], expectPreviewHint: true},
      {args: ['--dryrun'], expectPreviewHint: true},
      {args: ['--plan'], expectPreviewHint: true},
      {args: ['--plan-summary'], expectPreviewHint: true},
      {args: ['--plan-summry'], expectPreviewHint: true},
      {args: ['--preview'], expectPreviewHint: true},
      {args: ['--explain-only'], expectPreviewHint: true},
      {args: ['--json'], expectPreviewHint: true},
      {args: ['--grep'], expectPreviewHint: false},
      {args: ['--base'], expectPreviewHint: false},
      {args: ['--base', '--explain'], expectPreviewHint: false},
      {args: ['--base', '--list'], expectPreviewHint: false},
      {args: ['--base='], expectPreviewHint: false},
      {args: ['--base', '   '], expectPreviewHint: false},
      {args: ['--head'], expectPreviewHint: false},
      {args: ['--head', '--list'], expectPreviewHint: false},
      {args: ['--explain=1'], expectPreviewHint: false},
      {args: ['--explain', '--explain'], expectPreviewHint: false},
      {args: ['--base', 'HEAD', '--base', 'HEAD'], expectPreviewHint: false},
      {args: ['--explain', '--list'], expectPreviewHint: false},
      {args: ['test/foo.test.js'], expectPositionalHint: true},
      {args: ['--', 'test/foo.test.js'], expectPositionalHint: true},
    ];
    for (const entry of invalidCases) {
      fs.rmSync(sentinelPath, {force: true});
      const res = spawnSync(
        process.execPath, ['scripts/select-change-tests.js', ...entry.args],
        {cwd: repo, encoding: UTF8, env: fixtureEnv()},
      );
      assert.equal(res.status, 1, `expected exit 1 for ${entry.args.join(' ')}`);
      assert.equal(fs.existsSync(sentinelPath), false,
        `zero workers must start for ${entry.args.join(' ')}`);
      assert.equal(fs.readFileSync(scopePath, UTF8), SEEDED_SCOPE_BYTES,
        `proof-scope.json must stay intact for ${entry.args.join(' ')}`);
      if (entry.expectPreviewHint) {
        assert.match(res.stderr, /--explain.*--list.*npm run test:plan/u);
      }
      if (entry.expectPositionalHint) {
        assert.match(res.stderr, /npm run test:file -- <file\.\.\.>/u);
      }
    }

    for (const helpFlag of ['--help', '-h']) {
      fs.rmSync(sentinelPath, {force: true});
      const help = spawnSync(
        process.execPath, ['scripts/select-change-tests.js', helpFlag],
        {cwd: repo, encoding: UTF8, env: fixtureEnv()},
      );
      assert.equal(help.status, 0, help.stderr);
      assert.equal(fs.existsSync(sentinelPath), false);
      assert.equal(fs.readFileSync(scopePath, UTF8), SEEDED_SCOPE_BYTES);
      assert.match(help.stdout, /npm test/u);
      assert.match(help.stdout, /npm run test:plan/u);
    }

    for (const validArgs of [
      ['--list'],
      ['--list', '--head', 'HEAD'],
      ['--base', 'HEAD', '--head', 'HEAD', '--list'],
      ['--explain'],
    ]) {
      fs.rmSync(sentinelPath, {force: true});
      const preview = spawnSync(
        process.execPath, ['scripts/select-change-tests.js', ...validArgs],
        {cwd: repo, encoding: UTF8, env: fixtureEnv()},
      );
      assert.equal(preview.status, 0, `${validArgs.join(' ')}: ${preview.stderr}`);
      assert.equal(fs.existsSync(sentinelPath), false);
      assert.equal(fs.readFileSync(scopePath, UTF8), SEEDED_SCOPE_BYTES);
    }
  } finally {
    if (priorExclude === null) fs.rmSync(excludePath, {force: true});
    else fs.writeFileSync(excludePath, priorExclude, UTF8);
    fs.rmSync(path.join(repo, 'test-output'), {recursive: true, force: true});
    fs.rmSync(sentinelPath, {force: true});
  }
});

test('select-change-tests prints resolved range, slow lanes, and requested placement mode before execution', () => {
  const autoEnv = fixtureEnv();
  delete autoEnv.LAGRANGE_PLACEMENT;
  const proof = proofFor({'docs/development/note.md': '# note\n'}, {env: autoEnv});
  assert.equal(proof.status, 0);
  assert.match(proof.output, /range: working tree \(worktree only\); lanes: exclusive=\d+, external-toolchain=\d+, cpu-heavy=\d+, ordinary=\d+; requested-placement: auto/u);
  const localProof = proofFor(
    {'docs/development/note.md': '# note\n'},
    {env: {...autoEnv, LAGRANGE_PLACEMENT: 'local'}},
  );
  assert.equal(localProof.status, 0);
  assert.match(localProof.output, /requested-placement: local/u);
});

test('push-gate-change-proof and check-fast-static reject invalid flags with zero side effects and intact proof-scope.json', (t) => {
  const {dir, env} = createDisposableGateRepo(t);
  const scopePath = path.join(dir, PROOF_SCOPE_PATH);
  fs.mkdirSync(path.dirname(scopePath), {recursive: true});
  fs.writeFileSync(scopePath, SEEDED_SCOPE_BYTES, UTF8);

  const gateCli = ['--preserve-symlinks-main', 'scripts/checks/push-gate-change-proof.js'];
  const invalidGateCases = [
    ['--dry-run'],
    ['--dryrun'],
    ['--plan'],
    ['--plan-summry'],
    ['--preview'],
    ['--explain-only'],
    ['--base'],
    ['--base', '--plan-summary'],
    ['--base', '--explain'],
    ['--base='],
    ['--plan-summary=true'],
    ['--plan-summary', '--plan-summary'],
    ['--plan-summary', '--plan-json'],
    ['--plan-summary', '--explain'],
    ['--plan-json', '--explain'],
    ['test/foo.test.js'],
    ['--', 'test/foo.test.js'],
  ];
  for (const args of invalidGateCases) {
    const res = spawnSync(process.execPath, [...gateCli, ...args], {cwd: dir, encoding: UTF8, env});
    assert.equal(res.status, 1, `expected exit 1 for push-gate ${args.join(' ')}`);
    assert.equal(fs.readFileSync(scopePath, UTF8), SEEDED_SCOPE_BYTES,
      `proof-scope.json must stay intact for push-gate ${args.join(' ')}`);
  }

  for (const helpFlag of ['--help', '-h']) {
    const help = spawnSync(
      process.execPath, [...gateCli, helpFlag], {cwd: dir, encoding: UTF8, env},
    );
    assert.equal(help.status, 0, help.stderr);
    assert.equal(fs.readFileSync(scopePath, UTF8), SEEDED_SCOPE_BYTES);
    assert.match(help.stdout, /npm run test:plan/u);
    assert.match(help.stdout, /--base <sha>/u);
  }

  const summary = spawnSync(
    process.execPath, [...gateCli, '--base', 'HEAD', '--plan-summary'],
    {cwd: dir, encoding: UTF8, env},
  );
  assert.equal(summary.status, 0, summary.stderr || summary.stdout);
  assert.match(summary.stdout, /Publication proof preview/u);
  assert.equal(fs.readFileSync(scopePath, UTF8), SEEDED_SCOPE_BYTES);

  const jsonPlan = spawnSync(
    process.execPath, [...gateCli, '--base', 'HEAD', '--plan-json'],
    {cwd: dir, encoding: UTF8, env},
  );
  assert.equal(jsonPlan.status, 0, jsonPlan.stderr || jsonPlan.stdout);
  assert.equal(JSON.parse(jsonPlan.stdout).ok, true);

  // Refused scope exits 1 on --explain without touching proof-scope.json.
  fs.writeFileSync(path.join(dir, 'unmapped-surface.xyz'), 'x\n', UTF8);
  const refusedExplain = spawnSync(
    process.execPath, [...gateCli, '--base', 'HEAD', '--explain'],
    {cwd: dir, encoding: UTF8, env},
  );
  assert.equal(refusedExplain.status, 1);
  assert.match(refusedExplain.stdout, /test stage: refused/u);
  assert.equal(fs.readFileSync(scopePath, UTF8), SEEDED_SCOPE_BYTES);

  // check-fast-static CLI strictness.
  const staticCli = ['--preserve-symlinks-main', 'scripts/check-fast-static.js'];
  for (const args of [['--dry-run'], ['--base'], ['--base', '--explain'], ['--base='], ['foo.js']]) {
    const res = spawnSync(
      process.execPath, [...staticCli, ...args], {cwd: dir, encoding: UTF8, env},
    );
    assert.equal(res.status, 1, `expected exit 1 for check-fast-static ${args.join(' ')}`);
  }
  const staticHelp = spawnSync(
    process.execPath, [...staticCli, '--help'], {cwd: dir, encoding: UTF8, env},
  );
  assert.equal(staticHelp.status, 0, staticHelp.stderr);
  assert.match(staticHelp.stdout, /--base <sha>/u);
});

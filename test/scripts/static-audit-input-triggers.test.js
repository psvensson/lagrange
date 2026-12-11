// Which static audits a push owes, decided from the proof-obligation
// registry (gate-work-consolidation). The rule that matters is the one that
// keeps the registry honest: skipping is admissible ONLY when every changed
// path is declared by some obligation, so an undeclared path or an empty
// range runs everything. Under-running is the failure this registry must
// never cause; over-running costs minutes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {
  COMPOSITE_SUBTASKS,
  PRIORITY_AUDIT_SCRIPTS,
  PROOF_OBLIGATIONS_JSON_SCHEMA,
  SERIAL_FIRST_AUDIT_SCRIPTS,
  STATIC_AUDIT_SCRIPTS,
  auditIsOwed,
  inputMatches,
  loadProofObligationsRegistry,
  runStaticAudits,
  skippingIsAdmissible,
  validateProofObligationsSchema,
} from '../../scripts/checks/run-static-audits.js';
import {
  logicalOwnerAndAmbiguitySummary,
} from '../../scripts/generate-global-owner-debt-inventory.js';

const REGISTRY_PATH = 'test/manifests/proof-obligations.json';
const UTF8 = 'utf8';

function registry() {
  return JSON.parse(fs.readFileSync(REGISTRY_PATH, UTF8));
}

function inputsByCommand() {
  const byCommand = new Map();
  for (const obligation of registry().obligations) {
    byCommand.set(obligation.command, {
      inputs: obligation.inputs,
      wholeTree: obligation.wholeTree === true,
    });
  }
  return byCommand;
}

function owedFor(changedPaths) {
  const byCommand = inputsByCommand();
  const maySkip = skippingIsAdmissible(changedPaths, byCommand);
  const owed = [];
  for (const [command, obligation] of byCommand) {
    if (maySkip && !auditIsOwed(obligation, changedPaths)) continue;
    owed.push(command);
  }
  return {maySkip, owed, total: byCommand.size};
}

test('a directory pattern matches by path segment, an exact one by path', () => {
  assert.equal(inputMatches('src/**', 'src/raft/log.js'), true);
  assert.equal(inputMatches('src/**', 'srcfile.js'), false,
    'a prefix without the separator is a different path');
  assert.equal(inputMatches('package.json', 'package.json'), true);
  assert.equal(inputMatches('package.json', 'package-lock.json'), false);
});

test('an undeclared changed path runs every audit', () => {
  const undeclared = owedFor(['.github/workflows/ci.yml', 'RELEASE.md']);
  assert.equal(undeclared.maySkip, false,
    'the registry cannot speak for a path no obligation declares');
  assert.equal(undeclared.owed.length, undeclared.total);
});

test('an empty range runs every audit: a stale base is not an unchanged tree', () => {
  for (const range of [[], null]) {
    const verdict = owedFor(range);
    assert.equal(verdict.maySkip, false);
    assert.equal(verdict.owed.length, verdict.total);
  }
});

test('a declared change skips only the audits that do not govern it', () => {
  const docs = owedFor(['CLAUDE.md']);
  assert.equal(docs.maySkip, true);
  assert.ok(docs.owed.length < docs.total, 'something is skipped');
  for (const command of ['npm run audit:doc-audience',
    'npm run audit:documentation-current']) {
    assert.ok(docs.owed.includes(command),
      `${command} governs CLAUDE.md and must run`);
  }
  assert.ok(!docs.owed.includes('npm run test:deps'),
    'a dependency graph audit owes nothing to a documentation change');
});

test('a source change still owes the source audits', () => {
  const source = owedFor(['src/raft/raft-rs-operation-port.js']);
  for (const command of ['npm run audit:file-size:from-report', 'npm run test:complexity',
    'npm run test:deps', 'npm run audit:guidelines']) {
    assert.ok(source.owed.includes(command), `${command} governs src/`);
  }
});

test('a whole-tree grep is never skipped, whatever the change', () => {
  // check-no-kiro-refs and check-no-legacy-naming grep every tracked file, so
  // no input list could be complete for them; the quest-note push is the
  // repository's commonest shape and used to skip them.
  for (const changed of [['solve/quests/x/log.ndjson'], ['architecture/x.md'],
    ['charts/lagrange-node/values.yaml'], ['CLAUDE.md']]) {
    const verdict = owedFor(changed);
    for (const command of ['npm run audit:no-kiro',
      'npm run audit:no-legacy-naming']) {
      assert.ok(verdict.owed.includes(command),
        `${command} greps the tree and must run for ${changed[0]}`);
    }
  }
});

test('an audit whose scan roots exceed its declaration is owed for those roots', () => {
  for (const [changed, command] of [
    [['solve/quests/x/log.ndjson'], 'npm run audit:documentation-current'],
    [['architecture/x.md'], 'npm run audit:documentation-current'],
    [['solve/specs/x/design.md'], 'npm run audit:roadmap-authority'],
    // The registry's contract owners are not all under src/: two live in
    // architecture/ and one under wit/, and the audit checks every owner path
    // exists, so a moved model must not slip through on an architecture-only
    // push.
    [['architecture/models/alloy/x.als'], 'npm run audit:impact-contracts'],
    [['wit/x.wit'], 'npm run audit:impact-contracts'],
    [['solve/quests/x/quest.json'], 'npm run audit:roadmap-authority'],
  ]) {
    assert.ok(owedFor(changed).owed.includes(command),
      `${command} scans ${changed[0]} and must run for it`);
  }
});

test('every obligation declares the checkers directory, because a checker decides what it proves', () => {
  for (const obligation of registry().obligations) {
    assert.ok(obligation.inputs.includes('scripts/**'),
      `${obligation.command} must re-run when its own implementation changes`);
  }
});

test('proof-obligations.json validates against PROOF_OBLIGATIONS_JSON_SCHEMA and drives static audit configuration', () => {
  const data = registry();
  assert.equal(PROOF_OBLIGATIONS_JSON_SCHEMA.additionalProperties, false);
  assert.equal(validateProofObligationsSchema(data), true);
  assert.equal(validateProofObligationsSchema({...data, extraTopField: true}), false);
  const loaded = loadProofObligationsRegistry();
  assert.equal(STATIC_AUDIT_SCRIPTS.length, 32);
  assert.equal(new Set(STATIC_AUDIT_SCRIPTS).size, STATIC_AUDIT_SCRIPTS.length,
    'STATIC_AUDIT_SCRIPTS must contain no duplicate audit entries');
  assert.deepEqual(loaded.staticAuditScripts, STATIC_AUDIT_SCRIPTS);
  for (const scriptName of [
    'audit:source-owner-index',
    'audit:leader-required-read-census',
    'audit:coordinator-sql-evaluation-census',
    'audit:contract-authoring-fidelity',
    'audit:partition-write-phase-field-producer-census',
    'audit:quest-log-append-only',
    'audit:closed-quest-shape',
    'audit:steering-diet',
    'audit:rule-set',
  ]) {
    assert.ok(STATIC_AUDIT_SCRIPTS.includes(scriptName),
      `${scriptName} must be wired into STATIC_AUDIT_SCRIPTS`);
  }
  assert.deepEqual(SERIAL_FIRST_AUDIT_SCRIPTS, ['steering:check']);
  assert.ok(PRIORITY_AUDIT_SCRIPTS.includes('test:unused:prod'));
  assert.ok(PRIORITY_AUDIT_SCRIPTS.includes('test:deps'));
  assert.ok(PRIORITY_AUDIT_SCRIPTS.includes('test:complexity'));
  assert.ok(PRIORITY_AUDIT_SCRIPTS.includes('test:complexity:cognitive'));
  assert.equal(COMPOSITE_SUBTASKS['audit:guidelines'].length, 9);
  assert.equal(COMPOSITE_SUBTASKS['test:metrics'].length, 4);
});

test('early preflight static audits trigger on their declared inputs', () => {
  for (const [changed, command] of [
    [['src/control-plane/x.js'], 'npm run audit:leader-required-read-census'],
    [['src/control-plane/x.js'], 'npm run audit:source-owner-index'],
    [['src/partition/x.js'], 'npm run audit:partition-write-phase-field-producer-census'],
    [['src/query/x.js'], 'npm run audit:coordinator-sql-evaluation-census'],
    [
      ['src/partition/partition-write-footprint-contract.js'],
      'npm run audit:contract-authoring-fidelity',
    ],
    [['solve/quests/x/log.ndjson'], 'npm run audit:quest-log-append-only'],
    [['solve/quests/x/quest.json'], 'npm run audit:closed-quest-shape'],
    // Closed quests may declare required proof artifacts outside solve/quests/**
    // (for example solve/oracle/steering-stabilization-20261022.json or any
    // repo-relative scriptArtifacts/oracle/test-receipt path), so
    // audit:closed-quest-shape declares wholeTree: true and is never skipped.
    [
      ['solve/oracle/steering-stabilization-20261022.json'],
      'npm run audit:closed-quest-shape',
    ],
    [['solve/evidence/example.receipt.json'], 'npm run audit:closed-quest-shape'],
    [['docs/evidence/arbitrary-artifact.json'], 'npm run audit:closed-quest-shape'],
    [['CLAUDE.md'], 'npm run audit:closed-quest-shape'],
    [['docs/steering/rules.md'], 'npm run audit:steering-diet'],
    [['docs/steering/rule-set.json'], 'npm run audit:rule-set'],
    [['AGENTS.md'], 'npm run audit:steering-diet'],
    [['AGENTS.md'], 'npm run audit:rule-set'],
  ]) {
    assert.ok(owedFor(changed).owed.includes(command),
      `${command} must be owed when ${changed[0]} changes`);
  }
});

test('logicalOwnerAndAmbiguitySummary aggregates logical-owner footprint and unowned source fallbacks', () => {
  const summary = logicalOwnerAndAmbiguitySummary([
    {
      key: 'semantic:priority_recovery_owner/priority_recovery_snapshot_projection',
      owner: 'priority_recovery_owner',
      boundary: 'priority_recovery_snapshot_projection',
      classification: 'declared-owner-rule',
      ownerAreas: ['src/control-plane'],
      fileCount: 2,
      signalCount: 4,
      complexity: 2,
      cognitive: 1,
      oversizedFiles: 1,
      duplicatedLines: 0,
      cycleGroups: 0,
      lintExclusions: 0,
      importIn: 5,
      importOut: 3,
      score: 28,
      topPaths: ['src/control-plane/priority-recovery-snapshot.js'],
    },
    {
      key: 'semantic:priority_recovery_owner/priority_recovery_observation_snapshot',
      owner: 'priority_recovery_owner',
      boundary: 'priority_recovery_observation_snapshot',
      classification: 'declared-owner-rule',
      ownerAreas: ['src/control-plane'],
      fileCount: 1,
      signalCount: 1,
      complexity: 1,
      cognitive: 0,
      oversizedFiles: 0,
      duplicatedLines: 0,
      cycleGroups: 0,
      lintExclusions: 0,
      importIn: 2,
      importOut: 1,
      score: 4,
      topPaths: ['src/control-plane/priority-recovery-observation-snapshot.js'],
    },
    {
      key: 'area:src/raft',
      owner: null,
      boundary: 'src/raft',
      classification: 'owner-area-fallback',
      ownerAreas: ['src/raft'],
      fileCount: 3,
      signalCount: 5,
      complexity: 3,
      cognitive: 2,
      oversizedFiles: 0,
      duplicatedLines: 10,
      cycleGroups: 0,
      lintExclusions: 0,
      importIn: 8,
      importOut: 4,
      score: 29,
      topPaths: ['src/raft/log.js'],
    },
  ]);
  assert.equal(summary.declaredLogicalOwnerCount, 1);
  assert.equal(summary.multiBoundaryLogicalOwnerCount, 1);
  assert.equal(summary.declaredOwnerFileCount, 3);
  assert.equal(summary.declaredOwnerSignalCount, 5);
  assert.equal(summary.declaredOwnerScore, 32);
  assert.equal(summary.logicalOwners[0].owner, 'priority_recovery_owner');
  assert.equal(summary.logicalOwners[0].boundaryCount, 2);
  assert.equal(summary.contractAmbiguity.unownedSourceBoundaryCount, 1);
  assert.equal(summary.contractAmbiguity.unownedSourceFileCount, 3);
  assert.equal(summary.contractAmbiguity.unownedSourceSignalCount, 5);
  assert.equal(summary.contractAmbiguity.unownedSourceScore, 29);
});

const CHAIN_UNDER_TEST = [
  'npm run test:deps',
  'npm run audit:file-size:from-report',
  'npm run test:complexity:from-report',
  'npm run audit:doc-audience',
  'npm run audit:documentation-current',
  'npm run audit:no-kiro',
  'npm run audit:no-legacy-naming',
  'npm run audit:closed-quest-shape',
].join(' && ');

const ALL_CHAIN_SCRIPTS = Object.freeze([
  'test:deps',
  'audit:file-size:from-report',
  'test:complexity:from-report',
  'audit:doc-audience',
  'audit:documentation-current',
  'audit:no-kiro',
  'audit:no-legacy-naming',
  'audit:closed-quest-shape',
]);

function createGitFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'static-audit-range-'));
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-audit-lock-'));
  t.after(() => {
    fs.rmSync(root, {recursive: true, force: true});
    fs.rmSync(lockDir, {recursive: true, force: true});
  });
  const git = (args) => {
    const result = spawnGit(
      ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
      {cwd: root, encoding: UTF8},
    );
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git(['init', '-q']);
  const obligationsTarget = path.join(root, REGISTRY_PATH);
  fs.mkdirSync(path.dirname(obligationsTarget), {recursive: true});
  fs.copyFileSync(REGISTRY_PATH, obligationsTarget);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'See AGENTS.md\n', UTF8);
  fs.writeFileSync(path.join(root, 'RELEASE.md'), 'Release notes\n', UTF8);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);
  return {root, lockDir, git, baseSha};
}

async function runChainFixture({root, lockDir, baseSha, extraFlags = []}) {
  const executed = [];
  const env = {LAB_LOCK_DIR: lockDir};
  if (baseSha !== undefined) env.LAGRANGE_CHECK_BASE = baseSha;
  const exitCode = await runStaticAudits({
    argv: ['node', 'run-static-audits.js', '--chain', CHAIN_UNDER_TEST, ...extraFlags],
    root,
    env,
    log: () => {},
    reservationOptions: {maxWaitMs: 0, registerSignalHandlers: false},
    thermalOptions: {
      poll: 1,
      attempts: 1,
      sleep: async () => {},
      read: () => ({status: 'unavailable', reason: 'test'}),
    },
    watchdogOptions: {
      intervalMs: 60_000,
      read: () => ({status: 'unavailable', reason: 'test'}),
    },
    runLeaf: async (scriptName) => {
      executed.push(scriptName);
      return {exitCode: 0, output: '', scriptName};
    },
  });
  assert.equal(exitCode, 0);
  return executed;
}

test('--chain without --range-aware runs all chained scripts even on docs-only ranges', async (t) => {
  const {root, lockDir, git, baseSha} = createGitFixture(t);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'See AGENTS.md (updated)\n', UTF8);
  git(['add', 'CLAUDE.md']);
  git(['commit', '-q', '-m', 'docs only']);
  const executed = await runChainFixture({root, lockDir, baseSha});
  assert.deepEqual([...executed].sort(), [...ALL_CHAIN_SCRIPTS].sort());
});

test('--chain with --range-aware on a declared docs-only range skips non-governing audits and keeps governing, wholeTree, and unlisted audits', async (t) => {
  const {root, lockDir, git, baseSha} = createGitFixture(t);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'See AGENTS.md (updated)\n', UTF8);
  git(['add', 'CLAUDE.md']);
  git(['commit', '-q', '-m', 'docs only']);
  const executed = await runChainFixture({
    root,
    lockDir,
    baseSha,
    extraFlags: ['--range-aware'],
  });
  assert.equal(executed.includes('test:deps'), false,
    'test:deps does not govern CLAUDE.md and must be skipped');
  assert.equal(executed.includes('audit:file-size:from-report'), false,
    'audit:file-size:from-report does not govern CLAUDE.md and must be skipped');
  for (const required of [
    'audit:doc-audience',
    'audit:documentation-current',
    'audit:no-kiro',
    'audit:no-legacy-naming',
    'audit:closed-quest-shape',
    'test:complexity:from-report',
  ]) {
    assert.equal(executed.includes(required), true,
      `${required} must still run on CLAUDE.md range (governing, wholeTree, or unlisted fail-closed)`);
  }
});

test('--chain with --range-aware fails closed on undeclared paths, empty ranges, and unbounded ranges', async (t) => {
  const {root, lockDir, git, baseSha} = createGitFixture(t);
  // Empty range: base === HEAD.
  const emptyExecuted = await runChainFixture({
    root,
    lockDir,
    baseSha,
    extraFlags: ['--range-aware'],
  });
  assert.deepEqual([...emptyExecuted].sort(), [...ALL_CHAIN_SCRIPTS].sort(),
    'empty range must fail closed and run every chained script');

  // Unbounded range: no LAGRANGE_CHECK_BASE and no origin/main ref.
  const unboundedExecuted = await runChainFixture({
    root,
    lockDir,
    baseSha: undefined,
    extraFlags: ['--range-aware'],
  });
  assert.deepEqual([...unboundedExecuted].sort(), [...ALL_CHAIN_SCRIPTS].sort(),
    'unbounded range must fail closed and run every chained script');

  // Undeclared changed path: RELEASE.md is not declared by any obligation.
  fs.writeFileSync(path.join(root, 'RELEASE.md'), 'Release notes (updated)\n', UTF8);
  git(['add', 'RELEASE.md']);
  git(['commit', '-q', '-m', 'undeclared path']);
  const undeclaredExecuted = await runChainFixture({
    root,
    lockDir,
    baseSha,
    extraFlags: ['--range-aware'],
  });
  assert.deepEqual([...undeclaredExecuted].sort(), [...ALL_CHAIN_SCRIPTS].sort(),
    'undeclared changed path must fail closed and run every chained script');
});

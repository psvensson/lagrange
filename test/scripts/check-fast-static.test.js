// Contract for the fast static layer.
//
// The property that matters most is READ-ONLY. A developer runs `check`
// mid-edit; a command that regenerates artefacts underneath them corrupts their
// working state and, worse, can make a stale-artefact failure disappear by
// fixing it silently. This was a live problem in the old workflow, where
// steering:check regenerated a pack and then diffed it, so running the verifier
// changed what the verifier was verifying.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  FAST_STATIC_RECEIPT_ENV,
  FAST_STATIC_RECEIPT_SCHEMA,
  GLOBAL_FAST_STATIC_CHECKS,
  STATIC_AUDIT_RECEIPT_MACHINERY_PATHS,
  buildFastStaticReceipt,
  describeRange,
  rangeWarnings,
  runFastStatic,
  summaryLine,
  verifyFastStaticReceipt,
} from '../../scripts/check-fast-static.js';
import {
  RANGE_SOURCE,
} from '../../scripts/checks/change-selection-constants.js';
import {
  changedCandidatePaths,
  javaScriptPaths,
  withoutWorkspaceInjections,
} from '../../scripts/checks/changed-paths.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';

const root = process.cwd();
const UTF8 = 'utf8';
const HASH = 'sha256';

// Fingerprint every candidate path's bytes, so any write anywhere is visible.
function worktreeFingerprint() {
  const list = (args) => execGit(args,
    {cwd: root, encoding: UTF8})
    .split('\n').map((line) => line.trim()).filter(Boolean);
  const paths = [...new Set([
    ...list(['ls-files']),
    ...list(['ls-files', '--others', '--exclude-standard']),
  ])].sort();
  const hash = crypto.createHash(HASH);
  for (const candidate of paths) {
    const absolute = path.join(root, candidate);
    hash.update(candidate);
    try {
      hash.update(fs.readFileSync(absolute));
    } catch {
      hash.update('<unreadable>');
    }
  }
  return {digest: hash.digest('hex'), count: paths.length};
}

// One fingerprinted run serves every contract below: fast static is read-only
// over an unchanged tree, so repeating it (it spawns the whole cheap layer)
// would only re-measure the same outcome.
let fingerprintedRun = null;
function fingerprintedFastStatic() {
  if (fingerprintedRun === null) {
    const before = worktreeFingerprint();
    const outcome = runFastStatic({});
    fingerprintedRun = {after: worktreeFingerprint(), before, outcome};
  }
  return fingerprintedRun;
}

test('fast static is READ-ONLY: it never writes to the worktree', () => {
  const {after, before} = fingerprintedFastStatic();
  assert.equal(after.count, before.count,
    'fast static added or removed a file');
  assert.equal(after.digest, before.digest,
    'fast static modified tracked or untracked bytes; a check a developer ' +
    'runs mid-edit must never rewrite their tree');
});

test('fast static reports its own duration and per-check timings', () => {
  // So a later slowdown can be attributed rather than guessed at.
  const {outcome} = fingerprintedFastStatic();
  assert.ok(outcome.totalMs > 0);
  assert.ok(outcome.results.length > 0);
  const byScript = new Map();
  for (const result of outcome.results) {
    assert.equal(typeof result.ms, 'number');
    assert.ok(result.script, 'every check reports which command it was');
    assert.equal(byScript.has(result.script), false,
      `fast static must not run ${result.script} twice`);
    byScript.set(result.script, result);
  }
  for (const expected of [
    'audit:leader-required-read-census',
    'audit:coordinator-sql-evaluation-census',
    'audit:contract-authoring-fidelity',
    'audit:partition-write-phase-field-producer-census',
    'audit:quest-log-append-only',
    'audit:closed-quest-shape',
    'audit:steering-diet',
    'audit:rule-set',
  ]) {
    const entry = byScript.get(expected);
    assert.ok(entry, `fast static must run ${expected} in early preflight`);
    assert.equal(entry.ok, true, `${expected} must pass in fast static: ${entry.output}`);
  }
  assert.equal(byScript.has('audit:source-owner-index'), false,
    'audit:source-owner-index depends on the generated import graph and stays ' +
    'in test:static:postpush rather than fresh-checkout fast static');
});

test('changed-path derivation is one shared definition', () => {
  // The selector and the static layer must agree on "changed", or a scoped
  // check can silently examine nothing while reporting success.
  const changed = changedCandidatePaths({root});
  assert.ok(Array.isArray(changed));
  const {outcome} = fingerprintedFastStatic();
  assert.deepEqual(outcome.changed, changed);
  assert.deepEqual(outcome.changedJs, javaScriptPaths(changed));
  const sizeCheck = outcome.results.find((result) => result.script === 'audit:file-size');
  if (outcome.changedJs.length > 0) {
    assert.ok(sizeCheck, 'changed JavaScript receives the per-file size check');
    assert.deepEqual(sizeCheck.args,
      ['run', 'audit:file-size', '--', '--base', 'HEAD', ...outcome.changedJs],
      'the worktree check pins HEAD instead of inheriting a different ambient base');
  } else {
    assert.equal(sizeCheck, undefined, 'no changed JavaScript means no scoped size claim');
  }
});

test('untracked files are candidates, not invisible until staged', () => {
  // A brand-new src/foo.js must be linted BEFORE `git add`, or the checks lapse
  // exactly when a human is least likely to look. Asserted against git's own
  // untracked list rather than by writing a probe file, so this test is itself
  // read-only - a test for a read-only contract should not dirty the tree.
  // What the assembling layer declared it injected (a lab placement's linked
  // tools/alloy-* directory) is workspace, not repository content.
  const untracked = withoutWorkspaceInjections(execGit(
    ['ls-files', '--others', '--exclude-standard'],
    {cwd: root, encoding: UTF8})
    .split('\n').map((line) => line.trim()).filter(Boolean));
  const changed = changedCandidatePaths({root});
  for (const candidate of untracked) {
    assert.ok(changed.includes(candidate),
      `${candidate} is untracked and non-ignored, so it must be a candidate`);
  }
});

test('the range is printed with its source and an empty one is warned about', () => {
  // A green run must be readable against the range it proved. "ok" over a
  // range with no JavaScript is a docs-only change or a hole, and the line
  // that distinguishes them is the warning.
  assert.equal(describeRange({base: 'abc123', source: RANGE_SOURCE.PUBLICATION}),
    'proof range: abc123..HEAD (publication merge-base)');
  assert.equal(describeRange({base: null, source: RANGE_SOURCE.WORKTREE}),
    'proof range: worktree only (no publication remote)');
  const published = {base: 'abc123', source: RANGE_SOURCE.PUBLICATION};
  const worktree = {base: null, source: RANGE_SOURCE.WORKTREE};
  assert.deepEqual(rangeWarnings({range: published, changedJs: ['src/a.js']}), []);
  const empty = rangeWarnings({range: published, changedJs: []});
  assert.equal(empty.length, 1);
  assert.match(empty[0], /examined nothing/u);
  // A silent fallback to the working tree is the same hole in a different
  // coat: nothing committed was examined, so it is warned about the same way.
  const fallback = rangeWarnings({range: worktree, changedJs: ['src/a.js']});
  assert.equal(fallback.length, 1);
  assert.match(fallback[0], /only the working tree was proved/u);
  assert.equal(rangeWarnings({range: worktree, changedJs: []}).length, 2);
  assert.equal(summaryLine({failures: [], warnings: [], totalMs: 7}),
    'fast-static: ok in 7ms');
  assert.equal(summaryLine({failures: [], warnings: empty, totalMs: 7}),
    'fast-static: ok (0 JavaScript changed) in 7ms',
    'a green verdict over an empty range says so on the verdict line itself');
  assert.equal(summaryLine({failures: [], warnings: fallback, totalMs: 7}),
    'fast-static: ok (worktree only) in 7ms');
  assert.equal(summaryLine({failures: [{}], warnings: [], totalMs: 7}),
    'fast-static: FAIL in 7ms');

  const {outcome} = fingerprintedFastStatic();
  assert.deepEqual(outcome.range, {base: null, source: RANGE_SOURCE.WORKTREE},
    'a library call with no base proves the working tree and says so');
  assert.deepEqual(outcome.warnings,
    rangeWarnings({range: outcome.range, changedJs: outcome.changedJs}));
});

test('fast static refuses a declared range Git cannot read', () => {
  assert.throws(() => runFastStatic({base: '0'.repeat(40)}),
    /Invalid revision range/u);
});

function fixtureGit(cwd, args) {
  return execGit(args, {cwd, encoding: UTF8, env: gitProcessEnvironment()}).trim();
}

function writeFixtureFile(cwd, relativePath, content) {
  const fullPath = path.join(cwd, relativePath);
  fs.mkdirSync(path.dirname(fullPath), {recursive: true});
  fs.writeFileSync(fullPath, content, UTF8);
}

function fixtureScripts() {
  const scripts = {};
  for (const name of GLOBAL_FAST_STATIC_CHECKS) {
    scripts[name] = `node -e "process.exit(0)" # ${name}`;
  }
  return scripts;
}

function createReceiptFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-fast-static-receipt-'));
  fixtureGit(dir, ['-c', 'init.defaultBranch=main', 'init']);
  fixtureGit(dir, ['config', 'user.name', 'Lagrange Test']);
  fixtureGit(dir, ['config', 'user.email', 'test@lagrange.invalid']);
  writeFixtureFile(dir, '.gitignore', 'node_modules\ntest-output/\n');
  writeFixtureFile(dir, 'package.json',
    JSON.stringify({name: 'fixture', version: '1.0.0', scripts: fixtureScripts()}, null, 2));
  writeFixtureFile(dir, 'package-lock.json', '{"lockfileVersion":3}\n');
  writeFixtureFile(dir, 'node_modules/.package-lock.json', '{"lockfileVersion":3,"packages":{}}\n');
  writeFixtureFile(dir, 'node_modules/dependency-cruiser/package.json', '{"version":"17.3.8"}\n');
  writeFixtureFile(dir, 'scripts/check-fast-static.js', '// fixture check-fast-static\n');
  writeFixtureFile(dir, 'scripts/checks/run-static-audits.js', '// fixture run-static-audits\n');
  writeFixtureFile(dir, 'README.md', '# fixture\n');
  fixtureGit(dir, ['add', '.']);
  fixtureGit(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'base']);
  const baseSha = fixtureGit(dir, ['rev-parse', 'HEAD']);
  writeFixtureFile(dir, 'README.md', '# fixture updated\n');
  fixtureGit(dir, ['add', 'README.md']);
  fixtureGit(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'docs change']);
  const headSha = fixtureGit(dir, ['rev-parse', 'HEAD']);
  const headTree = fixtureGit(dir, ['rev-parse', 'HEAD^{tree}']);
  return {
    dir, baseSha, headSha, headTree,
    cleanup: () => fs.rmSync(dir, {recursive: true, force: true}),
  };
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

function resignReceipt(receipt) {
  const copy = {...receipt};
  delete copy.receiptDigest;
  const receiptDigest = crypto.createHash(HASH).update(canonicalize(copy)).digest('hex');
  return {...copy, receiptDigest};
}

function writeReceiptJson(filePath, receipt) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  fs.writeFileSync(filePath, `${JSON.stringify(receipt, null, 2)}\n`, UTF8);
  return filePath;
}

function syntheticPassRunner(failingScript = null) {
  return (script) => ({
    script,
    ok: script !== failingScript,
    exitCode: script === failingScript ? 1 : 0,
    signal: null,
    ms: 3,
    output: script === failingScript ? 'synthetic failure' : '',
  });
}

test('fast static exports canonical receipt constants and 20 global checks', () => {
  assert.equal(GLOBAL_FAST_STATIC_CHECKS.length, 20);
  assert.equal(new Set(GLOBAL_FAST_STATIC_CHECKS).size, 20);
  assert.ok(GLOBAL_FAST_STATIC_CHECKS.includes('test:deps'));
  assert.equal(FAST_STATIC_RECEIPT_SCHEMA, 'lagrange-static-audit-evidence/v1');
  assert.equal(FAST_STATIC_RECEIPT_ENV, 'LAGRANGE_STATIC_AUDIT_RECEIPT_OUT');
  assert.deepEqual(STATIC_AUDIT_RECEIPT_MACHINERY_PATHS, [
    'scripts/check-fast-static.js',
    'scripts/checks/run-static-audits.js',
  ]);
});

test('opt-in receipt binds all 20 checks, candidate, runtime, machinery, and digest; default stays read-only', () => {
  const fixture = createReceiptFixtureRepo();
  try {
    const receiptPath = path.join(fixture.dir, 'test-output/analysis/fast-static-receipt.json');
    const readOnlyOutcome = runFastStatic({
      cwd: fixture.dir,
      base: fixture.baseSha,
      env: {...gitProcessEnvironment(), [FAST_STATIC_RECEIPT_ENV]: receiptPath},
      runCheck: syntheticPassRunner(),
    });
    assert.equal(readOnlyOutcome.failures.length, 0);
    assert.equal(readOnlyOutcome.receipt, null);
    assert.equal(fs.existsSync(receiptPath), false,
      'default runFastStatic stays strictly read-only even when env var is present');

    const outcome = runFastStatic({
      cwd: fixture.dir,
      base: fixture.baseSha,
      receiptOut: 'test-output/analysis/fast-static-receipt.json',
      env: gitProcessEnvironment(),
      runCheck: syntheticPassRunner(),
    });
    assert.equal(outcome.failures.length, 0);
    assert.equal(outcome.receipt.written, true);
    assert.equal(fs.existsSync(receiptPath), true);

    const parsed = JSON.parse(fs.readFileSync(receiptPath, UTF8));
    assert.equal(parsed.schema, FAST_STATIC_RECEIPT_SCHEMA);
    assert.deepEqual(parsed.candidate, {
      sha: fixture.headSha, tree: fixture.headTree, clean: true,
    });
    assert.equal(parsed.checkBase, fixture.baseSha);
    assert.equal(parsed.checks.length, 20);
    assert.equal(parsed.runtime.nodeVersion, process.version);
    assert.equal(parsed.runtime.platform, process.platform);
    assert.equal(parsed.runtime.arch, process.arch);
    assert.equal('hostname' in parsed.runtime, false);
    assert.equal('host' in parsed.runtime, false);
    assert.match(parsed.machineryDigest, /^[0-9a-f]{64}$/u);
    assert.match(parsed.receiptDigest, /^[0-9a-f]{64}$/u);

    const verified = verifyFastStaticReceipt({
      cwd: fixture.dir,
      receiptPath,
      expectedCheckBase: fixture.baseSha,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.verifiedScripts.length, 20);
  } finally {
    fixture.cleanup();
  }
});

test('pre-existing receipt is deleted on check failure and dirty checkout refuses writing', () => {
  const fixture = createReceiptFixtureRepo();
  try {
    const receiptPath = path.join(fixture.dir, 'test-output/analysis/fast-static-receipt.json');
    writeReceiptJson(receiptPath, {stale: true});
    const failed = runFastStatic({
      cwd: fixture.dir,
      base: fixture.baseSha,
      receiptOut: receiptPath,
      env: gitProcessEnvironment(),
      runCheck: syntheticPassRunner('test:deps'),
    });
    assert.equal(failed.failures.length, 1);
    assert.equal(failed.receipt.written, false);
    assert.equal(failed.receipt.reason, 'checks-failed');
    assert.equal(fs.existsSync(receiptPath), false,
      'stale pre-existing receipt must be deleted before running checks');

    writeReceiptJson(receiptPath, {stale: true});
    writeFixtureFile(fixture.dir, 'README.md', '# dirty checkout\n');
    const dirty = runFastStatic({
      cwd: fixture.dir,
      base: fixture.baseSha,
      receiptOut: receiptPath,
      env: gitProcessEnvironment(),
      runCheck: syntheticPassRunner(),
    });
    assert.equal(dirty.receipt.written, false);
    assert.equal(dirty.receipt.error, true);
    assert.equal(dirty.receipt.reason, 'checkout-not-clean');
    assert.equal(fs.existsSync(receiptPath), false);
    assert.match(summaryLine(dirty), /^fast-static: FAIL/u);
  } finally {
    fixture.cleanup();
  }
});

test('cross-host verification succeeds when hostname changes and platform/arch/nodeVersion/digests match', (t) => {
  const fixture = createReceiptFixtureRepo();
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-fast-static-clone-'));
  try {
    t.mock.method(os, 'hostname', () => 'gate-vm-ubuntu-01');
    const receiptPath = path.join(fixture.dir, 'test-output/analysis/fast-static-receipt.json');
    const produced = runFastStatic({
      cwd: fixture.dir,
      base: fixture.baseSha,
      receiptOut: receiptPath,
      env: gitProcessEnvironment(),
      runCheck: syntheticPassRunner(),
    });
    assert.equal(produced.receipt.written, true);

    fixtureGit(cloneDir, ['clone', '--quiet', fixture.dir, '.']);
    writeFixtureFile(cloneDir, 'node_modules/.package-lock.json',
      fs.readFileSync(path.join(fixture.dir, 'node_modules/.package-lock.json'), UTF8));
    const depcruisePkg = path.join(fixture.dir, 'node_modules/dependency-cruiser/package.json');
    writeFixtureFile(cloneDir, 'node_modules/dependency-cruiser/package.json',
      fs.readFileSync(depcruisePkg, UTF8));
    const copiedReceipt = path.join(cloneDir, 'test-output/analysis/fast-static-receipt.json');
    fs.mkdirSync(path.dirname(copiedReceipt), {recursive: true});
    fs.copyFileSync(receiptPath, copiedReceipt);

    t.mock.method(os, 'hostname', () => 'analysis-vm-ubuntu-99');
    const verified = verifyFastStaticReceipt({
      cwd: cloneDir,
      receiptPath: copiedReceipt,
      expectedCheckBase: fixture.baseSha,
    });
    assert.equal(verified.ok, true);
  } finally {
    fixture.cleanup();
    fs.rmSync(cloneDir, {recursive: true, force: true});
  }
});

test('verifyFastStaticReceipt rejects missing, malformed, tampered, and mismatched candidate/base receipts', () => {
  const fixture = createReceiptFixtureRepo();
  try {
    const receiptPath = path.join(fixture.dir, 'test-output/analysis/fast-static-receipt.json');
    const valid = buildFastStaticReceipt({
      cwd: fixture.dir,
      checkBase: fixture.baseSha,
      results: GLOBAL_FAST_STATIC_CHECKS.map((script) => ({
        script, ok: true, exitCode: 0, signal: null, ms: 2,
      })),
    });

    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'receipt-missing');

    writeFixtureFile(fixture.dir, 'test-output/analysis/fast-static-receipt.json', '{not-json');
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'receipt-malformed');

    writeReceiptJson(receiptPath, {...valid, checkBase: 'a'.repeat(40)});
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'digest-mismatch');

    writeReceiptJson(receiptPath, resignReceipt({...valid, schema: 'wrong/v0'}));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'schema-mismatch');

    writeReceiptJson(receiptPath, resignReceipt({
      ...valid, candidate: {...valid.candidate, sha: 'b'.repeat(40)},
    }));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'candidate-sha-mismatch');

    writeReceiptJson(receiptPath, resignReceipt({
      ...valid, candidate: {...valid.candidate, tree: 'c'.repeat(40)},
    }));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'candidate-tree-mismatch');

    writeReceiptJson(receiptPath, resignReceipt({
      ...valid, candidate: {...valid.candidate, clean: false},
    }));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'candidate-not-clean');

    writeReceiptJson(receiptPath, valid);
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.headSha,
    }).reason, 'check-base-mismatch');

    writeFixtureFile(fixture.dir, 'untracked-drift.txt', 'dirty\n');
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'checkout-dirty');
  } finally {
    fixture.cleanup();
  }
});

test('verifyFastStaticReceipt rejects command drift, runtime/machinery mismatch, failed/interrupted checks, and self-admission', () => {
  const fixture = createReceiptFixtureRepo();
  try {
    const receiptPath = path.join(fixture.dir, 'test-output/analysis/fast-static-receipt.json');
    const valid = buildFastStaticReceipt({
      cwd: fixture.dir,
      checkBase: fixture.baseSha,
      results: GLOBAL_FAST_STATIC_CHECKS.map((script) => ({
        script, ok: true, exitCode: 0, signal: null, ms: 2,
      })),
    });

    writeReceiptJson(receiptPath, valid);
    const driftedScripts = {...fixtureScripts(), 'test:deps': 'depcruise --different'};
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
      packageScripts: driftedScripts,
    }).reason, 'command-drift');

    writeReceiptJson(receiptPath, resignReceipt({
      ...valid, runtime: {...valid.runtime, nodeVersion: 'v18.0.0'},
    }));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'runtime-mismatch');

    writeReceiptJson(receiptPath, resignReceipt({
      ...valid, runtime: {...valid.runtime, depcruiseToolsDigest: 'd'.repeat(64)},
    }));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'runtime-mismatch');

    writeReceiptJson(receiptPath, resignReceipt({
      ...valid, machineryDigest: 'e'.repeat(64),
    }));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'machinery-digest-mismatch');

    writeReceiptJson(receiptPath, resignReceipt({
      ...valid,
      checks: valid.checks.map((c) => (c.scriptName === 'test:deps' ? {...c, exitCode: 1} : c)),
    }));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'check-failed');

    writeReceiptJson(receiptPath, resignReceipt({
      ...valid,
      checks: valid.checks.map((c) =>
        (c.scriptName === 'test:deps' ? {...c, signal: 'SIGTERM'} : c)),
    }));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'check-failed');

    writeReceiptJson(receiptPath, resignReceipt({...valid, checks: valid.checks.slice(0, 19)}));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'checks-incomplete');

    writeReceiptJson(receiptPath, valid);
    for (const machineryPath of STATIC_AUDIT_RECEIPT_MACHINERY_PATHS) {
      const refusal = verifyFastStaticReceipt({
        cwd: fixture.dir,
        receiptPath,
        expectedCheckBase: fixture.baseSha,
        changedPaths: [machineryPath],
      });
      assert.equal(refusal.ok, false);
      assert.equal(refusal.reason, 'proof-machinery-changed');
      assert.equal(refusal.selfAdmission, true);
    }

    fs.rmSync(path.join(fixture.dir, 'node_modules/dependency-cruiser/package.json'));
    assert.equal(verifyFastStaticReceipt({
      cwd: fixture.dir, receiptPath, expectedCheckBase: fixture.baseSha,
    }).reason, 'runtime-unavailable');
  } finally {
    fixture.cleanup();
  }
});

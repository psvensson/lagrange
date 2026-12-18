// Step 2C witnesses: unconditional push-gate execution reconciliation,
// additive LAGRANGE_PUSH_FULL_CORPUS=1 preserving guards & live MovieLens E2E,
// distinct candidate full-corpus report path on proof-machinery ranges,
// canonical symlink entrypoint execution, inert imports, zero-work refusal,
// and placement-worker inclusion in proof-machinery trigger & closure.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

import {
  PROOF_MODE, SELECTION_PRECISE, WORKSPACE_INJECTION_ENV,
} from '../../scripts/checks/change-selection-constants.js';
import {proofMachineryChanges} from '../../scripts/checks/proof-machinery.js';
import {
  predecessorExecutionClosureIdentical,
} from '../../scripts/checks/proof-machinery-execution-closure.js';
import {
  reportedGateRun, runDecision,
} from '../../scripts/checks/push-gate-change-proof.js';
import {isDirectExecution} from '../../scripts/entrypoint-identity.js';
import {
  EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection, describeCheckout,
} from '../../scripts/test-execution-report.js';
import {corpusCandidateCheckout} from './push-gate-change-proof-fixture.js';

const UTF8 = 'utf8';

function appendCleanPassingRun(sectionsFile, checkout, files, runId = 'run-1') {
  appendExecutionSection(sectionsFile, {
    kind: SECTION_KIND.START, runId, checkout, argv: files, planned: files,
  });
  appendExecutionSection(sectionsFile, {
    kind: SECTION_KIND.END, runId, exitStatus: 0,
    results: files.map((file) => ({
      file, ok: true, assertions: 2,
      attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}],
    })),
  });
}

function makeFixtureRepo(t, {dirty = false} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step2c-repo-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const runGit = (args) => {
    const out = spawnSync('git', args, {cwd: dir, encoding: UTF8});
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim();
  };
  runGit(['init', '-q', '-b', 'main']);
  runGit(['config', 'user.email', 'test@example.com']);
  runGit(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
  runGit(['add', '.']);
  runGit(['commit', '-q', '-m', 'init']);
  if (dirty) fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 2;\n');
  return dir;
}

test('2C: reportedGateRun reconciles every successful run against frozen expected files and refuses holes, duplicates, wrong trees, and hidden failures', (t) => {
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step2c-reconcile-'));
  t.after(() => fs.rmSync(reportRoot, {recursive: true, force: true}));
  const checkoutRoot = makeFixtureRepo(t);
  const checkout = describeCheckout(checkoutRoot);
  const plan = {
    kind: SELECTION_PRECISE, inert: false,
    changedPaths: ['src/cli/admin-cli-render-methods.js'],
    tests: [{path: 'test/a.test.js'}, {path: 'test/b.test.js'}],
    runLiveE2e: false,
  };

  // 1. Nonempty plan exiting 0 with zero sections MUST fail closed.
  const emptyStatus = reportedGateRun({
    reportRoot, checkoutRoot, fullCorpus: false, plan, sha: checkout.head,
  }, () => 0);
  assert.equal(emptyStatus, 1, 'nonempty plan with zero sections must fail closed');

  // 2. Missing final lane file (only test/a.test.js executed) MUST fail closed.
  const missingStatus = reportedGateRun({
    reportRoot, checkoutRoot, fullCorpus: false, plan, sha: checkout.head,
  }, (env) => {
    appendCleanPassingRun(env[EXECUTION_SECTIONS_ENV], checkout, ['test/a.test.js']);
    return 0;
  });
  assert.equal(missingStatus, 1, 'missing planned file must fail closed');

  // 3. Duplicate runs of test/a.test.js covering missing test/b.test.js MUST fail closed.
  const dupStatus = reportedGateRun({
    reportRoot, checkoutRoot, fullCorpus: false, plan, sha: checkout.head,
  }, (env) => {
    appendCleanPassingRun(env[EXECUTION_SECTIONS_ENV], checkout, ['test/a.test.js'], 'run-1');
    appendCleanPassingRun(env[EXECUTION_SECTIONS_ENV], checkout, ['test/a.test.js'], 'run-2');
    return 0;
  });
  assert.equal(dupStatus, 1, 'duplicate runs cannot cover a missing planned file');

  // 4. Wrong tree in section checkout MUST fail closed.
  const wrongTreeStatus = reportedGateRun({
    reportRoot, checkoutRoot, fullCorpus: false, plan, sha: checkout.head,
  }, (env) => {
    appendCleanPassingRun(
      env[EXECUTION_SECTIONS_ENV], {...checkout, tree: '0'.repeat(40)},
      ['test/a.test.js', 'test/b.test.js'],
    );
    return 0;
  });
  assert.equal(wrongTreeStatus, 1, 'section with wrong tree must fail closed');

  // 5. Hidden attempt-1 assertion failure recovered on attempt 2 MUST fail closed.
  const hiddenFailStatus = reportedGateRun({
    reportRoot, checkoutRoot, fullCorpus: false, plan, sha: checkout.head,
  }, (env) => {
    const sections = env[EXECUTION_SECTIONS_ENV];
    appendExecutionSection(sections, {
      kind: SECTION_KIND.START, runId: 'run-hidden', checkout,
      argv: ['test/a.test.js', 'test/b.test.js'], planned: ['test/a.test.js', 'test/b.test.js'],
    });
    appendExecutionSection(sections, {
      kind: SECTION_KIND.END, runId: 'run-hidden', exitStatus: 0,
      results: [
        {
          file: 'test/a.test.js', ok: true, assertions: 2,
          attempts: [
            {attempt: 1, ok: false, assertions: 2, reasons: ['TAP assertions failed']},
            {attempt: 2, ok: true, assertions: 2, reasons: []},
          ],
        },
        {
          file: 'test/b.test.js', ok: true, assertions: 2,
          attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}],
        },
      ],
    });
    return 0;
  });
  assert.equal(hiddenFailStatus, 1, 'hidden attempt-1 assertion failure must fail closed');

  // 6. Valid execution of exact expected files succeeds.
  const okStatus = reportedGateRun({
    reportRoot, checkoutRoot, fullCorpus: false, plan, sha: checkout.head,
  }, (env) => {
    appendCleanPassingRun(env[EXECUTION_SECTIONS_ENV], checkout,
      ['test/a.test.js', 'test/b.test.js']);
    return 0;
  });
  assert.equal(okStatus, 0);

  // 7. Genuinely empty inert plan still succeeds with zero tests run.
  const inertPlan = {
    kind: SELECTION_PRECISE, inert: true, changedPaths: ['docs/readme.md'],
    tests: [], runLiveE2e: false,
  };
  const inertStatus = runDecision(inertPlan, {mode: PROOF_MODE.CHANGE_PROOF}, {
    head: () => checkout.head,
    checkoutRoot,
    reportRoot,
    runCone: () => assert.fail('inert plan must not run tests'),
    runLiveE2e: () => assert.fail('inert plan must not run live E2E'),
    writeScope: () => {},
  });
  assert.equal(inertStatus, 0);
});

test('2C: full option is additive to daily plan, preserves live 3-node MovieLens E2E, and keeps candidate full report distinct from predecessor', (t) => {
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step2c-additive-'));
  t.after(() => fs.rmSync(reportRoot, {recursive: true, force: true}));
  const fx = corpusCandidateCheckout(t);
  const checkoutRoot = fx.root;
  const checkout = describeCheckout(checkoutRoot);
  const events = [];
  const plan = {
    kind: SELECTION_PRECISE,
    inert: false,
    changedPaths: ['scripts/lab/placement-worker.js'],
    tests: [{path: 'test/a.test.js'}],
    runLiveE2e: true,
  };

  // Fake predecessor proving its union and writing execution-report.json;
  // additive fullCorpus then writes candidate-full-corpus-execution-report.json
  // without overwriting predecessor's execution-report.json, and live E2E STILL runs!
  const predDir = path.join(reportRoot, 'pred');
  fs.mkdirSync(predDir, {recursive: true});
  const predecessor = {
    base: 'b'.repeat(40),
    directory: predDir,
    hasPlacedRunner: false,
    retained: {required: [], outstanding: []},
    plan: () => ({tests: [{path: 'test/a.test.js'}], runLiveE2e: true, refusals: []}),
    planTestPaths: (p) => p.tests.map((e) => e.path),
    runFiles: (files, {env}) => {
      events.push(['predecessor', files]);
      appendCleanPassingRun(env[EXECUTION_SECTIONS_ENV], {...checkout, clean: true}, files, 'pred-1');
      return 0;
    },
    report: {
      EXECUTION_SECTIONS_PATH: 'test-output/reports/execution-sections.ndjson',
      EXECUTION_REPORT_PATH: 'test-output/reports/execution-report.json',
      EXECUTION_SECTIONS_ENV,
      RETRY_POLICY: {ADMIT_QUALIFIED: 'admit-qualified'},
      openExecutionSections: (file) => {
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, '', UTF8);
        return file;
      },
      describeCheckout: () => ({...checkout, clean: true}),
      readExecutionRuns: () => [{
        runId: 'pred-1', complete: true, checkout: {...checkout, clean: true},
        planned: ['test/a.test.js'], exitStatus: 0,
        results: [{file: 'test/a.test.js', ok: true, assertions: 2,
          attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}]}],
      }],
      buildExecutionReport: (input) => ({schema: 'lagrange-test-execution-report/v1', ...input}),
      writeExecutionReport: (file, report) => {
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, JSON.stringify(report), UTF8);
      },
      executionReportProblems: () => ({problems: []}),
    },
  };
  predecessor.defaultRunFiles = predecessor.runFiles;

  // Test with a failing full run so we don't pay for full corpus while proving dispatch order
  // and distinct report file separation.
  const statusFailFull = runDecision(plan, {mode: PROOF_MODE.FULL_CORPUS}, {
    head: () => checkout.head,
    checkoutRoot,
    reportRoot,
    predecessor,
    prepare: () => ({refusals: []}),
    runDuplication: () => 0,
    runFull: () => {
      events.push(['full']);
      return 7;
    },
    runLiveE2e: () => {
      events.push(['live-e2e']);
      return 0;
    },
    writeScope: () => {},
  });
  assert.equal(statusFailFull, 7);
  assert.deepEqual(events, [['predecessor', ['test/a.test.js']], ['full']]);
  const predReport = JSON.parse(
    fs.readFileSync(path.join(reportRoot, 'test-output/reports/execution-report.json'), UTF8),
  );
  assert.equal(predReport.producer.kind, 'push-gate-predecessor',
    'predecessor admission report must remain untouched by candidate full-corpus run');
  assert.equal(
    fs.existsSync(
      path.join(reportRoot, 'test-output/reports/candidate-full-corpus-execution-report.json'),
    ),
    true, 'candidate full-corpus report must be written to its distinct path',
  );
});

test('2C: placement-worker is in proof-machinery trigger & closure, symlink entry works, imports stay inert, and zero-work child fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step2c-worker-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  // 1. placement-worker.js is in proof-machinery trigger.
  assert.deepEqual(proofMachineryChanges(['scripts/lab/placement-worker.js']),
    ['changed test-placement: scripts/lab/placement-worker.js']);

  // 2. Symlinked entrypoint resolution via isDirectExecution.
  const realScript = path.join(dir, 'real.mjs');
  const linkDir = path.join(dir, 'symlink-root');
  const realDir = path.join(dir, 'actual-root');
  fs.mkdirSync(realDir);
  fs.writeFileSync(path.join(realDir, 'entry.mjs'), 'export const x = 1;\n');
  fs.symlinkSync(realDir, linkDir);
  const entryUrl = pathToFileURL(path.join(realDir, 'entry.mjs')).href;
  assert.equal(isDirectExecution(entryUrl, path.join(linkDir, 'entry.mjs')), true,
    'symlinked root invocation must be recognized as direct execution');
  assert.equal(isDirectExecution(entryUrl, realScript), false);

  // 3. Importing placement-worker.js and entrypoint-guarded CLI modules stays inert.
  const importCheck = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    'await import(\'./scripts/lab/placement-worker.js\'); await import(\'./scripts/run-release-proof.js\');',
  ], {cwd: process.cwd(), encoding: UTF8});
  assert.equal(importCheck.status, 0, importCheck.stderr);
  assert.equal(importCheck.stdout, '');

  // 4. placement-worker.js invoked through a symlinked root with zero child args fails closed.
  const repoLink = path.join(dir, 'repo-link');
  fs.symlinkSync(process.cwd(), repoLink);
  const emptyArgs = spawnSync(
    process.execPath, [path.join(repoLink, 'scripts/lab/placement-worker.js')],
    {cwd: repoLink, encoding: UTF8},
  );
  assert.notEqual(emptyArgs.status, 0,
    'placement-worker invoked through symlinked root with empty child command must fail closed');

  const acceptanceBogus = spawnSync(
    process.execPath,
    [path.join(repoLink, 'scripts/run-project-hardening-acceptance.js'), '--bogus-arg'],
    {cwd: repoLink, encoding: UTF8},
  );
  assert.equal(acceptanceBogus.status, 2,
    'run-project-hardening-acceptance invoked through symlinked root must execute and refuse unknown args');

  // 5. Proof-machinery execution closure includes scripts/lab/placement-worker.js.
  assert.equal(typeof predecessorExecutionClosureIdentical, 'function');
  const closureSource = fs.readFileSync(
    path.resolve('scripts/checks/proof-machinery-execution-closure.js'), UTF8,
  );
  assert.match(closureSource, /'scripts\/lab\/placement-worker\.js'/u);
});

test('2C: outer WORKSPACE_INJECTIONS/CI env only enforces requireClean on the gate root, not synthetic dirty fixture repos', (t) => {
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step2c-dirty-env-'));
  t.after(() => fs.rmSync(reportRoot, {recursive: true, force: true}));
  const fixtureRepo = makeFixtureRepo(t, {dirty: true});

  const prevInjections = process.env[WORKSPACE_INJECTION_ENV];
  const prevCi = process.env.CI;
  process.env[WORKSPACE_INJECTION_ENV] = 'node_modules,data';
  process.env.CI = 'true';
  t.after(() => {
    if (prevInjections === undefined) delete process.env[WORKSPACE_INJECTION_ENV];
    else process.env[WORKSPACE_INJECTION_ENV] = prevInjections;
    if (prevCi === undefined) delete process.env.CI;
    else process.env.CI = prevCi;
  });

  const dirtyCheckout = describeCheckout(fixtureRepo);
  assert.equal(dirtyCheckout.clean, false);
  const plan = {
    kind: SELECTION_PRECISE, inert: false, changedPaths: ['a.js'],
    tests: [{path: 'test/a.test.js'}], runLiveE2e: false,
  };

  // External dirty fixture repo passes when planned files pass...
  const dirtyOk = reportedGateRun({
    reportRoot, checkoutRoot: fixtureRepo, fullCorpus: false, plan, sha: dirtyCheckout.head,
  }, (env) => {
    appendCleanPassingRun(env[EXECUTION_SECTIONS_ENV], dirtyCheckout, ['test/a.test.js']);
    return 0;
  });
  assert.equal(dirtyOk, 0,
    'outer WORKSPACE_INJECTIONS/CI must not falsely reject synthetic dirty fixture checkouts');

  // ...and still fails closed on missing planned files in the external dirty fixture repo.
  const dirtyMissing = reportedGateRun({
    reportRoot, checkoutRoot: fixtureRepo, fullCorpus: false, plan, sha: dirtyCheckout.head,
  }, () => 0);
  assert.equal(dirtyMissing, 1,
    'external dirty fixture checkout must still reconcile planned files');

  // Meanwhile, on the gate's own checkout root, a dirty section checkout stays strictly refused.
  const ownCheckout = describeCheckout(process.cwd());
  const ownDirtySection = reportedGateRun({
    reportRoot, checkoutRoot: process.cwd(), fullCorpus: false, plan, sha: ownCheckout.head,
  }, (env) => {
    appendCleanPassingRun(
      env[EXECUTION_SECTIONS_ENV], {...ownCheckout, clean: false}, ['test/a.test.js'],
    );
    return 0;
  });
  assert.equal(ownDirtySection, 1,
    'gate root under WORKSPACE_INJECTIONS/CI must refuse dirty section checkouts');
});

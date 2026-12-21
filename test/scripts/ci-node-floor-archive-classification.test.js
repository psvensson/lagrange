import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {parse as parseYaml} from 'yaml';
import {digest as canonicalJsonDigest} from '../../src/utils/canonical-json-data.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  RESEARCH_ARCHIVE_EXIT,
  RESEARCH_ARCHIVE_VERDICT,
} from '../../scripts/checks/validate-research-archive-push.js';

const REPO_ROOT = process.cwd();
const UTF8 = 'utf8';
const PINNED_ACTION_RE = /^[^@\s]+@[a-f0-9]{40}$/u;
const ARCHIVE_GUARD_EXPR = 'steps.research_archive.outputs.research_archive_only != \'true\'';
const ARCHIVE_PREFIX = 'data/tidb-comparison/gcp-research-nodefloor-20261221';
const VALID_COMMIT_SHA = '1'.repeat(40);
const VALIDATOR_CLOSURE = Object.freeze([
  'src/utils/canonical-json-data.js',
  'scripts/entrypoint-identity.js',
  'scripts/checks/git-invocation.js',
  'scripts/checks/git-process-environment.js',
  'scripts/checks/validate-research-archive-constants.js',
  'scripts/checks/validate-research-archive-payloads.js',
  'scripts/checks/validate-research-archive-push.js',
]);
const EXPECTED_FLOOR_TESTS = Object.freeze([
  'test/boot/node-runtime-support.test.js',
  'test/runtime/wasi-component-startup-budget.test.js',
  'test/runtime/wasi-component-runtime-warm-efficiency.test.js',
  'test/cli/service-init-wasm-scaffold.test.js',
]);

function loadWorkflow() {
  const ciText = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), UTF8);
  const plan = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'test/manifests/ci-resource-plan.json'), UTF8),
  );
  return {ci: parseYaml(ciText), plan};
}

function runGit(cwd, args) {
  return execGit(args, {cwd, encoding: UTF8, stdio: 'pipe', env: gitProcessEnvironment()}).trim();
}

function writeRepoFile(root, relPath, content, mode = 0o644) {
  const fullPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(fullPath), {recursive: true});
  fs.writeFileSync(fullPath, content, {encoding: UTF8, mode});
}

function commitChanges(root, files, message) {
  for (const [relPath, content] of Object.entries(files)) {
    writeRepoFile(root, relPath, content);
  }
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '--quiet', '-m', message]);
  return runGit(root, ['rev-parse', 'HEAD']);
}

function createDisposableRepo(t) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-node-floor-archive-'));
  t.after(() => fs.rmSync(repoDir, {recursive: true, force: true}));
  runGit(repoDir, ['init', '--quiet']);
  runGit(repoDir, ['config', 'user.name', 'ci-floor-test']);
  runGit(repoDir, ['config', 'user.email', 'ci-floor-test@example.invalid']);
  writeRepoFile(repoDir, 'package.json', '{"type":"module"}\n');
  writeRepoFile(repoDir, 'src/floor-subject.js', 'export const floorReady = true;\n');
  for (const relPath of VALIDATOR_CLOSURE) {
    writeRepoFile(repoDir, relPath, fs.readFileSync(path.join(REPO_ROOT, relPath), UTF8));
  }
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '--quiet', '-m', 'seed base']);
  return {repoDir, baseSha: runGit(repoDir, ['rev-parse', 'HEAD'])};
}

function buildCoreArchiveBundle(prefix = ARCHIVE_PREFIX, campaignId = 'lg-floor-26122101') {
  const runId = `${campaignId}-r001`;
  const manifestBody = {
    schema: 'lagrange-comparative-campaign-manifest/v1',
    campaignId,
    comparable: false,
    plan: {
      profileClass: 'research',
      product: {declaredCommit: VALID_COMMIT_SHA},
    },
    runs: [{runId, scenario: 'scenarioB'}],
  };
  const manifestDigest = canonicalJsonDigest(manifestBody);
  const manifest = {...manifestBody, manifestDigest};
  const rawHeader = {
    recordType: 'campaign-header',
    schemaVersion: 'lagrange-raw-observation-v2',
    campaignId,
    manifestDigest,
    comparable: false,
  };
  const rawRun = {
    recordType: 'run',
    schemaVersion: 'lagrange-raw-observation-v2',
    campaignId,
    runId,
    product: {declaredCommit: VALID_COMMIT_SHA},
    observations: {runStatus: 'completed', requests: [{id: 'q1'}]},
    correctness: {
      finalState: {status: 'reconciled'},
      scenarioBVerification: {oracleVerifiedCount: 1},
    },
  };
  const summary = {
    schema: 'lagrange-comparative-campaign-summary/v1',
    campaignId,
    manifestDigest,
    attempted: [{runId, state: 'completed', failureCode: null}],
    exitCode: 0,
    admission: {status: 'not-admissible'},
  };
  return {
    [`${prefix}-manifest.json`]: `${JSON.stringify(manifest, null, 2)}\n`,
    [`${prefix}-raw-observations.ndjson`]: `${JSON.stringify(rawHeader)}\n${JSON.stringify(rawRun)}\n`,
    [`${prefix}-summary.json`]: `${JSON.stringify(summary, null, 2)}\n`,
  };
}

function parseKeyValueLines(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const entries = fs.readFileSync(filePath, UTF8).trim().split('\n').filter(Boolean);
  return Object.fromEntries(entries.map((line) => {
    const sep = line.indexOf('=');
    return [line.slice(0, sep), line.slice(sep + 1)];
  }));
}

function runWorkflowBashStep(cwd, script, extraEnv = {}) {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-node-floor-gh-'));
  const githubEnv = path.join(scratchDir, 'github.env');
  const githubOutput = path.join(scratchDir, 'github.out');
  fs.writeFileSync(githubEnv, '', UTF8);
  fs.writeFileSync(githubOutput, '', UTF8);
  const nodeBinDir = path.dirname(process.execPath);
  const env = {
    ...gitProcessEnvironment(),
    PATH: `${nodeBinDir}${path.delimiter}${process.env.PATH || '/usr/bin:/bin'}`,
    GITHUB_ENV: githubEnv,
    GITHUB_OUTPUT: githubOutput,
    ...extraEnv,
  };
  try {
    const result = spawnSync('bash', ['-c', script], {cwd, env, encoding: UTF8});
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      envOut: parseKeyValueLines(githubEnv),
      outputs: parseKeyValueLines(githubOutput),
    };
  } finally {
    fs.rmSync(scratchDir, {recursive: true, force: true});
  }
}

function runDirectArchiveValidator(repoDir, baseSha, headSha) {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-node-floor-cli-'));
  const githubOutput = path.join(scratchDir, 'github.out');
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts/checks/validate-research-archive-push.js'),
        '--root', repoDir,
        '--base', baseSha,
        '--head', headSha,
        '--github-output', githubOutput,
      ],
      {cwd: REPO_ROOT, env: gitProcessEnvironment(), encoding: UTF8},
    );
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      outputs: parseKeyValueLines(githubOutput),
    };
  } finally {
    fs.rmSync(scratchDir, {recursive: true, force: true});
  }
}

function assertNodeFloorMetadata(ci, plan) {
  const nodeFloor = ci.jobs['node-floor'];
  assert.equal(ci.jobs.changes, undefined, 'no separate YAML path classifier job exists');
  assert.ok(ci.jobs.gate, 'gate job exists');
  assert.ok(ci.jobs.analysis, 'analysis job exists');
  assert.ok(nodeFloor, 'node-floor job exists');
  assert.equal(nodeFloor.needs, undefined,
    'node-floor stays parallel with gate without adding wall-clock delay');
  assert.equal(nodeFloor['runs-on'], plan.jobs['ci.yml/node-floor'].runsOn);
  assert.equal(nodeFloor['timeout-minutes'], plan.jobs['ci.yml/node-floor'].timeoutMinutes);
  assert.equal(nodeFloor.concurrency.group, 'ci-node-floor-${{ github.ref }}');
  assert.equal(nodeFloor.concurrency['cancel-in-progress'],
    '${{ github.event_name == \'pull_request\' }}');
  for (const step of nodeFloor.steps) {
    if (step.uses) assert.match(String(step.uses), PINNED_ACTION_RE);
  }
}

function resolveNodeFloorStepIndices(nodeFloor) {
  const indexOfStep = (name) => nodeFloor.steps.findIndex((step) => step.name === name);
  const indices = {
    checkout: indexOfStep('Checkout'),
    range: indexOfStep('Resolve the proof range'),
    setup: indexOfStep('Set up Node 22.20.0'),
    classify: indexOfStep('Classify research archive push'),
    install: indexOfStep('Install dependencies'),
    verify: indexOfStep(
      'Verify Node 22.20.0 floor runtime, WASI CPU enforcement, and scaffold build',
    ),
  };
  const ordered = [
    indices.checkout, indices.range, indices.setup,
    indices.classify, indices.install, indices.verify,
  ];
  assert.ok(ordered[0] >= 0, 'Checkout step exists');
  for (let idx = 1; idx < ordered.length; idx += 1) {
    assert.ok(ordered[idx] > ordered[idx - 1],
      'node-floor steps must execute in checkout -> range -> setup-node -> classify -> install -> verify order');
  }
  return indices;
}

function assertNodeFloorPreInstallSteps(gate, nodeFloor, indices) {
  const checkoutStep = nodeFloor.steps[indices.checkout];
  assert.equal(checkoutStep.with['persist-credentials'], false);
  assert.equal(checkoutStep.with['fetch-depth'], 0);
  assert.equal(checkoutStep.with.ref, '${{ github.event.pull_request.head.sha || github.sha }}');

  const rangeStep = nodeFloor.steps[indices.range];
  const gateRangeStep = gate.steps.find((step) => step.name === 'Resolve the proof range');
  assert.equal(rangeStep.id, 'range');
  assert.equal(rangeStep.shell, 'bash');
  assert.deepEqual(rangeStep.env, gateRangeStep.env);
  assert.equal(rangeStep.run, gateRangeStep.run,
    'node-floor range resolution must match gate fail-closed range resolution');

  const setupStep = nodeFloor.steps[indices.setup];
  assert.equal(setupStep.with['node-version'], '22.20.0');

  const classifyStep = nodeFloor.steps[indices.classify];
  const gateClassifyStep = gate.steps.find(
    (step) => step.name === 'Classify research archive push',
  );
  assert.equal(classifyStep.id, 'research_archive');
  assert.equal(classifyStep.shell, 'bash');
  assert.match(String(classifyStep.run), /scripts\/checks\/validate-research-archive-push\.js/u);
  assert.equal(classifyStep.run, gateClassifyStep.run,
    'node-floor must reuse gate\'s single authoritative archive classifier');
}

function assertNodeFloorArchiveGuards(nodeFloor, indices) {
  const installStep = nodeFloor.steps[indices.install];
  const verifyStep = nodeFloor.steps[indices.verify];
  assert.equal(installStep.run.trim(), 'npm ci');
  assert.equal(installStep.if, ARCHIVE_GUARD_EXPR);
  assert.equal(verifyStep.if, ARCHIVE_GUARD_EXPR);
  assert.equal(verifyStep.env.LAGRANGE_PLACEMENT, 'local');
  for (const floorTest of EXPECTED_FLOOR_TESTS) {
    assert.ok(String(verifyStep.run).includes(floorTest), `node-floor still runs ${floorTest}`);
  }
  for (let idx = indices.classify + 1; idx < nodeFloor.steps.length; idx += 1) {
    assert.equal(nodeFloor.steps[idx].if, ARCHIVE_GUARD_EXPR,
      `every post-classification step (${nodeFloor.steps[idx].name}) must honor archive skip guard`);
  }
}

test('ci.yml node-floor reuses authoritative archive classification fail-closed before install and tests',
  () => {
    const {ci, plan} = loadWorkflow();
    const gate = ci.jobs.gate;
    const nodeFloor = ci.jobs['node-floor'];
    assertNodeFloorMetadata(ci, plan);
    const indices = resolveNodeFloorStepIndices(nodeFloor);
    assertNodeFloorPreInstallSteps(gate, nodeFloor, indices);
    assertNodeFloorArchiveGuards(nodeFloor, indices);
  });

test('node-floor range resolution step resolves pull_request and push bases and fails closed on invalid bases',
  (t) => {
    const {ci} = loadWorkflow();
    const rangeStep = ci.jobs['node-floor'].steps.find(
      (step) => step.name === 'Resolve the proof range',
    );
    const {repoDir, baseSha} = createDisposableRepo(t);
    commitChanges(repoDir, {'src/floor-subject.js': 'export const floorReady = 2;\n'}, 'code edit');

    const prRes = runWorkflowBashStep(repoDir, rangeStep.run, {
      EVENT_NAME: 'pull_request',
      PR_BASE_SHA: baseSha,
      PUSH_BEFORE_SHA: '',
    });
    assert.equal(prRes.status, 0, prRes.stderr);
    assert.equal(prRes.envOut.LAGRANGE_CHECK_BASE, baseSha);
    assert.equal(prRes.outputs.base, baseSha);

    const pushRes = runWorkflowBashStep(repoDir, rangeStep.run, {
      EVENT_NAME: 'push',
      PR_BASE_SHA: '',
      PUSH_BEFORE_SHA: baseSha,
    });
    assert.equal(pushRes.status, 0, pushRes.stderr);
    assert.equal(pushRes.envOut.LAGRANGE_CHECK_BASE, baseSha);
    assert.equal(pushRes.outputs.base, baseSha);

    for (const [label, env] of [
      ['empty push base', {EVENT_NAME: 'push', PUSH_BEFORE_SHA: '', PR_BASE_SHA: ''}],
      ['all-zero push base', {EVENT_NAME: 'push', PUSH_BEFORE_SHA: '0'.repeat(40), PR_BASE_SHA: ''}],
      ['unreachable PR base', {
        EVENT_NAME: 'pull_request', PR_BASE_SHA: 'a'.repeat(40), PUSH_BEFORE_SHA: '',
      }],
    ]) {
      const refused = runWorkflowBashStep(repoDir, rangeStep.run, env);
      assert.equal(refused.status, 1, `${label} must fail closed`);
      assert.equal(refused.envOut.LAGRANGE_CHECK_BASE, undefined);
    }
  });

test('node-floor archive classification admits valid append-only archive, refuses invalid archive, and sends ordinary commits to floor tests',
  (t) => {
    const {ci} = loadWorkflow();
    const classifyStep = ci.jobs['node-floor'].steps.find(
      (step) => step.name === 'Classify research archive push',
    );

    // 1. Valid append-only research-archive-only commit -> exit 0, research_archive_only=true.
    {
      const {repoDir, baseSha} = createDisposableRepo(t);
      const headSha = commitChanges(repoDir, buildCoreArchiveBundle(), 'append valid archive');
      const direct = runDirectArchiveValidator(repoDir, baseSha, headSha);
      assert.equal(direct.status, RESEARCH_ARCHIVE_EXIT.ADMITTED, direct.stderr);
      assert.equal(direct.outputs.research_archive_only, 'true');
      assert.equal(direct.outputs.research_archive_verdict, RESEARCH_ARCHIVE_VERDICT.ADMITTED);

      const stepRun = runWorkflowBashStep(repoDir, classifyStep.run, {
        LAGRANGE_CHECK_BASE: baseSha,
      });
      assert.equal(stepRun.status, 0, stepRun.stderr);
      assert.equal(stepRun.outputs.research_archive_only, 'true',
        'valid archive-only commit skips node-floor npm ci and tests');
    }

    // 2. Invalid research-archive commits -> exit 1 refusal before install or floor tests.
    const invalidCases = [
      ['modified existing archive file', (repoDir) => {
        const firstHead = commitChanges(repoDir, buildCoreArchiveBundle(), 'initial archive');
        const badHead = commitChanges(
          repoDir,
          {[`${ARCHIVE_PREFIX}-summary.json`]: '{"tampered":true}\n'},
          'modify existing archive',
        );
        return {base: firstHead, head: badHead};
      }],
      ['invalid archive filename under research prefix', (repoDir, baseSha) => ({
        base: baseSha,
        head: commitChanges(
          repoDir,
          {[`${ARCHIVE_PREFIX}-unexpected.txt`]: 'disallowed filename\n'},
          'bad archive filename',
        ),
      })],
      ['unredacted secret inside archive payload', (repoDir, baseSha) => {
        const bundle = buildCoreArchiveBundle();
        bundle[`${ARCHIVE_PREFIX}-summary.json`] = bundle[`${ARCHIVE_PREFIX}-summary.json`]
          .replace('"not-admissible"', '"-----BEGIN PRIVATE KEY-----"');
        return {base: baseSha, head: commitChanges(repoDir, bundle, 'secret in archive')};
      }],
    ];
    for (const [label, setup] of invalidCases) {
      const {repoDir, baseSha} = createDisposableRepo(t);
      const {base, head} = setup(repoDir, baseSha);
      const direct = runDirectArchiveValidator(repoDir, base, head);
      assert.equal(direct.status, RESEARCH_ARCHIVE_EXIT.REFUSED, `${label}: direct CLI exits 1`);
      assert.equal(direct.outputs.research_archive_only, 'false');
      assert.equal(direct.outputs.research_archive_verdict, RESEARCH_ARCHIVE_VERDICT.REFUSED);

      const stepRun = runWorkflowBashStep(repoDir, classifyStep.run, {
        LAGRANGE_CHECK_BASE: base,
      });
      assert.equal(stepRun.status, 1,
        `${label}: node-floor classify step fails closed before install or tests`);
      assert.equal(stepRun.outputs.research_archive_only, 'false');
    }

    // 3. Ordinary source/code commit -> direct CLI exits 2, workflow step exits 0 with research_archive_only=false.
    {
      const {repoDir, baseSha} = createDisposableRepo(t);
      const headSha = commitChanges(
        repoDir,
        {'src/floor-subject.js': 'export const floorReady = false;\n'},
        'ordinary code change',
      );
      const direct = runDirectArchiveValidator(repoDir, baseSha, headSha);
      assert.equal(direct.status, RESEARCH_ARCHIVE_EXIT.NOT_RESEARCH_ARCHIVE, direct.stderr);
      assert.equal(direct.outputs.research_archive_only, 'false');
      assert.equal(
        direct.outputs.research_archive_verdict,
        RESEARCH_ARCHIVE_VERDICT.NOT_RESEARCH_ARCHIVE,
      );

      const stepRun = runWorkflowBashStep(repoDir, classifyStep.run, {
        LAGRANGE_CHECK_BASE: baseSha,
      });
      assert.equal(stepRun.status, 0, stepRun.stderr);
      assert.equal(stepRun.outputs.research_archive_only, 'false',
        'ordinary commit proceeds to node-floor npm ci and floor tests');
    }
  });

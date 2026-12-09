import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {access, readFile, readdir} from 'node:fs/promises';
import {parse} from 'yaml';
import {ADMIN_DEFAULT} from '../../src/admin/admin-constants.js';
import {
  DEFAULT_CONFIG,
  ENV_MAPPINGS,
} from '../../src/config/config-constants.js';
import {
  PGWIRE_AUTH_MODE,
  PGWIRE_TLS_MODE,
  validatePgwireRuntimeConfig,
} from '../../src/runtime/pgwire-descriptor.js';
import {PGWIRE_DEFAULT} from '../../src/runtime/pgwire-runtime-module.js';
import {RAFT_RS_BINDING_LAYOUT} from '../../src/raft/raft-rs-core-constants.js';

const UTF8 = 'utf8';
const RUNTIME_IMAGE_STAGE = /^FROM \S+ AS runtime$/mu;
const CONTEXT_COPY = /^COPY (?!--from)\S+ \S+$/gmu;
const PINNED_ACTION_PATTERN = /^[^@\s]+@[a-f0-9]{40}$/u;
const ACTION_REFERENCE_PATTERN = /^\s*uses:\s*(\S+)/gmu;
const GOLDEN_CAPABILITY_GATE_COMMAND_ID =
  'golden-capability-guard-scenarios';
const GOLDEN_CAPABILITY_GATE_RUNNER =
  'scripts/checks/run-golden-capability-guard-scenarios.js';
const ACCEPTANCE_MANIFEST_PATHS = [
  'test/manifests/project-hardening-proof-manifest.json',
  'test/manifests/project-hardening-proof-postpush-manifest.json',
];
const RETIRED_RELEASE_PATHS = [
  '.forgejo/workflows/ci.yml',
  '.forgejo/workflows/full-gate.yml',
  '.forgejo/workflows/release.yml',
  'ci/forgejo-runner/README.md',
  'ci/forgejo-runner/.gitignore',
  'ci/forgejo-runner/config-template.yml',
  'ci/forgejo-runner/docker-compose.yml',
  'ci/forgejo-runner/job-log.sh',
  'ci/forgejo-runner/setup.sh',
];
// A GitHub-hosted job stops at 360 minutes whatever its timeout-minutes says.
// A self-hosted job could run longer, but the gate keeps one budget so that
// which runner proves a change never changes how long it may prove it.
const GITHUB_JOB_TIMEOUT_MAXIMUM = 360;
const ACTIVE_RELEASE_SURFACES = [
  '.github/workflows/ci.yml',
  '.github/workflows/full-gate.yml',
  '.github/workflows/release.yml',
  'CHANGELOG.md',
  'Dockerfile',
  'README.md',
  'RELEASE.md',
  'package.json',
  'charts/lagrange-node/Chart.yaml',
  'charts/lagrange-node/README.md',
  'charts/lagrange-node/values.yaml',
  'docs/dockerhub-overview.md',
  'scripts/release-notes.js',
];

// Lab hosts are shared by agents across projects (owner directive
// 2026-09-23): heavy work reaches one only through the placement wrapper,
// `lab test` and `lab harness run`, each under the machine-wide lock, or
// through the documented recipe in another project - never a raw ssh runner.
const LAB_SHARING_ROOTS = ['scripts', '.github'];
const LAB_SHARING_TEXT = /\.(?:js|mjs|cjs|sh|ya?ml)$/u;
const SSH_WORD = /\bssh\b/u;
// The classified runner or the distributed harness, as a shell command.
const REMOTE_RUNNER_COMMAND =
  /\bnode\s+(?:\.\/)?(?:scripts\/run-classified-test-files\.js|test\/distributed\/run\.js)\b/gu;
const LAB_SHARING_SECTION = /^## Sharing the lab between agents and projects\n([\s\S]*?)(?=^## )/mu;
const LAB_RECIPE_BLOCK = /```sh\n([\s\S]*?)```/u;
const LAB_RECIPE_COMMANDS = [
  /^mkdir -p "\$\{LAB_LOCK_DIR:=\$HOME\/\.lab\}" && exec 9>"\$LAB_LOCK_DIR\/machine\.lock"$/mu,
  /^flock -w \d+ 9 \|\| exit 98$/mu,
  /^printf '\{"project":[\s\S]*?> "\$LAB_LOCK_DIR\/machine\.holder\.json"$/mu,
  /^trap 'rm -f "\$LAB_LOCK_DIR\/machine\.holder\.json"' EXIT$/mu,
];

// Every shell-command invocation of the runner or the harness in a file that
// also speaks ssh, as `file: command`.
async function remoteRunnerInvocations() {
  const found = [];
  for (const root of LAB_SHARING_ROOTS) {
    const entries = await readdir(root, {recursive: true, withFileTypes: true});
    for (const entry of entries) {
      if (!entry.isFile() || !LAB_SHARING_TEXT.test(entry.name)) continue;
      const file = `${entry.parentPath}/${entry.name}`;
      const text = await readFile(file, UTF8);
      if (!SSH_WORD.test(text)) continue;
      for (const match of text.matchAll(REMOTE_RUNNER_COMMAND)) found.push(`${file}: ${match[0]}`);
    }
  }
  return found.sort();
}

describe('project hardening contracts', () => {
  it('runs heavy lab work only under the machine-wide lock', async () => {
    assert.deepEqual(await remoteRunnerInvocations(),
      ['scripts/lab/probe.js: node scripts/run-classified-test-files.js'],
      'the placement wrapper is the one remote invocation of the runner or the harness');
    const [probe, harness, homeLab, runbook] = await Promise.all([
      readFile('scripts/lab/probe.js', UTF8), readFile('scripts/lab/harness.js', UTF8),
      readFile('docs/development/home-lab.md', UTF8),
      readFile('docs/development/solver-runbook.md', UTF8)]);
    assert.ok(/\$\{LAB_LOCK_DIR:-\$HOME\/\.lab\}/u.test(probe),
      'and it takes the convention\'s machine-wide lock');
    assert.ok(!/flock -n 9 \|\|/u.test(probe), 'never a per-checkout lock alone, unwaited');
    assert.ok(/^import \{[^}]*\bholdLabMachine\b[^}]*\} from '\.\/probe\.js';$/mu.test(harness),
      'a formation holds its nodes through the same owner');
    const section = LAB_SHARING_SECTION.exec(homeLab)?.[1] ?? '';
    const recipe = LAB_RECIPE_BLOCK.exec(section)?.[1] ?? '';
    for (const command of LAB_RECIPE_COMMANDS) {
      assert.match(recipe, command, 'another project needs only the four-line recipe');
    }
    for (const text of [section, runbook]) {
      assert.match(text, /never a raw ssh\s+runner\s+invocation/u,
        'heavy lab work goes through lab test, placement or lab harness run');
    }
  });

  it('keeps network defaults local and mutation enforcement active', () => {
    assert.equal(ADMIN_DEFAULT.HOST, '127.0.0.1');
    assert.equal(ADMIN_DEFAULT.ENFORCEMENT_MODE, 'enforce');
    assert.equal(PGWIRE_DEFAULT.HOST, '127.0.0.1');
    assert.equal(DEFAULT_CONFIG.admin.websocketHost, '127.0.0.1');
    assert.equal(DEFAULT_CONFIG.admin.allowInsecureExternalBind, false);
    assert.equal(
      ENV_MAPPINGS.ADMIN_WS_HOST,
      'admin.websocketHost',
    );

    const externalTrust = validatePgwireRuntimeConfig(JSON.stringify({
      host: '0.0.0.0',
      authMode: PGWIRE_AUTH_MODE.TRUST,
      tlsMode: PGWIRE_TLS_MODE.DISABLE,
    }));
    assert.equal(externalTrust.valid, false);
  });

  it('runs tests and strict dependency checks on every push', async () => {
    const [packageText, ciText, releaseText] = await Promise.all([
      readFile('package.json', UTF8),
      readFile('.github/workflows/ci.yml', UTF8),
      readFile('RELEASE.md', UTF8),
    ]);
    const packageJson = JSON.parse(packageText);

    assert.equal(packageJson.main, 'src/public-api.js');
    // Selection and scheduling are separate owners: plan-test-lane chooses the
    // exact corpus, then the classified runner applies the one resource policy
    // used by widened, fast, and release proofs.
    assert.match(
      packageJson.scripts['test:fast'], /run-classified-test-files\.js/u);
    assert.match(
      packageJson.scripts['test:fast'], /--primary unit,packaging,integration/u);
    assert.equal(packageJson.scripts['test:fast:ordinary'], undefined);
    assert.equal(packageJson.scripts['test:fast:toolchain'], undefined);
    assert.match(
      packageJson.scripts['test:all'],
      /run-classified-test-files\.js/u,
    );
    assert.doesNotMatch(packageJson.scripts['test:deps'], /ignore-known/u);
    assert.equal(
      packageJson.scripts['test:gate'],
      packageJson.scripts['test:project-hardening'],
    );
    assert.match(
      packageJson.scripts['test:gate'],
      /run-project-hardening-acceptance\.js/u,
    );
    // Ordinary CI proves the CHANGE, not the corpus: the whole-system gate
    // moved to release and manual dispatch. `test:gate` must still exist and
    // still be the acceptance manifest - check:release depends on it - but it
    // is no longer what a pull request pays for.
    assert.match(ciText, /npm run check/u);
    assert.doesNotMatch(ciText, /npm run test:gate/u);
    assert.match(ciText, /postgresql-client/u);
    // RELEASE.md must document the CANONICAL whole-system command, not one of
    // the two commands that used to compete for the meaning of "complete".
    assert.match(releaseText, /npm run check:release/u);
  });

  // Thermal headroom is gated by the runner on every host it runs on, lab
  // hosts included (owner directive 2026-09-23): the classified runner asks
  // the thermal owner before every lane and delegates periodic mid-lane
  // thermal admission to the shared dispatch-gate owner inside continuous
  // worker dispatch, so no placed, local or corpus run can start tests hot.
  it('gates thermal headroom in the classified runner before every lane and periodically mid-lane',
    async () => {
      const [runner, leafRunner, dispatchGate] = await Promise.all([
        readFile('scripts/run-classified-test-files.js', UTF8),
        readFile('scripts/run-test-files.js', UTF8),
        readFile('scripts/test-dispatch-gate.js', UTF8),
      ]);
      assert.match(runner,
        /^import \{[^}]*\bwaitForThermalHeadroom\b[^}]*\} from '\.\/checks\/wait-for-thermal-headroom\.js';$/mu,
        'the runner consumes the thermal owner, never a copy of its thresholds');
      assert.doesNotMatch(runner, /wait-for-thermal-headroom\.js'\]|spawn[^\n]*wait-for-thermal/u,
        'it calls the owner, never spawns its script');
      const runBody = /export function runClassifiedTestFiles[\s\S]*?\n\}\n/u.exec(runner)?.[0] ?? '';
      const laneLoop = /for \(let laneIndex = 0;[\s\S]*?\n {2}\}\n/u.exec(runBody)?.[0] ?? '';
      const gateAt = laneLoop.search(/\bgate\(\)/u);
      const spawnAt = laneLoop.search(/\bspawn\(process\.execPath/u);
      assert.ok(gateAt >= 0 && spawnAt > gateAt,
        'inside the lane loop, the gate is asked before the lane is spawned');
      assert.match(dispatchGate,
        /^import \{[^}]*\bwaitForThermalHeadroomAsync\b[^}]*\} from '\.\/checks\/wait-for-thermal-headroom\.js';$/mu,
        'periodic mid-lane admission consumes the same thermal owner');
      assert.match(leafRunner, /\brunContinuousQueue\b/u,
        'the leaf runner drives continuous dispatch through the shared queue owner');
    });

  it('runs the golden-capability guard-scenario tier in every push gate',
    async () => {
      const manifests = await Promise.all(
        ACCEPTANCE_MANIFEST_PATHS.map(async (manifestPath) =>
          JSON.parse(await readFile(manifestPath, UTF8))),
      );
      for (const manifest of manifests) {
        const command = manifest.commands.find(
          (entry) => entry.id === GOLDEN_CAPABILITY_GATE_COMMAND_ID,
        );
        assert.ok(command, `${manifest.id} must retain the guard tier`);
        assert.equal(command.executable, 'node');
        assert.deepEqual(command.argv, [GOLDEN_CAPABILITY_GATE_RUNNER]);
        assert.deepEqual(command.acceptableExitCodes, [0]);
        assert.equal(command.requiredArtifact.mode, 'captured-output');
      }
      await access(GOLDEN_CAPABILITY_GATE_RUNNER);
    });

  it('does not expose the retired Task 27 live-rerun gate', async () => {
    const packageJson = JSON.parse(await readFile('package.json', UTF8));
    assert.equal(packageJson.scripts['test:task27:distributed-stall-gate'], undefined);
    assert.equal(packageJson.scripts['test:task27:ci'], undefined);
    await assert.rejects(
      access('scripts/run-task27-distributed-stall-gate.sh'),
      {code: 'ENOENT'},
    );
  });


  // Extracted so the contract above stays one readable list of claims rather
  // than one function the complexity ratchet refuses.
  function assertRepositoryHealthLane(ci) {
    // A separate JOB, never a change gate: structural debt on main must not
    // make unrelated development unlandable, and it never decides whether a
    // change is proved. The lane is kept by the job running only after a green
    // gate (the implicit success() of an `if` with no status function), by
    // continue-on-error on the job, and by the red-main guard reading the
    // `gate` job alone. The analysis never delays the next gate either: it is
    // not part of the gate job and serializes in its own group.
    const gate = ci.jobs.gate;
    const analysis = ci.jobs.analysis;
    const analysisName = 'Whole-repository structural analysis';
    assert.equal(gate.name, 'gate',
      'the red-main guard reads the job named gate; a rename would silence it');
    assert.equal(ci.concurrency, undefined,
      'serialization is per job: a workflow-level group would hold the next ' +
      'gate behind the analysis');
    assert.ok(analysis, 'the structural analysis runs as its own job');
    assert.ok(!gate.steps.some((step) => step.name === analysisName ||
      step.name === 'Upload health evidence'),
    'the gate job contains no advisory analysis step');
    assert.equal(analysis.needs, 'gate');
    assert.equal(analysis.if, 'github.event_name != \'pull_request\'',
      'repository health belongs to main, not to a pull request, and runs ' +
      'only after a green gate (no status function: success() is implied)');
    assert.equal(analysis['continue-on-error'], true,
      'structural debt must never decide whether a change is proved');
    for (const step of analysis.steps) {
      assert.equal(step['continue-on-error'] === true,
        step.name === 'Upload health evidence',
        `only the evidence upload is best-effort: ${step.name}`);
    }
    assert.ok(Number.isFinite(analysis['timeout-minutes']),
      'the analysis job carries its own bound');
    const evidence = analysis.steps.find(
      (step) => step.name === 'Upload health evidence');
    assert.match(String(evidence?.uses), /^actions\/upload-artifact@/u);
    assert.equal(evidence.if, 'always()', 'the evidence survives a red analysis');
    assert.equal(evidence.with.name, 'repository-health-evidence');
    assert.deepEqual(evidence.with.path.split('\n').filter(Boolean),
      ['test-output/analysis/', 'test-output/reports/']);
    assert.ok(gate.concurrency?.group.startsWith('ci-gate-') &&
      analysis.concurrency?.group.startsWith('ci-analysis-'),
    'gate and analysis serialize in separate groups');
    assert.notEqual(gate.concurrency.group, analysis.concurrency.group);
    assert.equal(gate.concurrency['cancel-in-progress'],
      '${{ github.event_name == \'pull_request\' }}',
      'a superseded pull-request push is cancelled; a push to main never is');
    assert.equal(analysis.concurrency['cancel-in-progress'], false,
      'a running analysis is never cancelled by a later push');
    assert.match(String(analysis.env?.LAGRANGE_CHECK_BASE),
      /needs\.gate\.outputs\.base/u,
      'both jobs judge the proof range the gate resolved');
    const health = analysis.steps.find((step) => step.name === analysisName);
    assert.ok(health, 'the structural analysis still runs');
    assert.ok(Number.isFinite(health['timeout-minutes']));
    assert.equal(ci.on.schedule, undefined);
    const healthRuns = health.run;
    for (const analysisCommand of ['npm run test:owner-debt:prepare',
      'npm run test:static:from-reports', 'npm run model:contracts']) {
      assert.ok(healthRuns.includes(analysisCommand),
        `${analysisCommand} still runs`);
    }
    assert.ok(
      healthRuns.indexOf('npm run test:owner-debt:prepare') <
        healthRuns.indexOf('npm run test:static:from-reports'),
      'inventory inputs are prepared before the analyses that read them');
    assert.ok(!/test:sharded|test:fast|test:ci/u.test(healthRuns),
      'repository health must not become a behavioural gate under another name');
    assertProofRangeHandover(gate, analysis);
    assertAnalysisConsumesGateReports(gate, analysis, health);
    assertAnalysisConsumesGateImportGraph(gate, analysis);
    assertAnalysisConsumesFastStaticReceipt(gate, analysis);
    assertAdvisoryTimingCache(gate, 'ci gate');
  }

  function assertAdvisoryTimingCache(job, label) {
    const cacheStep = job.steps.find((step) =>
      String(step?.uses).startsWith('actions/cache@'));
    assert.ok(cacheStep, `${label} caches advisory historical test timings`);
    assert.match(String(cacheStep.with?.path), /\.tap\/test-results/u);
    assert.ok(String(cacheStep.with?.key).startsWith('tap-timings-'));
    assert.match(String(cacheStep.with?.['restore-keys']), /tap-timings-/u);
    assert.equal(cacheStep.with?.['fail-on-cache-miss'], undefined,
      'timing cache stays strictly advisory on miss');
  }

  function assertAnalysisConsumesGateImportGraph(gate, analysis) {
    const metadata = gate.steps.find((step) => step.name === 'Prepare generated test metadata');
    assert.ok(metadata);
    assert.equal(metadata.id, 'metadata');
    assert.match(String(metadata.run), /import_graph_sha256=/u);
    assert.equal(gate.outputs.import_graph_sha256,
      '${{ steps.metadata.outputs.import_graph_sha256 }}');
    const upload = gate.steps.find((step) => step.name === 'Upload the generated import graph');
    assert.ok(upload);
    assert.match(String(upload.uses), /^actions\/upload-artifact@/u);
    assert.equal(upload.if, 'github.event_name != \'pull_request\'');
    assert.equal(upload.with.name, 'gate-import-graph');
    assert.equal(upload.with.path, 'test-output/analysis/global-owner-debt-import-graph.json');
    assert.equal(upload.with['if-no-files-found'], 'error');
    const download = analysis.steps.find((step) =>
      step.name === 'Download the gate\'s generated import graph');
    assert.ok(download);
    assert.match(String(download.uses), /^actions\/download-artifact@/u);
    assert.equal(download.with.name, upload.with.name);
    assert.equal(download.with.path, 'test-output/analysis');
    assert.equal(download['continue-on-error'], undefined,
      'missing gate-import-graph artifact fails closed');
    const prepare = analysis.steps.find((step) => step.name === 'Prepare generated test metadata');
    assert.ok(prepare);
    const prepareRun = String(prepare.run);
    assert.match(String(prepare.env.GATE_IMPORT_GRAPH_SHA256),
      /needs\.gate\.outputs\.import_graph_sha256/u);
    assert.match(prepareRun, /sha256sum --check --status/u);
    assert.match(prepareRun, /--verify-import-graph/u);
    assert.match(prepareRun, /lagrange-import-graph-cache\.json/u,
      'fallback regeneration clears git common cache too');
    assert.match(prepareRun, /npm run -s test:metadata:refresh/u,
      'a hash or verification mismatch discards caches and regenerates normally');
    assert.match(prepareRun,
      /git diff --exit-code -- test\/shards\/impact-graph-seal\.json/u,
      'fallback regeneration cannot silently overwrite the committed seal');
  }

  function assertAnalysisConsumesFastStaticReceipt(gate, analysis) {
    const receiptPath = 'test-output/analysis/fast-static-receipt.json';
    const stepIndex = (job, name) => job.steps.findIndex((step) => step.name === name);
    const ordinary = gate.steps[stepIndex(gate, 'Ordinary proof')];
    assert.equal(ordinary.env?.LAGRANGE_STATIC_AUDIT_RECEIPT_OUT, receiptPath);
    const digest = gate.steps[stepIndex(gate, 'Emit fast-static audit receipt digest')];
    assert.ok(digest);
    assert.equal(digest.id, 'fast_static_receipt');
    assert.equal(digest.if, 'github.event_name != \'pull_request\'');
    assert.match(String(digest.run), /sha256sum/u);
    assert.match(String(digest.run), /fast_static_receipt_sha256=/u);
    assert.equal(gate.outputs.fast_static_receipt_sha256,
      '${{ steps.fast_static_receipt.outputs.fast_static_receipt_sha256 }}');
    const upload = gate.steps[stepIndex(gate, 'Upload the fast-static audit receipt')];
    assert.ok(upload);
    assert.match(String(upload.uses), /^actions\/upload-artifact@/u);
    assert.equal(upload.if, 'github.event_name != \'pull_request\'');
    assert.equal(upload['continue-on-error'], undefined);
    assert.equal(upload.with.name, 'gate-fast-static-receipt');
    assert.equal(upload.with.path, receiptPath);
    assert.equal(upload.with['retention-days'], 1);
    assert.equal(upload.with['if-no-files-found'], 'error');

    const downloadIdx = stepIndex(analysis, 'Download the gate\'s fast-static audit receipt');
    const verifyIdx = stepIndex(analysis, 'Verify the gate\'s fast-static audit receipt digest');
    const healthIdx = stepIndex(analysis, 'Whole-repository structural analysis');
    assert.ok(downloadIdx >= 0 && downloadIdx < verifyIdx && verifyIdx < healthIdx);
    const download = analysis.steps[downloadIdx];
    assert.match(String(download.uses), /^actions\/download-artifact@/u);
    assert.equal(download.with.name, upload.with.name);
    assert.equal(download.with.path, 'test-output/analysis');
    assert.equal(download['continue-on-error'], undefined,
      'missing gate-fast-static-receipt fails closed');
    const verify = analysis.steps[verifyIdx];
    assert.equal(verify['continue-on-error'], undefined);
    assert.match(String(verify.env?.GATE_FAST_STATIC_RECEIPT_SHA256),
      /needs\.gate\.outputs\.fast_static_receipt_sha256/u);
    assert.match(String(verify.run), /sha256sum --check --status/u);
    const health = analysis.steps[healthIdx];
    assert.match(String(health.env?.LAGRANGE_CHECK_BASE), /needs\.gate\.outputs\.base/u);
    assert.ok(
      String(health.run).includes(
        `npm run test:static:from-reports -- --verified-receipt ${receiptPath}`,
      ),
      'analysis consumes the verified fast-static receipt',
    );
  }

  function assertHostedExecutionReporting(ci, fullGate, canary) {
    const gateExecUpload = ci.jobs.gate.steps.find(
      (step) => step.name === 'Upload execution report evidence');
    assert.ok(gateExecUpload);
    assert.match(String(gateExecUpload.uses), /^actions\/upload-artifact@/u);
    assert.equal(gateExecUpload.if, 'always()');
    assert.equal(gateExecUpload.with['if-no-files-found'], 'ignore');
    assert.deepEqual(gateExecUpload.with.path.split('\n').filter(Boolean), [
      'test-output/reports/execution-report.json',
      'test-output/reports/execution-sections.ndjson',
    ]);
    const canaryCorpus = canary.jobs.corpus.steps.find(
      (step) => step.name === 'Whole behavioural corpus');
    assert.equal(canaryCorpus?.env?.LAGRANGE_EXECUTION_REPORT,
      'test-output/reports/execution-sections.ndjson');
    const fullGateProof = fullGate.jobs.gate.steps.find(
      (step) => step.name === 'Full release proof, single pass');
    assert.equal(fullGateProof?.env?.LAGRANGE_EXECUTION_RUNNER_KIND, 'gcp-self-hosted');
  }

  // The analysis judges the range the gate resolved and refuses to guess one.
  function assertProofRangeHandover(gate, analysis) {
    const rangeStep = gate.steps.find(
      (step) => step.name === 'Resolve the proof range');
    assert.equal(rangeStep?.id, 'range',
      'the range step declares id: range so gate.outputs.base resolves');
    assert.match(String(rangeStep?.run),
      /echo "base=\$base" >> "\$GITHUB_OUTPUT"/u,
      'the range step emits base to GITHUB_OUTPUT for the analysis job');
    assert.equal(gate.outputs?.base, '${{ steps.range.outputs.base }}');
    const required = analysis.steps.find(
      (step) => step.name === 'Require the proof range');
    assert.match(String(required?.run), /test -n "\$LAGRANGE_CHECK_BASE"/u);
  }

  // Each metric report is produced once per workflow: by the gate's ratchets.
  // The analysis downloads the sealed reports and verifies them before
  // anything else can run; it never measures them again and has no fallback.
  function assertAnalysisConsumesGateReports(gate, analysis, health) {
    const stepIndex = (job, name) => job.steps.findIndex(
      (step) => step.name === name);
    const reports = ['complexity-src-test', 'unused-exports', 'file-size-src-test']
      .map((name) => `test-output/analysis/${name}.json`);
    const upload = gate.steps[stepIndex(gate, 'Upload the sealed metric reports')];
    assert.match(String(upload?.uses), /^actions\/upload-artifact@/u);
    assert.equal(upload.if, 'github.event_name != \'pull_request\'',
      'implicit success(): only a green gate hands reports over');
    assert.equal(upload['continue-on-error'], undefined);
    assert.deepEqual(upload.with.path.split('\n').filter(Boolean), reports);
    assert.ok(Number.isFinite(upload.with['retention-days']) &&
      upload.with['retention-days'] <= 7, 'the handover is short-lived');
    assert.equal(upload.with['if-no-files-found'], 'error');
    assert.ok(stepIndex(gate, 'Structural regression ratchets (new or worsened debt fails)') <
      stepIndex(gate, 'Ordinary proof') &&
      stepIndex(gate, 'Ordinary proof') <
        stepIndex(gate, 'Upload the sealed metric reports'),
    'the reports are uploaded after the gate has produced them and passed');
    const download = stepIndex(analysis, 'Download the gate\'s sealed metric reports');
    const verify = stepIndex(analysis, 'Verify the gate\'s sealed metric reports');
    assert.match(String(analysis.steps[download]?.uses), /^actions\/download-artifact@/u);
    assert.equal(analysis.steps[download].with.name, upload.with.name);
    assert.equal(analysis.steps[download].with.path, 'test-output/analysis');
    for (const command of ['test:complexity:from-report',
      'test:unused:ratchet:from-report', 'audit:file-size:from-report']) {
      assert.ok(String(analysis.steps[verify]?.run).includes(`npm run ${command}`),
        `${command} verifies the downloaded report`);
    }
    assert.ok(download >= 0 && download < verify &&
      verify < analysis.steps.indexOf(health),
    'verified before test:owner-debt:prepare could recompute a refused report');
    assert.ok(!/npm run (?:test:complexity|test:unused:ratchet|audit:file-size)(?![\w:-])/u
      .test(analysis.steps.map((step) => String(step.run)).join('\n')),
    'the analysis never produces a report the gate already produced');
  }

  const USERNS_STEP = 'Provide and prove unprivileged user namespaces';
  const TEST_RUNNING_STEP = /npm run (?:-s )?(?:check|test)|node --test/u;

  // The installer evidence tests enter a user namespace, which the hosted
  // ubuntu-24.04 image restricts. Every hosted job that runs them provides the
  // capability and proves it before its first test-running step.
  function assertUserNamespaceStepFirst(job, jobName) {
    const names = job.steps.map((step) => step.name);
    const at = names.indexOf(USERNS_STEP);
    assert.ok(at >= 0, `${jobName} provides unprivileged user namespaces`);
    const step = job.steps[at];
    assert.match(step.run, /set -euo pipefail/u);
    assert.match(step.run, /kernel\.apparmor_restrict_unprivileged_userns=0/u);
    assert.match(step.run, /\/usr\/bin\/unshare -Ur \/usr\/bin\/true/u,
      `${jobName} proves the capability with the probe the tests use`);
    assert.equal(step['continue-on-error'], undefined,
      `${jobName} fails loudly when the capability is missing`);
    const firstTest = job.steps.findIndex((candidate) =>
      typeof candidate.run === 'string' && TEST_RUNNING_STEP.test(candidate.run));
    assert.ok(firstTest > at,
      `${jobName} provides the capability before its first test-running step`);
  }

  function assertCanaryRunsOnlyByHand(canary) {
    // The owner's rule (2026-09-18): the corpus never runs on a hosted runner
    // while a local alternative exists, releases included. The publisher
    // proves the rest of the corpus locally after every cone publish
    // (scripts/publish-head.js, the local corpus); this workflow is the
    // fallback, dispatched by hand - no gate run, push, pull request or
    // schedule wakes it.
    assert.deepEqual(Object.keys(canary.on), ['workflow_dispatch'],
      'the hosted canary runs only when dispatched by hand');
    assert.equal(canary.jobs.corpus.needs, 'decide');
    // The corpus runs when the decision leaves it something to prove, and an
    // ABSENT answer counts as owed: a decide job that fails or times out must
    // not silently skip the corpus, while a cancelled run must not launch a
    // 300-minute job on a superseded head (canary-proof-reuse, verifier
    // rounds 1-2). The decision itself lives in
    // scripts/checks/canary-corpus-needed.js.
    const corpusCondition = String(canary.jobs.corpus.if);
    assert.match(corpusCondition, /needs\.decide\.outputs\.needed != 'false'/u,
      'only an explicit false leaves the corpus unproved-but-skipped');
    assert.match(corpusCondition, /!cancelled\(\)/u,
      'a failed decision still reaches the corpus; a cancelled one does not');
    assert.match(corpusCondition, /needs\.decide\.result != 'skipped'/u,
      'a skipped decision never starts the corpus');
    assert.ok(!JSON.stringify(canary.jobs.decide.if).includes('conclusion'),
      'a red gate can be an unrelated intermittent: the corpus still runs');
    const canaryCheckout = canary.jobs.corpus.steps.find(
      (step) => step.name === 'Checkout');
    assert.match(String(canaryCheckout?.with?.ref),
      /github\.sha/u,
      'the corpus proves the sha it was dispatched for');
    assert.equal(canary.concurrency['cancel-in-progress'], true,
      'only the newest head is worth proving');
  }

  it('owns CI and release publication through GitHub Actions only', async () => {
    const [ciText, fullGateText, releaseText, ...surfaceTexts] =
      await Promise.all([
        readFile('.github/workflows/ci.yml', UTF8),
        readFile('.github/workflows/full-gate.yml', UTF8),
        readFile('.github/workflows/release.yml', UTF8),
        ...ACTIVE_RELEASE_SURFACES.slice(3).map((file) => readFile(file, UTF8)),
      ]);
    const ci = parse(ciText);
    const fullGate = parse(fullGateText);
    const release = parse(releaseText);

    assert.deepEqual(ci.on.push.branches, ['main']);
    assert.deepEqual(ci.on.pull_request.branches, ['main']);
    assert.equal(ci.jobs.changes, undefined,
      'CI consumes the repository classifier');
    assert.equal(ci.jobs.gate['runs-on'], 'ubuntu-24.04',
      'PRs and main pushes run independently on GitHub-hosted machines');
    const qualification = ci.jobs.gate.steps.find(
      (step) => step.name === 'Check foundational integration qualification');
    assert.equal(qualification, undefined,
      'Tier 1 daily CI does not block PRs or pushes on pre-existing corpus-full-v1 receipts');
    const ordinaryProof = ci.jobs.gate.steps.find(
      (step) => step.name === 'Ordinary proof');
    assert.ok(ordinaryProof, 'CI defines the Tier 1 daily proof step');
    assert.equal(ordinaryProof.run, 'npm run check:daily');
    // The gate's job limit is GitHub's maximum for every event. PR #184's
    // proof (1892 files) was killed at the former 120-minute limit on
    // 2026-11-02 (run 41431327759) with its serial exclusive lane at 73 of
    // 103 files, and a push to main is the exact-sha proof the publisher
    // reads: neither may be cut short of what the change obliges.
    assert.equal(ci.jobs.gate['timeout-minutes'], GITHUB_JOB_TIMEOUT_MAXIMUM,
      'the gate may run as long as GitHub allows a job to run');

    // The proof range is supplied by the workflow and consumed by repository
    // code through one variable, so the static layer and the change proof
    // cannot prove different ranges under a single `npm run check`.
    const rangeStep = ci.jobs.gate.steps.find(
      (step) => step.name === 'Resolve the proof range');
    assert.ok(rangeStep, 'CI must resolve the committed range it proves');
    assert.match(rangeStep.run, /LAGRANGE_CHECK_BASE=/u);
    assert.match(rangeStep.run, /PR_BASE_SHA/u,
      'a pull request proves base..head, not just its tip');
    assert.match(rangeStep.run, /PUSH_BEFORE_SHA/u,
      'a push proves the range the remote did not have');

    // Manual only. A nightly whole-system proof is a standing veto: an
    // unrelated marginal test failing overnight made every unrelated change
    // unlandable, and an unchanged tree cannot grow new behavioural debt.
    assert.deepEqual(fullGate.on.workflow_dispatch, {});
    assert.equal(fullGate.on.schedule, undefined,
      'the whole-system proof must not run on a timer');

    assertRepositoryHealthLane(ci);
    assertUserNamespaceStepFirst(ci.jobs.gate, 'ci gate');

    // The full-corpus canary: the whole behavioural corpus on main AFTER the
    // push, since the pre-push gate proves the change rather than the corpus
    // (lean-push-gate, 2026-09-12). Not a gate - not required, not read by
    // the red-main guard - and not on a timer.
    const canaryText = await readFile(
      '.github/workflows/full-corpus-canary.yml', UTF8);
    const canary = parse(canaryText);
    assertCanaryRunsOnlyByHand(canary);
    assertUserNamespaceStepFirst(canary.jobs.corpus, 'canary corpus');
    assertAdvisoryTimingCache(canary.jobs.corpus, 'canary corpus');
    assertHostedExecutionReporting(ci, fullGate, canary);
    const canaryRuns = canary.jobs.corpus.steps
      .filter((step) => typeof step.run === 'string' &&
        /npm run /u.test(step.run))
      .map((step) => step.run.trim());
    // The whole corpus means every lane. Keep-going is the classified
    // runner's one policy; a canary that opted into --fail-fast would leave
    // the exclusive lane, every integration and bootstrap file, unproved
    // behind one red unit test (2026-09-13).
    assert.ok(canaryRuns.includes('npm run test:all'),
      'the canary runs the whole corpus, every lane, not a selection');
    assert.ok(canaryRuns.every((run) => !run.includes('--fail-fast')),
      'and never opts out of keep-going');
    assert.deepEqual(release.on.push.tags, ['v*']);
    assert.equal(release.permissions.contents, 'read');
    assert.equal(release.jobs.release.permissions.contents, 'write');
    // Same-SHA preflight/tag runs are ordered per release, while actual
    // publication is globally serialized across SHAs by the job-level group.
    assert.equal(release.concurrency.group, 'release-${{ github.sha }}');
    assert.equal(release.concurrency['cancel-in-progress'], false);
    assert.equal(release.jobs.release.concurrency.group, 'release-publish');
    assert.equal(release.jobs.release.concurrency['cancel-in-progress'], false);

    // Every network-facing install step must fail in minutes. On 2026-08-19 a
    // step that normally takes 115s hung for 62 minutes on a hosted runner:
    // `curl -fsSLO` has no default timeout and the step had none either, so
    // only the job's backstop (then 120 minutes) would have stopped it. This bounds
    // the failure, not the normal duration.
    for (const workflowText of
      [ciText, fullGateText, releaseText, canaryText]) {
      const workflow = parse(workflowText);
      for (const job of Object.values(workflow.jobs)) {
        for (const step of job.steps) {
          if (!/^Install .*CLI tools$/u.test(step.name || '')) continue;
          assert.ok(Number.isFinite(step['timeout-minutes']),
            `${step.name} must bound how long a hung install may run`);
          for (const line of step.run.split('\n')) {
            // An INVOCATION, not the apt package named curl in the install
            // list - matching the bare word flagged that as a download.
            if (!/^\s*curl\s/u.test(line)) continue;
            assert.match(line, /--max-time \d+/u,
              'a download must not wait forever for a stalled connection');
            assert.match(line, /--connect-timeout \d+/u);
          }
        }
      }
    }

    for (const workflowText of
      [ciText, fullGateText, releaseText, canaryText]) {
      for (const match of workflowText.matchAll(ACTION_REFERENCE_PATTERN)) {
        assert.match(match[1], PINNED_ACTION_PATTERN);
      }
    }

    // The release pipeline never reruns the proof corpus: it consumes the
    // durable exact-SHA receipt. Reuse semantics are owned by
    // release-pipeline-proof-reuse.test.js.
    assert.doesNotMatch(releaseText, /npm run (check:release|test:ci)/u);
    assert.match(releaseText, /git cat-file -t/u);
    assert.match(releaseText, /git merge-base --is-ancestor/u);
    assert.match(releaseText, /refs\/remotes\/origin\/main/u);
    assert.equal(
      (releaseText.match(/\bnpm run build:bundle\b/gu) || []).length,
      1,
      'release.yml invokes npm run build:bundle once',
    );
    assert.match(releaseText, /\bnpm run build:sea\b/u);
    assert.doesNotMatch(releaseText, /\bnpm run build:all\b/u);
    const buildExecutablesText = await readFile('scripts/build-executables.sh', UTF8);
    assert.doesNotMatch(
      buildExecutablesText,
      /build-sea\.js/u,
      'build-executables.sh must not re-invoke build-sea.js',
    );
    assert.match(buildExecutablesText, /index\.bundle\.cjs/u);
    assert.match(buildExecutablesText, /admin-cli\.bundle\.cjs/u);
    assert.match(buildExecutablesText, /runtime-content-manifest\.json/u);
    assert.match(releaseText, /helm package charts\/lagrange-node/u);
    assert.match(releaseText, /SHA256SUMS/u);
    assert.match(
      releaseText,
      /ASSETS=\(lagrange lagrange-cli "lagrange-node-\$\{VERSION\}\.tgz" "npm\/lagrange-server-\$\{VERSION\}\.tgz"\)/u,
    );
    assert.match(releaseText, /dist\/lagrange-node-\$\{VERSION\}\.tgz/u);
    assert.match(releaseText, /docker\/build-push-action@[a-f0-9]{40}/u);
    assert.match(releaseText, /Build candidate Docker image/u);
    assert.match(releaseText, /Qualify candidate Docker image/u);
    assert.match(releaseText, /scripts\/release-docker-smoke\.js/u);
    assert.match(releaseText, /--mode local/u);
    assert.match(releaseText, /docker push "\$DOCKERHUB_IMAGE:\$VERSION"/u);
    assert.match(releaseText, /docker push "\$DOCKERHUB_IMAGE:latest"/u);
    assert.match(releaseText, /matching-refs\/tags\/v/u);
    assert.match(releaseText, /vars\.DOCKERHUB_USERNAME/u);
    assert.match(releaseText, /secrets\.DOCKERHUB_TOKEN/u);
    assert.match(releaseText, /gh release create/u);
    assert.match(releaseText, /gh release upload/u);
    assert.match(releaseText, /--verify-tag/u);
    assert.match(releaseText, /--draft=false/u);

    for (const retiredPath of RETIRED_RELEASE_PATHS) {
      await assert.rejects(access(retiredPath), {code: 'ENOENT'});
    }
    assert.doesNotMatch(
      [ciText, fullGateText, releaseText, ...surfaceTexts].join('\n'),
      /codeberg|forgejo|\.forgejo/iu,
    );
  });

  it('ships the vendored raft-rs binding in the runtime image beside src/',
    async () => {
      const [dockerfile, dockerignore] = await Promise.all([
        readFile('Dockerfile', UTF8),
        readFile('.dockerignore', UTF8),
      ]);
      // The runtime owner resolves the binding at the layout root the
      // constants name, relative to the directory that holds src/; the image
      // must carry it there or the rs-raft backend cannot load in it.
      const bindingRoot = `${RAFT_RS_BINDING_LAYOUT.ROOT.join('/')}/`;
      const runtimeStage = dockerfile.slice(
        dockerfile.search(RUNTIME_IMAGE_STAGE));
      const contextCopies = runtimeStage.match(CONTEXT_COPY) || [];
      assert.ok(contextCopies.includes('COPY src/ ./src/'),
        'the runtime stage copies src/ from the build context');
      assert.ok(contextCopies.includes('COPY wit/ ./wit/'),
        'the runtime stage copies wit/ from the build context');
      assert.ok(contextCopies.includes(`COPY ${bindingRoot} ./${bindingRoot}`),
        'the runtime stage copies the binding layout root beside src/');
      const admitted = dockerignore.split('\n').map((line) => line.trim());
      assert.ok(admitted.includes('!wit/') &&
        admitted.includes('!wit/**'),
      'the build context admits wit/');
      assert.ok(admitted.includes(`!${bindingRoot}`) &&
        admitted.includes(`!${bindingRoot}**`),
      'the build context admits the binding layout root');
    });
});

// One contract, not four flags: a prerelease semver tag (0.2.4-rc.0) must
// leave every "latest" pointer where it is. The dry run of the release
// pipeline is a real prerelease tag on the production path, so a pipeline
// that cannot tell a prerelease from a release has no throwaway run.
describe('prerelease publication contract', () => {
  const load = async () => {
    const releaseText = await readFile('.github/workflows/release.yml', UTF8);
    return {releaseText, release: parse(releaseText)};
  };
  const step = (release, name) =>
    release.jobs.release.steps.find((candidate) => candidate.name === name);

  it('decides the channel once, from the version, through the npm owner', async () => {
    const {release} = await load();
    const identity = step(release, 'Resolve release identity and consume durable exact-SHA proof');
    assert.ok(identity, 'the identity step is where the channel is decided');
    assert.match(identity.run, /release-npm-package\.js channel/u,
      'the channel is asked of the owner that publishes, not re-derived in YAML');
    assert.match(identity.run, /prerelease=/u, 'the decision is a named output');
    assert.match(identity.run, /dist_tag=/u);
  });

  it('ranks a release candidate below its release when guarding latest', async () => {
    const {release} = await load();
    const identity = step(release, 'Resolve release identity and consume durable exact-SHA proof');
    // git's default version sort ranks v0.2.4-rc.2 above v0.2.4, so the
    // backward-latest guard refused the first release after a candidate
    // (v0.2.4, never published). The suffix rule restores semver order.
    assert.match(identity.run,
      /git -c versionsort\.suffix=- tag --list 'v\[0-9\]\*' --sort=-version:refname/u,
      'the latest tag is derived with prereleases ranked below releases');
    assert.match(identity.run, /Refusing to move latest backward/u,
      'the guard itself stays');
  });

  it('publishes a prerelease under next and never moves latest', async () => {
    const {release, releaseText} = await load();
    const build = step(release, 'Build candidate Docker image');
    assert.ok(build, 'the candidate Docker image build step exists');
    assert.doesNotMatch(build.with.tags, /:latest/u,
      'the image is built under the version tag only; latest is a push-time decision');
    const qualify = step(release, 'Qualify candidate Docker image');
    assert.ok(qualify, 'the candidate Docker image is qualified before registry publication');
    assert.match(qualify.run, /scripts\/release-docker-smoke\.js/u);
    const push = step(release, 'Push Docker images');
    assert.match(push.run, /prerelease/u,
      'latest moves only for a release, and the step says so');
    assert.match(push.run, /docker push "\$DOCKERHUB_IMAGE:\$VERSION"/u);
    const gh = step(release, 'Publish GitHub Release');
    assert.match(gh.run, /--prerelease/u,
      'a prerelease is marked as one on GitHub');
    assert.match(gh.run, /prerelease/u);
    assert.match(releaseText, /dist-tag|dist_tag/u,
      'npm receives the channel as a dist-tag, never the latest default');
  });

  it('writes a publication receipt from what the registries report', async () => {
    const {release} = await load();
    const steps = release.jobs.release.steps.map((candidate) => candidate.name);
    const receipt = step(release, 'Write publication receipt from what the registries report');
    assert.ok(receipt, 'the workflow records what it published, per tag');
    assert.ok(steps.indexOf(receipt.name) > steps.indexOf('Publish GitHub Release'),
      'the receipt is written after the last publication, so it can observe all of them');
    // Observed, never intended: every published fact is re-read from the
    // registry that holds it, the same rule as re-hashing evidence.
    assert.match(receipt.run, /npm view lagrange-server dist-tags/u);
    assert.match(receipt.run, /docker manifest inspect/u);
    assert.match(receipt.run, /gh release view .*isPrerelease/u);
    assert.match(receipt.run, /data\/releases\/\$\{?GITHUB_REF_NAME\}?\.json/u);
    for (const artifact of ['npm', 'docker', 'helm', 'github']) {
      assert.match(receipt.run, new RegExp(`"${artifact}"`, 'u'),
        `the receipt names ${artifact}`);
    }
    assert.match(receipt.run, /gh release upload .*release-receipt\.json/u,
      'the receipt travels with the release so the quest can commit it verbatim');
    // The receipt is written by a child node process (rc.2, 2026-09-12): a
    // value the shell observed but did not export never reaches env.NAME
    // there, and the step fails one command after every publication has
    // already happened. Every name the heredoc reads must be provided by the
    // runner, the job/step env: block, an export, or an inline assignment.
    const readNames = new Set([...receipt.run.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/gu)]
      .map(([, name]) => name));
    const exported = new Set([...receipt.run.matchAll(/^\s*export\s+([^\n]+)$/gmu)]
      .flatMap(([, names]) => names.trim().split(/\s+/u)));
    const provided = new Set([
      ...Object.keys(receipt.env || {}),
      ...Object.keys(release.env || {}),
      ...Object.keys(release.jobs.release.env || {}),
      ...exported,
    ]);
    for (const name of readNames) {
      const inline = new RegExp(`^\\s*${name}="[^\n]*"\\s+\\S*node\\b`, 'mu');
      assert.ok(provided.has(name) || name.startsWith('GITHUB_') || inline.test(receipt.run),
        `the receipt's node process reads env.${name}, which nothing provides`);
    }
    // The receipt is committed evidence, so its path must be the one thing
    // under the ignored data/ tree that git will take.
    const ignore = await readFile('.gitignore', UTF8);
    assert.match(ignore, /^!\/data\/releases\/\*\.json$/mu,
      'data/releases/*.json must be un-ignored, or the receipt can never land');
    // The nightly trend lives on the branch data/formation-health, never in
    // the main tree: nothing un-ignores it here, and the bare data/ rule below
    // keeps a local scratch copy out of every commit.
    assert.doesNotMatch(ignore, /formation-health/u,
      'the formation-health trend is not committed evidence on main');
    assert.match(ignore, /^data$/mu,
      'every nested data/ directory stays ignored by the bare pattern');
  });
});

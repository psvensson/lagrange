import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {digest as canonicalJsonDigest} from '../../src/utils/canonical-json-data.js';
import {computeBenchmarkProducerPathsForGitRefs} from '../../scripts/checks/check-pushed-benchmark-freshness.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  auditIsOwed, loadProofObligationsRegistry, skippingIsAdmissible,
} from '../../scripts/checks/run-static-audits.js';
import {
  RESEARCH_ARCHIVE_EXIT, RESEARCH_ARCHIVE_VERDICT,
  classifyAndValidateResearchArchivePush,
} from '../../scripts/checks/validate-research-archive-push.js';
import {
  METRIC_CACHE_REASON, readCurrentMetricReportWithDiagnostics,
} from '../../scripts/metric-report-provenance.js';
import {createMetricFixture, runMetricProducer} from './metric-report-fixture.js';

const REPO_ROOT = process.cwd();
const UTF8 = 'utf8';
const SAMPLE_COMMIT = '579cd83a7ea8555f3ba52d208fe5ae87a4fbeb6e';
const SAMPLE_DIGEST = `sha256:${'a'.repeat(64)}`;
const RESEARCH_PREFIX = 'data/tidb-comparison/gcp-research-579cd83a7-20261218-scenario-b';

function git(cwd, args) {
  return execGit(args, {cwd, encoding: UTF8, stdio: 'pipe', env: gitProcessEnvironment()}).trim();
}

function writeFile(root, relPath, content, mode = 0o644) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content, {encoding: UTF8, mode});
}

function initResearchRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step6b-research-archive-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  git(dir, ['init', '--quiet']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'test']);
  writeFile(dir, 'README.md', 'base\n');
  writeFile(dir, 'src/sample.js', 'export const x = 1;\n');
  writeFile(dir, 'data/tidb-comparison/raw-observations.ndjson', '{"recordType":"campaign-header"}\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  return {dir, base};
}

const DEFAULT_ARCHIVE_OPTS = Object.freeze({
  prefix: RESEARCH_PREFIX,
  campaignId: 'lg-b-579cd83a7-261218010101',
  runStatus: 'completed',
  finalStatus: 'reconciled',
  summaryState: 'completed',
  summaryExitCode: 0,
  admissionStatus: 'not-admissible',
  comparable: false,
});

function buildSealedManifest(cfg, runId) {
  const body = {
    schema: 'lagrange-comparative-campaign-manifest/v1',
    campaignId: cfg.campaignId,
    comparable: cfg.comparable,
    plan: {
      profileClass: 'research',
      product: {declaredCommit: SAMPLE_COMMIT, sourceFingerprintExpected: 'ea357105ad073897'},
    },
    runs: [{runId, scenario: 'scenarioB'}],
  };
  const computedDigest = canonicalJsonDigest(body);
  return {
    manifest: {...body, manifestDigest: cfg.manifestDigest ?? computedDigest},
    digest: cfg.manifestDigest ?? computedDigest,
  };
}

function validResearchArchiveFiles(overrides = {}) {
  const cfg = {...DEFAULT_ARCHIVE_OPTS, ...overrides};
  const runId = `${cfg.campaignId}-r001`;
  const {manifest, digest} = buildSealedManifest(cfg, runId);
  const header = {
    recordType: 'campaign-header',
    schemaVersion: 'lagrange-raw-observation-v2',
    campaignId: cfg.campaignId,
    manifestDigest: cfg.rawDigest ?? digest,
    comparable: cfg.comparable,
    manifest,
  };
  const run = {
    recordType: 'run',
    schemaVersion: 'lagrange-raw-observation-v2',
    campaignId: cfg.campaignId,
    runId,
    scenario: 'scenarioB',
    product: {
      declaredCommit: SAMPLE_COMMIT,
      harnessCommit: SAMPLE_COMMIT,
      sourceFingerprintBooted: 'ea357105ad073897',
    },
    observations: {runStatus: cfg.runStatus, requests: [{id: 'req-1'}]},
    correctness: {
      finalState: {status: cfg.finalStatus},
      scenarioBVerification: {oracleVerifiedCount: cfg.runStatus === 'completed' ? 1 : 0},
    },
  };
  const summary = {
    schema: 'lagrange-comparative-campaign-summary/v1',
    campaignId: cfg.campaignId,
    manifestDigest: cfg.summaryDigest ?? digest,
    attempted: cfg.summaryAttempted ?? [{
      runId,
      state: cfg.summaryState,
      failureCode: cfg.summaryState === 'completed' ? null : 'EXEC_FAIL',
    }],
    exitCode: cfg.summaryExitCode,
    admission: {status: cfg.admissionStatus},
  };
  const sessionSummary = {campaignId: cfg.campaignId, substrate: {kind: 'gcp-same-zone'}};
  const storageBreakdown = {runId, status: 'collected', nodes: []};
  return {
    [`${cfg.prefix}-manifest.json`]: `${JSON.stringify(manifest, null, 2)}\n`,
    [`${cfg.prefix}-raw-observations.ndjson`]: `${JSON.stringify(header)}\n${JSON.stringify(run)}\n`,
    [`${cfg.prefix}-summary.json`]: `${JSON.stringify(summary, null, 2)}\n`,
    [`${cfg.prefix}-research-session-summary.json`]: `${JSON.stringify(sessionSummary, null, 2)}\n`,
    [`${cfg.prefix}-storage-breakdown.json`]: `${JSON.stringify(storageBreakdown, null, 2)}\n`,
  };
}

function commitFiles(dir, files, message = 'update', mode = 0o644) {
  for (const [rel, content] of Object.entries(files)) writeFile(dir, rel, content, mode);
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

test('valid append-only research archive (completed and failed runs) admits cleanly without product proof', (t) => {
  const {dir, base} = initResearchRepo(t);
  const head = commitFiles(dir, validResearchArchiveFiles(), 'add valid archive');
  const admitted = classifyAndValidateResearchArchivePush({root: dir, base, head});
  assert.equal(admitted.verdict, RESEARCH_ARCHIVE_VERDICT.ADMITTED);
  assert.equal(admitted.exitCode, RESEARCH_ARCHIVE_EXIT.ADMITTED);
  assert.equal(admitted.productProofMinted, false);
  assert.equal(admitted.admittedToPublishedStore, false);
  assert.equal(admitted.fileCount, 5);
  assert.ok(admitted.files.every((entry) => /^[0-9a-f]{64}$/u.test(entry.sha256)));

  // Failed research run retained honestly as failed is admitted as failed evidence.
  const failedHead = commitFiles(dir, validResearchArchiveFiles({
    prefix: `${RESEARCH_PREFIX}-failed`,
    campaignId: 'lg-b-579cd83a7-261218020202',
    runStatus: 'failed',
    finalStatus: 'failed',
    summaryState: 'failed',
    summaryExitCode: 1,
  }), 'add honest failed archive');
  const admittedFailed = classifyAndValidateResearchArchivePush({
    root: dir, base: head, head: failedHead,
  });
  assert.equal(admittedFailed.verdict, RESEARCH_ARCHIVE_VERDICT.ADMITTED);
  assert.equal(admittedFailed.productProofMinted, false);

  // Explicitly explained failed/interrupted attempt absent from raw observations
  // (e.g. formation abort before raw run record emission) is preserved honestly.
  const explainedFiles = validResearchArchiveFiles({
    prefix: `${RESEARCH_PREFIX}-interrupted`,
    campaignId: 'lg-b-579cd83a7-261218030303',
  });
  const manKey = `${RESEARCH_PREFIX}-interrupted-manifest.json`;
  const rawKey = `${RESEARCH_PREFIX}-interrupted-raw-observations.ndjson`;
  const sumKey = `${RESEARCH_PREFIX}-interrupted-summary.json`;
  const man = JSON.parse(explainedFiles[manKey]);
  delete man.manifestDigest;
  const abortedRunId = 'lg-b-579cd83a7-261218030303-r002';
  man.runs.push({runId: abortedRunId, scenario: 'scenarioB'});
  const newDigest = canonicalJsonDigest(man);
  man.manifestDigest = newDigest;
  const [hdr, okRun] = explainedFiles[rawKey].trim().split('\n');
  const parsedHdr = {...JSON.parse(hdr), manifestDigest: newDigest, manifest: man};
  const sum = JSON.parse(explainedFiles[sumKey]);
  sum.manifestDigest = newDigest;
  sum.exitCode = 1;
  sum.attempted.push({runId: abortedRunId, state: 'failed', failureCode: 'FORMATION_TIMEOUT'});
  explainedFiles[manKey] = `${JSON.stringify(man, null, 2)}\n`;
  explainedFiles[rawKey] = `${JSON.stringify(parsedHdr)}\n${okRun}\n`;
  explainedFiles[sumKey] = `${JSON.stringify(sum, null, 2)}\n`;
  const explainedHead = commitFiles(dir, explainedFiles, 'explained failed attempt');
  const admittedExplained = classifyAndValidateResearchArchivePush({
    root: dir, base: failedHead, head: explainedHead,
  });
  assert.equal(admittedExplained.verdict, RESEARCH_ARCHIVE_VERDICT.ADMITTED);

  // Cross-commit research campaign (--product-commit <older-sha> != harnessCommit)
  // is ADMITTED when header.harness.gitCommit === header.product.harnessCommit === run.product.harnessCommit
  // and manifest/header/run declaredCommit all match, while mismatched run.product.harnessCommit is REFUSED.
  const crossPrefix = `${RESEARCH_PREFIX}-cross-commit`;
  const crossFiles = validResearchArchiveFiles({
    prefix: crossPrefix,
    campaignId: 'lg-b-579cd83a7-261218040404',
  });
  const crossRawKey = `${crossPrefix}-raw-observations.ndjson`;
  const harnessSha = '9'.repeat(40);
  const [cHdrLine, cRunLine] = crossFiles[crossRawKey].trim().split('\n');
  const cHdr = JSON.parse(cHdrLine);
  cHdr.harness = {gitCommit: harnessSha};
  cHdr.product = {
    declaredCommit: cHdr.manifest.plan.product.declaredCommit,
    harnessCommit: harnessSha,
    sourceFingerprintExpected: cHdr.manifest.plan.product.sourceFingerprintExpected,
  };
  const cRun = JSON.parse(cRunLine);
  cRun.product.harnessCommit = harnessSha;
  crossFiles[crossRawKey] = `${JSON.stringify(cHdr)}\n${JSON.stringify(cRun)}\n`;
  const crossHead = commitFiles(dir, crossFiles, 'valid cross-commit research campaign');
  const admittedCross = classifyAndValidateResearchArchivePush({
    root: dir, base: explainedHead, head: crossHead,
  });
  assert.equal(admittedCross.verdict, RESEARCH_ARCHIVE_VERDICT.ADMITTED,
    JSON.stringify(admittedCross.reasons));

  // Negative: run.product.harnessCommit diverging from campaign-header harness commit is REFUSED.
  const badCrossPrefix = `${RESEARCH_PREFIX}-cross-drift`;
  const badCrossFiles = validResearchArchiveFiles({
    prefix: badCrossPrefix,
    campaignId: 'lg-b-579cd83a7-261218050505',
  });
  const badRawKey = `${badCrossPrefix}-raw-observations.ndjson`;
  const [bHdrLine, bRunLine] = badCrossFiles[badRawKey].trim().split('\n');
  const bHdr = JSON.parse(bHdrLine);
  bHdr.harness = {gitCommit: harnessSha};
  bHdr.product = {
    declaredCommit: bHdr.manifest.plan.product.declaredCommit,
    harnessCommit: harnessSha,
    sourceFingerprintExpected: bHdr.manifest.plan.product.sourceFingerprintExpected,
  };
  const bRun = JSON.parse(bRunLine);
  bRun.product.harnessCommit = '8'.repeat(40);
  badCrossFiles[badRawKey] = `${JSON.stringify(bHdr)}\n${JSON.stringify(bRun)}\n`;
  const badCrossHead = commitFiles(dir, badCrossFiles, 'drifted harness commit');
  const refusedCross = classifyAndValidateResearchArchivePush({
    root: dir, base: crossHead, head: badCrossHead,
  });
  assert.equal(refusedCross.verdict, RESEARCH_ARCHIVE_VERDICT.REFUSED);
  assert.ok(refusedCross.reasons.some((v) => /harnessCommit/u.test(v)));
});

test('research archive validator refuses overwritten history, deletions, renames, symlinks, modes, secrets, and forged claims', (t) => {
  const cases = [
    ['modified existing archive', (dir) => {
      const first = commitFiles(dir, validResearchArchiveFiles(), 'initial archive');
      const modHead = commitFiles(dir, {
        [`${RESEARCH_PREFIX}-research-session-summary.json`]:
          '{"campaignId":"lg-b-579cd83a7-261218010101","extra":true}\n',
      }, 'modify archive');
      return {base: first, head: modHead, pattern: /status M forbidden/u};
    }],
    ['deleted archive file', (dir) => {
      const first = commitFiles(dir, validResearchArchiveFiles(), 'initial archive');
      fs.unlinkSync(path.join(dir, `${RESEARCH_PREFIX}-storage-breakdown.json`));
      git(dir, ['add', '-A']);
      git(dir, ['commit', '--quiet', '-m', 'delete archive']);
      return {base: first, head: git(dir, ['rev-parse', 'HEAD']), pattern: /status D forbidden/u};
    }],
    ['renamed archive file', (dir) => {
      const first = commitFiles(dir, validResearchArchiveFiles(), 'initial archive');
      git(dir, ['mv', `${RESEARCH_PREFIX}-storage-breakdown.json`, `${RESEARCH_PREFIX}-v2-storage-breakdown.json`]);
      git(dir, ['commit', '--quiet', '-m', 'rename archive']);
      return {base: first, head: git(dir, ['rev-parse', 'HEAD']), pattern: /status D forbidden/u};
    }],
    ['symlink under research prefix', (dir, base) => {
      fs.symlinkSync('README.md', path.join(dir, `${RESEARCH_PREFIX}-manifest.json`));
      git(dir, ['add', '.']);
      git(dir, ['commit', '--quiet', '-m', 'symlink']);
      return {base, head: git(dir, ['rev-parse', 'HEAD']), pattern: /mode 120000 forbidden/u};
    }],
    ['executable mode 100755', (dir, base) => {
      const head = commitFiles(dir, validResearchArchiveFiles(), 'exec mode', 0o755);
      return {base, head, pattern: /mode 100755 forbidden/u};
    }],
    ['unredacted private key', (dir, base) => {
      const files = validResearchArchiveFiles();
      files[`${RESEARCH_PREFIX}-research-session-summary.json`] =
        '{"campaignId":"lg-b-579cd83a7-261218010101","leak":"-----BEGIN RSA PRIVATE KEY-----"}\n';
      const head = commitFiles(dir, files, 'secret leak');
      return {base, head, pattern: /redaction failure \(private-key-pem\)/u};
    }],
    ['manifestDigest mismatch', (dir, base) => {
      const head = commitFiles(dir, validResearchArchiveFiles({
        summaryDigest: `sha256:${'b'.repeat(64)}`,
      }), 'digest mismatch');
      return {base, head, pattern: /conflicting manifestDigest/u};
    }],
    ['promoted failed run disguised as completed', (dir, base) => {
      const head = commitFiles(dir, validResearchArchiveFiles({
        runStatus: 'failed',
        finalStatus: 'reconciled',
        summaryState: 'completed',
        summaryExitCode: 0,
      }), 'forged failed run');
      return {base, head, pattern: /cannot claim reconciled finalState/u};
    }],
    ['research summary claiming admissible status', (dir, base) => {
      const head = commitFiles(dir, validResearchArchiveFiles({
        admissionStatus: 'admissible',
      }), 'admissible claim');
      return {base, head, pattern: /must remain segregated/u};
    }],
    ['invalid JSON syntax', (dir, base) => {
      const files = validResearchArchiveFiles();
      files[`${RESEARCH_PREFIX}-summary.json`] = '{broken json\n';
      const head = commitFiles(dir, files, 'broken json');
      return {base, head, pattern: /invalid JSON/u};
    }],
    ['forged manifestDigest seal mismatch', (dir, base) => ({
      base,
      head: commitFiles(dir, validResearchArchiveFiles({manifestDigest: SAMPLE_DIGEST}), 'forged digest'),
      pattern: /manifestDigest does not match recomputed/u,
    })],
    ['omitted failed raw run with summary exitCode=0', (dir, base) => ({
      base,
      head: commitFiles(dir, validResearchArchiveFiles({
        runStatus: 'failed', finalStatus: 'unobserved', summaryAttempted: [], summaryExitCode: 0,
      }), 'omitted failed run'),
      pattern: /summary omits raw observation runId/u,
    })],
    ['duplicate runId masking earlier failed run', (dir, base) => {
      const files = validResearchArchiveFiles();
      const rawKey = `${RESEARCH_PREFIX}-raw-observations.ndjson`;
      const [hdr, okRun] = files[rawKey].trim().split('\n');
      const failedRun = JSON.stringify({
        ...JSON.parse(okRun),
        observations: {runStatus: 'failed', requests: [{id: 'req-1'}]},
        correctness: {finalState: {status: 'unobserved'}, scenarioBVerification: {oracleVerifiedCount: 0}},
      });
      files[rawKey] = `${hdr}\n${failedRun}\n${okRun}\n`;
      return {base, head: commitFiles(dir, files, 'dup runId'), pattern: /duplicate runId/u};
    }],
    ['orphan empty sidecar file without core campaign bundle', (dir, base) => ({
      base,
      head: commitFiles(dir, {[`${RESEARCH_PREFIX}-semantic-evidence.json`]: '{}\n'}, 'orphan sidecar'),
      pattern: /requires manifest, raw-observations, and summary/u,
    })],
    ['oversized archive blob rejected via pre-read cat-file -s check', (dir, base) => ({
      base,
      head: commitFiles(dir, validResearchArchiveFiles(), 'normal archive checked with tight cap'),
      maxFileBytes: 128,
      pattern: /exceeds max file size/u,
    })],
    ['multi-commit delete-then-readd smuggling', (dir) => {
      const first = commitFiles(dir, validResearchArchiveFiles(), 'initial');
      fs.unlinkSync(path.join(dir, `${RESEARCH_PREFIX}-storage-breakdown.json`));
      git(dir, ['add', '-A']);
      git(dir, ['commit', '--quiet', '-m', 'delete in c1']);
      const head = commitFiles(dir, {
        [`${RESEARCH_PREFIX}-storage-breakdown.json`]: validResearchArchiveFiles()[`${RESEARCH_PREFIX}-storage-breakdown.json`],
      }, 'readd in c2');
      return {base: first, head, pattern: /status D forbidden|already exists at base/u};
    }],
    ['raw declaredCommit diverges from sealed manifest plan', (dir, base) => {
      const files = validResearchArchiveFiles();
      const rawKey = `${RESEARCH_PREFIX}-raw-observations.ndjson`;
      const [hdr, okRun] = files[rawKey].trim().split('\n');
      const parsedRun = JSON.parse(okRun);
      parsedRun.product.declaredCommit = 'f'.repeat(40);
      files[rawKey] = `${hdr}\n${JSON.stringify(parsedRun)}\n`;
      return {
        base,
        head: commitFiles(dir, files, 'forged raw declaredCommit'),
        pattern: /product\.declaredCommit does not match sealed manifest plan/u,
      };
    }],
    ['raw sourceFingerprintBooted diverges from sealed manifest plan', (dir, base) => {
      const files = validResearchArchiveFiles();
      const rawKey = `${RESEARCH_PREFIX}-raw-observations.ndjson`;
      const [hdr, okRun] = files[rawKey].trim().split('\n');
      const parsedRun = JSON.parse(okRun);
      parsedRun.product.sourceFingerprintBooted = 'deadbeefcafebabe';
      files[rawKey] = `${hdr}\n${JSON.stringify(parsedRun)}\n`;
      return {
        base,
        head: commitFiles(dir, files, 'forged raw booted fingerprint'),
        pattern: /sourceFingerprintBooted does not match sealed manifest plan/u,
      };
    }],
    ['summary adds phantom completed attempt absent from manifest and raw', (dir, base) => {
      const files = validResearchArchiveFiles();
      const sumKey = `${RESEARCH_PREFIX}-summary.json`;
      const sum = JSON.parse(files[sumKey]);
      sum.attempted.push({
        runId: `${DEFAULT_ARCHIVE_OPTS.campaignId}-r999`,
        state: 'completed',
        failureCode: null,
      });
      files[sumKey] = `${JSON.stringify(sum, null, 2)}\n`;
      return {
        base,
        head: commitFiles(dir, files, 'phantom completed attempt'),
        pattern: /summary attempted runId absent from manifest|summary completed runId has no matching completed raw observation/u,
      };
    }],
    ['summary completed attempt listed in manifest but missing from raw observations', (dir, base) => {
      const files = validResearchArchiveFiles();
      const manKey = `${RESEARCH_PREFIX}-manifest.json`;
      const rawKey = `${RESEARCH_PREFIX}-raw-observations.ndjson`;
      const sumKey = `${RESEARCH_PREFIX}-summary.json`;
      const man = JSON.parse(files[manKey]);
      delete man.manifestDigest;
      const run2 = `${DEFAULT_ARCHIVE_OPTS.campaignId}-r002`;
      man.runs.push({runId: run2, scenario: 'scenarioB'});
      const newDigest = canonicalJsonDigest(man);
      man.manifestDigest = newDigest;
      const [hdr, okRun] = files[rawKey].trim().split('\n');
      const parsedHdr = {...JSON.parse(hdr), manifestDigest: newDigest, manifest: man};
      const sum = JSON.parse(files[sumKey]);
      sum.manifestDigest = newDigest;
      sum.attempted.push({runId: run2, state: 'completed', failureCode: null});
      files[manKey] = `${JSON.stringify(man, null, 2)}\n`;
      files[rawKey] = `${JSON.stringify(parsedHdr)}\n${okRun}\n`;
      files[sumKey] = `${JSON.stringify(sum, null, 2)}\n`;
      return {
        base,
        head: commitFiles(dir, files, 'missing raw for completed attempt'),
        pattern: /summary completed runId has no matching completed raw observation/u,
      };
    }],
    ['duplicate runId in manifest runs', (dir, base) => {
      const files = validResearchArchiveFiles();
      const manKey = `${RESEARCH_PREFIX}-manifest.json`;
      const rawKey = `${RESEARCH_PREFIX}-raw-observations.ndjson`;
      const sumKey = `${RESEARCH_PREFIX}-summary.json`;
      const man = JSON.parse(files[manKey]);
      delete man.manifestDigest;
      man.runs.push({...man.runs[0]});
      const newDigest = canonicalJsonDigest(man);
      man.manifestDigest = newDigest;
      const [hdr, okRun] = files[rawKey].trim().split('\n');
      const parsedHdr = {...JSON.parse(hdr), manifestDigest: newDigest, manifest: man};
      const sum = JSON.parse(files[sumKey]);
      sum.manifestDigest = newDigest;
      files[manKey] = `${JSON.stringify(man, null, 2)}\n`;
      files[rawKey] = `${JSON.stringify(parsedHdr)}\n${okRun}\n`;
      files[sumKey] = `${JSON.stringify(sum, null, 2)}\n`;
      return {
        base,
        head: commitFiles(dir, files, 'duplicate manifest runId'),
        pattern: /duplicate runId in manifest runs/u,
      };
    }],
    ['unexplained failed summary attempt without raw observation', (dir, base) => {
      const files = validResearchArchiveFiles();
      const manKey = `${RESEARCH_PREFIX}-manifest.json`;
      const rawKey = `${RESEARCH_PREFIX}-raw-observations.ndjson`;
      const sumKey = `${RESEARCH_PREFIX}-summary.json`;
      const man = JSON.parse(files[manKey]);
      delete man.manifestDigest;
      const run2 = `${DEFAULT_ARCHIVE_OPTS.campaignId}-r002`;
      man.runs.push({runId: run2, scenario: 'scenarioB'});
      const newDigest = canonicalJsonDigest(man);
      man.manifestDigest = newDigest;
      const [hdr, okRun] = files[rawKey].trim().split('\n');
      const parsedHdr = {...JSON.parse(hdr), manifestDigest: newDigest, manifest: man};
      const sum = JSON.parse(files[sumKey]);
      sum.manifestDigest = newDigest;
      sum.exitCode = 1;
      sum.attempted.push({runId: run2, state: 'failed', failureCode: null});
      files[manKey] = `${JSON.stringify(man, null, 2)}\n`;
      files[rawKey] = `${JSON.stringify(parsedHdr)}\n${okRun}\n`;
      files[sumKey] = `${JSON.stringify(sum, null, 2)}\n`;
      return {
        base,
        head: commitFiles(dir, files, 'unexplained failed attempt'),
        pattern: /lacks failure explanation/u,
      };
    }],
  ];

  for (const [label, setup] of cases) {
    const {dir, base} = initResearchRepo(t);
    const {base: checkBase, head, pattern, maxFileBytes} = setup(dir, base);
    const verdict = classifyAndValidateResearchArchivePush({
      root: dir, base: checkBase, head, ...(maxFileBytes ? {maxFileBytes} : {}),
    });
    assert.equal(verdict.verdict, RESEARCH_ARCHIVE_VERDICT.REFUSED, `${label} must refuse`);
    assert.equal(verdict.exitCode, RESEARCH_ARCHIVE_EXIT.REFUSED, `${label} exit code 1`);
    assert.match(verdict.reasons.join('; '), pattern, `${label} reason`);
  }
});

test('un-rebased PR branches and merge commits fall back to ordinary gate (exit 2) rather than admitting or hard-failing CI', (t) => {
  // Un-rebased PR: base advanced 1 commit after branch cut -> exit 2 (ordinary gate).
  {
    const {dir, base} = initResearchRepo(t);
    git(dir, ['checkout', '-q', '-b', 'pr-branch']);
    const prHead = commitFiles(dir, {'src/sample.js': 'export const x = 2;\n'}, 'pr code');
    git(dir, ['checkout', '-q', base]);
    git(dir, ['checkout', '-q', '-b', 'main-advanced']);
    const mainHead = commitFiles(dir, {'README.md': 'main moved ahead\n'}, 'main moved');
    const verdict = classifyAndValidateResearchArchivePush({
      root: dir, base: mainHead, head: prHead,
    });
    assert.equal(verdict.verdict, RESEARCH_ARCHIVE_VERDICT.NOT_RESEARCH_ARCHIVE);
    assert.equal(verdict.exitCode, RESEARCH_ARCHIVE_EXIT.NOT_RESEARCH_ARCHIVE);
    assert.deepEqual(verdict.reasons, ['base-is-not-ancestor-of-head']);
  }
  // Evil merge commit smuggling secret/code in merged branch -> exit 2 (never ADMITTED).
  {
    const {dir, base} = initResearchRepo(t);
    git(dir, ['checkout', '-q', '-b', 'side']);
    commitFiles(dir, {
      'src/smuggled.js': 'export const k = "-----BEGIN RSA PRIVATE KEY-----";\n',
    }, 'smuggled secret');
    git(dir, ['checkout', '-q', base]);
    git(dir, ['checkout', '-q', '-b', 'target']);
    git(dir, ['merge', '--no-ff', '--no-commit', 'side']);
    git(dir, ['rm', '-f', 'src/smuggled.js']);
    for (const [rel, content] of Object.entries(validResearchArchiveFiles())) {
      writeFile(dir, rel, content);
    }
    git(dir, ['add', '.']);
    git(dir, ['commit', '--quiet', '-m', 'evil merge hiding smuggled parent']);
    const mergeHead = git(dir, ['rev-parse', 'HEAD']);
    const verdict = classifyAndValidateResearchArchivePush({root: dir, base, head: mergeHead});
    assert.equal(verdict.verdict, RESEARCH_ARCHIVE_VERDICT.NOT_RESEARCH_ARCHIVE);
    assert.equal(verdict.exitCode, RESEARCH_ARCHIVE_EXIT.NOT_RESEARCH_ARCHIVE);
    assert.deepEqual(verdict.reasons, ['merge-commit-in-range']);
  }
});

test('mixed data+code, derived summaries, hooks, schemas, and unknown paths fall back to ordinary gate (exit 2)', (t) => {
  const nonArchiveTargets = [
    ['mixed research archive + src code', {...validResearchArchiveFiles(), 'src/sample.js': 'export const x = 2;\n'}],
    ['derived summary view', {'data/tidb-comparison/multi-system-matrix.json': '{}\n', 'docs/benchmarks/README.md': 'updated\n'}],
    ['hook edit', {'.githooks/pre-push': '#!/usr/bin/env bash\n'}],
    ['generator edit', {'scripts/checks/comparative-benchmark-recompute.js': '// edited\n'}],
    ['unknown path', {'unclassified/mystery.txt': 'hello\n'}],
    ['admitted raw observations', {'data/tidb-comparison/raw-observations.ndjson': '{"recordType":"campaign-header"}\n{"recordType":"run"}\n'}],
  ];
  for (const [label, files] of nonArchiveTargets) {
    const {dir, base} = initResearchRepo(t);
    const head = commitFiles(dir, files, label);
    const verdict = classifyAndValidateResearchArchivePush({root: dir, base, head});
    assert.equal(verdict.verdict, RESEARCH_ARCHIVE_VERDICT.NOT_RESEARCH_ARCHIVE, label);
    assert.equal(verdict.exitCode, RESEARCH_ARCHIVE_EXIT.NOT_RESEARCH_ARCHIVE, label);
  }
});

test('real pre-push hook admits valid research archive without running product stages and refuses tampered archive', (t) => {
  const {dir} = initResearchRepo(t);
  const stubBin = path.join(dir, '.stub-bin');
  const callsFile = path.join(dir, '.calls.log');
  fs.mkdirSync(stubBin, {recursive: true});
  writeFile(dir, '.githooks/pre-push', fs.readFileSync(path.join(REPO_ROOT, '.githooks/pre-push'), UTF8), 0o755);
  for (const rel of [
    'src/utils/canonical-json-data.js',
    'scripts/checks/validate-research-archive-constants.js',
    'scripts/checks/validate-research-archive-payloads.js',
    'scripts/checks/validate-research-archive-push.js',
    'scripts/checks/git-invocation.js',
    'scripts/checks/git-process-environment.js',
    'scripts/entrypoint-identity.js',
  ]) {
    writeFile(dir, rel, fs.readFileSync(path.join(REPO_ROOT, rel), UTF8));
  }
  writeFile(dir, 'package.json', '{"type":"module"}\n');
  for (const bin of ['npm', 'npx', 'gh']) {
    writeFile(dir, `.stub-bin/${bin}`,
      `#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(${JSON.stringify(callsFile)},${JSON.stringify(bin)}+'\\n');process.exit(0);\n`,
      0o755);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'install hook and real validator']);
  const hookBase = git(dir, ['rev-parse', 'HEAD']);

  const runHookInExactCheckout = (head) => {
    fs.writeFileSync(callsFile, '', UTF8);
    const env = {
      ...gitProcessEnvironment(),
      PATH: `${stubBin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      LAGRANGE_WORKSPACE_INJECTIONS: 'node_modules',
      LAGRANGE_GATE_PUSHED_SHA: head,
      LAGRANGE_GATE_RED_MAIN_CHECKED: '1',
    };
    const result = spawnSync('bash', ['.githooks/pre-push'], {
      cwd: dir,
      encoding: UTF8,
      env,
      input: `refs/heads/main ${head} refs/heads/main ${hookBase}\n`,
    });
    const calls = fs.readFileSync(callsFile, UTF8).trim().split('\n').filter(Boolean);
    return {result, calls};
  };

  const validHead = commitFiles(dir, validResearchArchiveFiles(), 'valid archive');
  const okRun = runHookInExactCheckout(validHead);
  assert.equal(okRun.result.status, 0, okRun.result.stderr + okRun.result.stdout);
  assert.deepEqual(okRun.calls, [], 'valid research archive runs zero npm/npx product stages');
  assert.match(okRun.result.stdout, /no product proof receipt minted/u);

  const badHead = commitFiles(dir, {
    [`${RESEARCH_PREFIX}-research-session-summary.json`]:
      '{"campaignId":"lg-b-579cd83a7-261218010101","tampered":true}\n',
  }, 'tampered archive');
  const badRun = runHookInExactCheckout(badHead);
  assert.equal(badRun.result.status, 1, 'tampered archive fails closed at research-archive-route');
  assert.deepEqual(badRun.calls, [], 'tampered archive refuses before running product stages');
});

test('proof-obligations.json declares benchmark paths to skip unrelated JS audits while failing closed on unknown paths', () => {
  loadProofObligationsRegistry();
  const rawRegistry = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'test/manifests/proof-obligations.json'), UTF8),
  );
  const inputsByCommand = new Map(rawRegistry.obligations.map((entry) => [entry.command, {
    inputs: entry.inputs, wholeTree: entry.wholeTree === true,
  }]));
  const benchChanges = [
    'data/tidb-comparison/multi-system-matrix.json',
    'docs/benchmarks/README.md',
  ];
  assert.equal(skippingIsAdmissible(benchChanges, inputsByCommand), true);
  assert.equal(auditIsOwed(inputsByCommand.get('npm run test:complexity'), benchChanges), false);
  assert.equal(auditIsOwed(inputsByCommand.get('npm run test:deps'), benchChanges), false);
  assert.equal(auditIsOwed(inputsByCommand.get('npm run audit:comparative-recompute'), benchChanges), true);
  assert.equal(auditIsOwed(inputsByCommand.get('npm run audit:benchmark-history-append-only'), benchChanges), true);
  assert.equal(skippingIsAdmissible(['unknown-dir/mystery.dat'], inputsByCommand), false);
});

test('guard-test-scenario-runner preserves failure-window TAP tail even after large prefix output', (t) => {
  const scratchParent = path.join(REPO_ROOT, 'test-output');
  fs.mkdirSync(scratchParent, {recursive: true});
  const scratch = fs.mkdtempSync(path.join(scratchParent, 'step6b-guard-tail-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const failingFixture = path.relative(REPO_ROOT, path.join(scratch, 'noisy-failing-guard.test.js'));
  const reportDir = path.join(scratch, 'reports');
  fs.writeFileSync(path.join(REPO_ROOT, failingFixture), [
    'import assert from "node:assert/strict";',
    'import {test} from "node:test";',
    'for (let i = 0; i < 40; i += 1) console.log(`# noisy-init-line-${i} ${"x".repeat(60)}`);',
    'test("deliberate guard failure with diagnostic marker", () => {',
    '  assert.equal("actual-state", "expected-unique-tail-sentinel-7731");',
    '});',
  ].join('\n'), UTF8);
  const runner = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    'import {runGuardTestScenarios} from "./scripts/checks/guard-test-scenario-runner.js";' +
      'runGuardTestScenarios({"tail-check": [process.env.GUARD_FIXTURE]}, {reportDir: process.env.GUARD_REPORT_DIR});',
    'tail-check',
  ], {
    cwd: REPO_ROOT,
    encoding: UTF8,
    env: {...gitProcessEnvironment(), GUARD_FIXTURE: failingFixture, GUARD_REPORT_DIR: reportDir},
  });
  assert.equal(runner.status, 1, runner.stderr + runner.stdout);
  assert.match(runner.stdout, /expected-unique-tail-sentinel-7731/u);
  const reportFiles = fs.readdirSync(reportDir).filter((f) => f.endsWith('.report.json'));
  assert.equal(reportFiles.length, 1);
  const report = JSON.parse(fs.readFileSync(path.join(reportDir, reportFiles[0]), UTF8));
  const guard = report.standardSummary.scenarios[0].detail.guardTests[0];
  assert.equal(guard.passed, false);
  assert.match(guard.outputExcerpt, /expected-unique-tail-sentinel-7731/u,
    'outputExcerpt preserves the failure window rather than truncating to init logs');
});

test('metric-report-provenance reports explicit cache hit/miss reasons for corruption and single-input mutation', (t) => {
  const root = createMetricFixture(t);
  const absent = readCurrentMetricReportWithDiagnostics(root, 'fileSize');
  assert.equal(absent.cacheState, 'miss');
  assert.equal(absent.reason, METRIC_CACHE_REASON.MISS_ABSENT);

  const ran = runMetricProducer(root, 'check-file-size-thresholds.js');
  assert.equal(ran.status, 0, ran.stderr);
  const hit = readCurrentMetricReportWithDiagnostics(root, 'fileSize');
  assert.equal(hit.cacheState, 'hit');
  assert.equal(hit.reason, METRIC_CACHE_REASON.HIT_LOCAL);

  // Single-input mutation must miss with MISS_INPUTS_CHANGED.
  fs.appendFileSync(path.join(root, 'src/subject.js'), '\nexport const extra = 1;\n');
  const mutated = readCurrentMetricReportWithDiagnostics(root, 'fileSize');
  assert.equal(mutated.cacheState, 'miss');
  assert.equal(mutated.reason, METRIC_CACHE_REASON.MISS_INPUTS_CHANGED);

  // Corrupt JSON must miss with MISS_CORRUPT_JSON.
  fs.writeFileSync(path.join(root, 'test-output/analysis/file-size-src-test.json'), '{bad');
  const corrupt = readCurrentMetricReportWithDiagnostics(root, 'fileSize');
  assert.equal(corrupt.cacheState, 'miss');
  assert.equal(corrupt.reason, METRIC_CACHE_REASON.MISS_CORRUPT_JSON);
});

test('batched benchmark producer closure discovers expected producer scripts rapidly', () => {
  const startedAt = Date.now();
  const paths = computeBenchmarkProducerPathsForGitRefs(REPO_ROOT, ['HEAD']);
  assert.ok(paths.includes('scripts/checks/comparative-benchmark-recompute.js'));
  assert.ok(paths.includes('scripts/checks/check-benchmark-history-append-only.js'));
  assert.ok(paths.length >= 100);
  assert.ok(Date.now() - startedAt < 10_000, 'batched git cat-file completes well within 10s');
});

// Comprehensive witnesses for Step 2A (first-attempt preservation, blocking
// assertion retries, cross-invocation retry budget ledger, CI summaries,
// inherited qualification & real historical receipt read path) and Step 2B
// (all 4 release-acceptance modes and every negative control).
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {isDeepStrictEqual} from 'node:util';

import {emitCiExecutionSummary} from '../../scripts/checks/emit-ci-execution-summary.js';
import {execGit, spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  OUTCOME, PROOF, RESOLUTION, evaluateReceipt,
  proofRef, recordProof, resolveProof,
} from '../../scripts/proof-authority.js';
import {computeReleaseProofIdentity} from '../../scripts/release-proof-identity.js';
import {
  RELEASE_COMMAND_LABEL, RELEASE_MODE_EXACT_CORPUS, RELEASE_MODE_FULL,
  RELEASE_OBLIGATION_PROBLEM, summarizeEffectiveReceiptVerdict,
} from '../../scripts/release-proof-obligations.js';
import {retryFailedOnce} from '../../scripts/run-test-files.js';
import {
  EXECUTION_PROBLEM, EXECUTION_SECTIONS_ENV, RETRY_POLICY, buildExecutionReport,
  continuationPlan, executionReportProblems, readExecutionRuns, writeExecutionReport,
} from '../../scripts/test-execution-report.js';
import {
  FAILURE_CLASS, RETRY_LEDGER_ENV, buildInvocationIdentity, classifyAttemptFailure,
  evaluateRetryEligibility, readRetryLedger, recordRetryLedger,
} from '../../scripts/test-retry-policy.js';
import {
  PLACEMENT_EXECUTION_REPORT_PREFIX, createLiveExecutionReportRelay,
  relayOutcomeExecutionReport,
} from '../../scripts/lab/placement-execution-report-relay.js';
import {
  REPORT_FILE_A, REPORT_FILE_B, TINY_RELEASE_TAIL_MANIFEST,
  validExecutionReport, validReleaseExecutionReport, writeTinyReleaseTailManifest,
} from './execution-report-fixture.js';
import {HISTORICAL_RECEIPT_TAGS} from './historical-receipt-fixtures.js';

const RECORDED_AT = '2026-12-18T08:00:00.000Z';
const NOW = Date.parse(RECORDED_AT);
const UTF8 = 'utf8';

function git(cwd, ...args) {
  return execGit(args, {cwd, encoding: UTF8, env: gitProcessEnvironment()}).trim();
}

function makeRepo(t, {withTailManifest = true, tailManifest = TINY_RELEASE_TAIL_MANIFEST} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'step2-verdict-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const source = path.join(root, 'source');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(source);
  git(source, 'init', '--quiet');
  git(source, 'config', 'user.name', 'Step2 Fixture');
  git(source, 'config', 'user.email', 'step2@example.invalid');
  fs.writeFileSync(path.join(source, 'package.json'),
    JSON.stringify({name: 'lagrange-server', version: '0.4.6-rc.1'}, null, 2));
  fs.writeFileSync(path.join(source, 'CHANGELOG.md'), '# Changelog\n');
  fs.mkdirSync(path.join(source, 'test'), {recursive: true});
  fs.writeFileSync(path.join(source, REPORT_FILE_A), '// a\n');
  fs.writeFileSync(path.join(source, REPORT_FILE_B), '// b\n');
  if (withTailManifest) writeTinyReleaseTailManifest(source, tailManifest);
  git(source, 'add', '.');
  git(source, 'commit', '--quiet', '-m', 'init');
  const sha = git(source, 'rev-parse', 'HEAD');
  const tree = git(source, 'rev-parse', 'HEAD^{tree}');
  git(root, 'init', '--bare', '--quiet', remote);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '--quiet', 'origin', 'HEAD:main');
  const id = computeReleaseProofIdentity(source);
  const identity = {algorithm: id.algorithm, digest: id.digest};
  return {root, source, remote, sha, tree, identity};
}

function assertReleaseRefused(repo, report, expectedCode) {
  assert.throws(() => recordProof({
    proofId: PROOF.RELEASE_FULL, sha: repo.sha, cwd: repo.source, report,
    completedAt: RECORDED_AT, now: NOW, producer: {kind: 'test-fixture', id: 'step2'},
  }), (error) => {
    const codes = (error.problems || []).map((entry) => entry.code);
    assert.ok(codes.includes(expectedCode),
      `expected ${expectedCode} in ${JSON.stringify(codes)}: ${error.message}`);
    return true;
  });
  assert.equal(
    git(repo.source, 'ls-remote', '--refs', 'origin', proofRef(PROOF.RELEASE_FULL, repo.sha)),
    '', 'refused release proof must write no remote ref',
  );
}

test('2A: invocation identity, blocking assertion retries, disposition scope/expiry, and cross-invocation retry ledger', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step2a-retry-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const id1 = buildInvocationIdentity({
    candidateSha: 'a'.repeat(40), stage: 'cone', file: REPORT_FILE_A, parameters: ['--jobs=1'],
  });
  const id2 = buildInvocationIdentity({
    candidateSha: 'a'.repeat(40), stage: 'cone', file: REPORT_FILE_A, parameters: ['--jobs=1'],
  });
  const id3 = buildInvocationIdentity({
    candidateSha: 'a'.repeat(40), stage: 'cone', file: REPORT_FILE_A, parameters: ['--jobs=2'],
  });
  assert.equal(id1.invocationId, id2.invocationId, 'stable invocation identity must be deterministic');
  assert.notEqual(id1.invocationId, id3.invocationId, 'parameter change must alter invocation identity');

  // Failed assertion stays blocking (not retry-eligible) even on non-safety files.
  const assertionFail = {
    file: REPORT_FILE_A, ok: false, assertions: 2, status: 1,
    reasons: ['TAP assertions failed (observed test point)'],
    firstFailureLine: 'not ok 1 - expected 1 to equal 2',
  };
  assert.equal(classifyAttemptFailure(assertionFail), FAILURE_CLASS.ASSERTION_FAILURE);
  assert.equal(evaluateRetryEligibility(REPORT_FILE_A, assertionFail).eligible, false);

  // Safety/durability/oracle/proof-integrity paths stay blocking even with a disposition.
  const safetyFile = 'test/raft/quorum-safety.test.js';
  const activeDisposition = [{
    id: 'disp-safety',
    file: safetyFile,
    scope: FAILURE_CLASS.ASSERTION_FAILURE,
    owner: 'owner-team',
    reason: 'attempt to exempt safety test',
    reviewedBy: 'reviewer',
    expiresAt: '2099-01-01T00:00:00.000Z',
  }];
  assert.equal(
    evaluateRetryEligibility(safetyFile, {...assertionFail, file: safetyFile},
      {dispositions: activeDisposition}).eligible,
    false, 'safety domain must never be exempted by a fixture disposition',
  );
  // Infrastructure interruption with no verdict IS retry-eligible once even for
  // durability/safety paths, because no assertion failed.
  assert.equal(
    evaluateRetryEligibility(safetyFile, {
      file: safetyFile, ok: false, assertions: 0, signal: 'SIGKILL',
      reasons: ['test process received SIGKILL'],
    }).eligible,
    true, 'infrastructure interruption without verdict remains bounded-retryable',
  );

  // Reviewed non-safety fixture disposition with exact scope/owner/future expiry admits;
  // expired disposition is refused.
  const fixtureDisposition = [{
    id: 'disp-fixture',
    file: REPORT_FILE_A,
    scope: FAILURE_CLASS.ASSERTION_FAILURE,
    owner: 'test-infra',
    reason: 'known non-safety fixture race under repair',
    reviewedBy: 'reviewer',
    expiresAt: '2099-01-01T00:00:00.000Z',
  }];
  assert.equal(
    evaluateRetryEligibility(REPORT_FILE_A, assertionFail,
      {dispositions: fixtureDisposition}).eligible,
    true,
  );
  assert.equal(
    evaluateRetryEligibility(REPORT_FILE_A, assertionFail,
      {dispositions: [{...fixtureDisposition[0], expiresAt: '2020-01-01T00:00:00.000Z'}]}).eligible,
    false, 'expired fixture disposition must be refused',
  );

  // Infrastructure interruption with no verdict is retry-eligible once, and cross-invocation
  // retry budget ledger prevents a second invocation from re-spending budget on the same file.
  const infraFail = {
    file: REPORT_FILE_A, ok: false, assertions: 0, status: null, signal: 'SIGTERM',
    reasons: ['ended by SIGTERM'], firstFailureLine: 'ended by SIGTERM',
  };
  assert.equal(classifyAttemptFailure(infraFail), FAILURE_CLASS.INFRASTRUCTURE_INTERRUPTION);
  const ledgerFile = path.join(dir, 'retry-ledger.json');
  const logs = [];
  let runCount = 0;
  const firstExit = await retryFailedOnce(
    {failed: 1, results: [infraFail]},
    {},
    {
      env: {LAGRANGE_RETRY_FAILED_ONCE: '1', [RETRY_LEDGER_ENV]: ledgerFile},
      write: (line) => logs.push(line),
      runFile: async (file) => {
        runCount += 1;
        return {file, ok: true, assertions: 3, reasons: []};
      },
    },
  );
  assert.equal(firstExit, 0);
  assert.equal(runCount, 1);
  assert.ok(readRetryLedger(ledgerFile).has(REPORT_FILE_A));

  // Subsequent invocation for the same SHA refuses re-retrying the already-retried file.
  const secondLogs = [];
  const secondExit = await retryFailedOnce(
    {failed: 1, results: [infraFail]},
    {},
    {
      env: {LAGRANGE_RETRY_FAILED_ONCE: '1', [RETRY_LEDGER_ENV]: ledgerFile},
      write: (line) => secondLogs.push(line),
      runFile: async () => assert.fail('exhausted retry ledger must block subsequent retry'),
    },
  );
  assert.equal(secondExit, 1);
  assert.match(secondLogs.join(''), /retry-refused/u);

  // Exhausting the 5-file global budget across invocations blocks a 6th file.
  const fullLedger = path.join(dir, 'full-ledger.json');
  recordRetryLedger(fullLedger, null, ['t1', 't2', 't3', 't4', 't5']);
  const sixthExit = await retryFailedOnce(
    {failed: 1, results: [{...infraFail, file: 't6'}]},
    {},
    {
      env: {LAGRANGE_RETRY_FAILED_ONCE: '1', [RETRY_LEDGER_ENV]: fullLedger},
      write: () => {},
      runFile: async () => assert.fail('global 5-file cap across invocations must block 6th retry'),
    },
  );
  assert.equal(sixthExit, 1);
});

test('2A: placement relay rejects attempt-1 tampering and CI summary uploads scrubbed details even after retry recovery', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step2a-relay-ci-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const sectionsFile = path.join(dir, 'sections.ndjson');
  const attempt1 = {attempt: 1, ok: false, assertions: 0, reasons: ['ended by SIGTERM'],
    failureClass: FAILURE_CLASS.INFRASTRUCTURE_INTERRUPTION};
  const attempt2 = {attempt: 2, ok: true, assertions: 3, reasons: []};

  // Legitimate placed relay with attempt 1 + retry attempt 2 succeeds.
  const startSection = {
    kind: 'start', runId: 'placed-1',
    checkout: {head: 'a'.repeat(40), tree: 'b'.repeat(40), clean: true},
    argv: [REPORT_FILE_A], planned: [REPORT_FILE_A],
  };
  const fileAttempt1 = {
    kind: 'file', runId: 'placed-1',
    result: {file: REPORT_FILE_A, ok: false, assertions: 0, attempts: [attempt1]},
  };
  const fileAttempt2 = {
    kind: 'file', runId: 'placed-1',
    result: {file: REPORT_FILE_A, ok: true, assertions: 3, attempts: [attempt1, attempt2]},
  };
  const endSection = {
    kind: 'end', runId: 'placed-1', exitStatus: 0,
    results: [fileAttempt2.result],
  };
  const relayLog = [startSection, fileAttempt1, fileAttempt2, endSection]
    .map((sec) => `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(sec)}`)
    .join('\n');
  relayOutcomeExecutionReport({log: relayLog}, sectionsFile);
  const relayedRuns = readExecutionRuns(sectionsFile);
  assert.equal(relayedRuns.length, 1);
  assert.equal(relayedRuns[0].complete, true);
  assert.equal(relayedRuns[0].results[0].attempts.length, 2);

  // Tampered relay claiming attempt 1 passed after a recorded attempt-1 failure throws conflict.
  const tamperedSections = path.join(dir, 'tampered.ndjson');
  const liveRelay = createLiveExecutionReportRelay(tamperedSections);
  liveRelay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(startSection)}`);
  liveRelay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(fileAttempt1)}`);
  const tamperedFileSection = {
    kind: 'file', runId: 'placed-1',
    result: {
      file: REPORT_FILE_A, ok: true, assertions: 3,
      attempts: [{attempt: 1, ok: true, assertions: 3, reasons: []}],
    },
  };
  assert.throws(
    () => liveRelay.onLine(
      `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(tamperedFileSection)}`,
    ),
    /EXECUTION_REPORT_CONFLICTING_DUPLICATE/u,
    'relay must reject attempt-1 prefix mutation',
  );

  // CI summary emitter writes summary on pass AND writes scrubbed failure details when retry recovered.
  const tapLog = path.join(dir, '.tap/test-results/test/a.test.js.attempt-1.tap');
  fs.mkdirSync(path.dirname(tapLog), {recursive: true});
  fs.writeFileSync(tapLog, 'not ok 1 - Bearer ghp_secret123456789012345678901234567890\n');
  const reportFile = path.join(dir, 'test-output/reports/execution-report.json');
  writeExecutionReport(reportFile, buildExecutionReport({
    candidate: {sha: 'a'.repeat(40), tree: 'b'.repeat(40), clean: true, identity: null},
    producer: {kind: 'ci', id: 'run-1'},
    commands: [{label: 'cone', argv: ['node'], exitStatus: 0}],
    planned: [REPORT_FILE_A],
    runs: [{
      runId: 'run-1', complete: true,
      checkout: {head: 'a'.repeat(40), tree: 'b'.repeat(40), clean: true},
      planned: [REPORT_FILE_A],
      results: [{
        file: REPORT_FILE_A, ok: true, assertions: 3,
        attempts: [
          {...attempt1, firstFailureLine: 'ended by SIGTERM', outputFile: tapLog},
          attempt2,
        ],
      }],
      exitStatus: 0,
    }],
  }));
  const ghOut = path.join(dir, 'gh-output.txt');
  const ghSum = path.join(dir, 'gh-summary.md');
  const emitted = emitCiExecutionSummary({
    root: dir,
    env: {GITHUB_OUTPUT: ghOut, GITHUB_STEP_SUMMARY: ghSum},
  });
  assert.equal(emitted.summary.effectiveVerdict, 'passed-qualified');
  assert.equal(emitted.summary.anyAttemptFailed, true);
  assert.ok(emitted.detailsOut && fs.existsSync(emitted.detailsOut),
    'attempt failure details must be written even when retry recovered');
  const details = JSON.parse(fs.readFileSync(emitted.detailsOut, UTF8));
  assert.equal(details.entries.length, 1);
  assert.doesNotMatch(details.entries[0].firstAttempt.outputExcerpt, /ghp_secret/u);
  assert.match(details.entries[0].firstAttempt.outputExcerpt, /\[REDACTED\]/u);
  assert.match(fs.readFileSync(ghOut, UTF8), /any_attempt_failed=true/u);
});

test('2A: immutable historical v0.4.4/v0.4.5 receipts surface ownResult, inheritedFindings (4 and 3), effectiveVerdict, and historicalDetailIncomplete', () => {
  const repoRoot = process.cwd();
  const decodeAndVerify = (entry) => {
    const buf = Buffer.from(entry.base64, 'base64');
    const sha1 = createHash('sha1').update(`tag ${buf.length}\0`).update(buf).digest('hex');
    assert.equal(sha1, entry.objectSha, 'embedded historical tag bytes must match Git SHA-1');
    const local = spawnGit(['cat-file', 'tag', entry.objectSha],
      {cwd: repoRoot, env: gitProcessEnvironment()});
    if (local.status === 0 && Buffer.isBuffer(local.stdout)) {
      assert.equal(local.stdout.equals(buf), true, 'local Git tag must match fixture verbatim');
    }
    return {objectSha: entry.objectSha, body: buf.toString(UTF8)};
  };

  const c044 = decodeAndVerify(HISTORICAL_RECEIPT_TAGS.V044_CORPUS);
  const r044 = decodeAndVerify(HISTORICAL_RECEIPT_TAGS.V044_RELEASE);
  const c045 = decodeAndVerify(HISTORICAL_RECEIPT_TAGS.V045_CORPUS);
  const r045 = decodeAndVerify(HISTORICAL_RECEIPT_TAGS.V045_RELEASE);

  const evalC044 = evaluateReceipt({
    proofId: PROOF.CORPUS_FULL,
    sha: '8a45f551df9518422959b4d3c7c38432b026c2b3',
    objectSha: c044.objectSha,
    objectType: 'tag',
    objectBody: c044.body,
  });
  assert.equal(evalC044.outcome, OUTCOME.PROVEN, evalC044.because);
  assert.equal(evalC044.verdict.ownPassedOnRetry, 4);
  assert.equal(evalC044.verdict.inheritedPassedOnRetry, 0);
  assert.equal(evalC044.verdict.effectiveVerdict, 'passed-qualified');
  assert.equal(evalC044.verdict.historicalDetailIncomplete, true);

  const r044Receipt = JSON.parse(r044.body.slice(r044.body.indexOf('\n\n') + 2));
  const v044Verdict = summarizeEffectiveReceiptVerdict(r044Receipt, [{
    proofId: PROOF.CORPUS_FULL,
    objectSha: c044.objectSha,
    subjectSha: evalC044.receipt.subjectSha,
    receipt: evalC044.receipt,
  }]);
  assert.equal(v044Verdict.ownPassedOnRetry, 0);
  assert.equal(v044Verdict.inheritedPassedOnRetry, 4);
  assert.equal(v044Verdict.effectiveVerdict, 'passed-qualified');
  assert.equal(v044Verdict.historicalDetailIncomplete, true);

  const evalC045 = evaluateReceipt({
    proofId: PROOF.CORPUS_FULL,
    sha: '9e176795ea91807c12f60d754b3c494dcbb94485',
    objectSha: c045.objectSha,
    objectType: 'tag',
    objectBody: c045.body,
  });
  assert.equal(evalC045.outcome, OUTCOME.PROVEN, evalC045.because);
  assert.equal(evalC045.verdict.ownPassedOnRetry, 3);
  assert.equal(evalC045.verdict.inheritedPassedOnRetry, 0);
  assert.equal(evalC045.verdict.effectiveVerdict, 'passed-qualified');
  assert.equal(evalC045.verdict.historicalDetailIncomplete, true);

  const r045Receipt = JSON.parse(r045.body.slice(r045.body.indexOf('\n\n') + 2));
  const v045Verdict = summarizeEffectiveReceiptVerdict(r045Receipt, [{
    proofId: PROOF.CORPUS_FULL,
    objectSha: c045.objectSha,
    subjectSha: evalC045.receipt.subjectSha,
    receipt: evalC045.receipt,
  }]);
  assert.equal(v045Verdict.ownPassedOnRetry, 0);
  assert.equal(v045Verdict.inheritedPassedOnRetry, 3);
  assert.equal(v045Verdict.effectiveVerdict, 'passed-qualified');
  assert.equal(v045Verdict.historicalDetailIncomplete, true);

  // Inconsistent citation target in a release tag fails closed.
  const tamperedR045 = r045.body.replace(c045.objectSha, 'f'.repeat(40));
  const evalTampered = evaluateReceipt({
    proofId: PROOF.RELEASE_FULL,
    sha: '9e176795ea91807c12f60d754b3c494dcbb94485',
    objectSha: r045.objectSha,
    objectType: 'tag',
    objectBody: tamperedR045,
    cwd: repoRoot,
    git: () => ({status: 1, stdout: '', stderr: 'not found'}),
  });
  assert.equal(evalTampered.outcome, OUTCOME.UNAVAILABLE);
});

test('2B: release acceptance validates all modes and refuses every omitted stage, child, digest, wrong tree, duplicate, or green wrapper', (t) => {
  const repo = makeRepo(t);
  // Record a qualified corpus receipt (1 infrastructure-interruption retry) first.
  const qualifiedCorpusReport = validExecutionReport(repo);
  qualifiedCorpusReport.runs[0].results[0] = {
    file: REPORT_FILE_A, ok: true, assertions: 3,
    attempts: [
      {
        attempt: 1, ok: false, assertions: 0,
        failureClass: FAILURE_CLASS.INFRASTRUCTURE_INTERRUPTION,
        reasons: ['ended by SIGTERM'],
      },
      {attempt: 2, ok: true, assertions: 3, reasons: []},
    ],
  };
  const corpus = recordProof({
    proofId: PROOF.CORPUS_FULL, sha: repo.sha, cwd: repo.source, report: qualifiedCorpusReport,
    completedAt: RECORDED_AT, now: NOW, producer: {kind: 'test-fixture', id: 'corpus'},
  });
  assert.equal(corpus.outcome, OUTCOME.PROVEN);
  assert.equal(corpus.receipt.outcome, 'passed-qualified');

  const validCitedReport = () => validReleaseExecutionReport({
    ...repo,
    mode: RELEASE_MODE_EXACT_CORPUS,
    reusedProofs: [{proofId: PROOF.CORPUS_FULL, objectSha: corpus.objectSha}],
  });

  // 1. Omit each required non-corpus stage separately.
  for (const label of [
    RELEASE_COMMAND_LABEL.STATIC,
    RELEASE_COMMAND_LABEL.MODELS,
    RELEASE_COMMAND_LABEL.CHART_SYNC,
    RELEASE_COMMAND_LABEL.HARDENING_TAIL,
  ]) {
    const broken = validCitedReport();
    broken.commands = broken.commands.filter((cmd) => cmd.label !== label);
    assertReleaseRefused(repo, broken, RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_MISSING);
  }

  // 2. Omit each release-tail child separately.
  for (const childId of [
    'focused-contracts',
    'owner-debt-report-inputs',
    'golden-capability-guard-scenarios',
  ]) {
    const broken = validCitedReport();
    const tail = broken.commands.find((cmd) => cmd.label === RELEASE_COMMAND_LABEL.HARDENING_TAIL);
    tail.children = tail.children.filter((child) => child.id !== childId);
    assertReleaseRefused(repo, broken, RELEASE_OBLIGATION_PROBLEM.TAIL_CHILD_MISSING);
  }

  // 3. Green outer wrapper with failed child.
  {
    const broken = validCitedReport();
    const tail = broken.commands.find((cmd) => cmd.label === RELEASE_COMMAND_LABEL.HARDENING_TAIL);
    tail.children[2].exitStatus = 1;
    assertReleaseRefused(repo, broken, RELEASE_OBLIGATION_PROBLEM.TAIL_CHILD_FAILED);
  }

  // 4. Missing or invalid artifact digest on a child.
  {
    const broken = validCitedReport();
    const tail = broken.commands.find((cmd) => cmd.label === RELEASE_COMMAND_LABEL.HARDENING_TAIL);
    tail.children[1].artifactDigest = 'not-a-sha256';
    assertReleaseRefused(
      repo, broken, RELEASE_OBLIGATION_PROBLEM.TAIL_CHILD_ARTIFACT_DIGEST_INVALID,
    );
  }

  // 5. Duplicate command entry and duplicate child entry.
  {
    const broken = validCitedReport();
    broken.commands.push({...broken.commands[0]});
    assertReleaseRefused(repo, broken, RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_DUPLICATE);
  }
  {
    const broken = validCitedReport();
    const tail = broken.commands.find((cmd) => cmd.label === RELEASE_COMMAND_LABEL.HARDENING_TAIL);
    tail.children.push({...tail.children[0]});
    assertReleaseRefused(repo, broken, RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_DUPLICATE);
  }

  // 6. Changed citation objectSha and wrong tree.
  {
    const broken = validCitedReport();
    broken.reusedProofs[0].objectSha = 'f'.repeat(40);
    assertReleaseRefused(repo, broken, EXECUTION_PROBLEM.REUSED_PROOF_UNPROVEN);
  }
  {
    const broken = validCitedReport();
    broken.candidate.tree = 'e'.repeat(40);
    assertReleaseRefused(repo, broken, EXECUTION_PROBLEM.CANDIDATE_TREE_MISMATCH);
  }

  // 7. Complete CI mode omits complete-ci-corpus command -> refused.
  {
    const broken = validReleaseExecutionReport({...repo, mode: RELEASE_MODE_FULL});
    broken.commands = broken.commands.filter((cmd) => cmd.label !== RELEASE_COMMAND_LABEL.CORPUS);
    assertReleaseRefused(repo, broken, RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_MISSING);
  }

  // 8. Truncated run in Complete CI mode -> refused.
  {
    const broken = validReleaseExecutionReport({...repo, mode: RELEASE_MODE_FULL});
    broken.runs[0].complete = false;
    assertReleaseRefused(repo, broken, EXECUTION_PROBLEM.RUN_TRUNCATED);
  }

  // 9. Valid cited-corpus release report mints v2 receipt AND inherits corpus qualification!
  const recorded = recordProof({
    proofId: PROOF.RELEASE_FULL, sha: repo.sha, cwd: repo.source, report: validCitedReport(),
    completedAt: RECORDED_AT, now: NOW, producer: {kind: 'test-fixture', id: 'release'},
  });
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  assert.equal(recorded.receipt.outcome, 'passed-qualified',
    'citing a qualified corpus must never convert it into a clean passed release receipt');
  assert.equal(recorded.receipt.execution.semanticsVersion, 2);
  assert.equal(recorded.receipt.execution.summary.passedOnRetry, 0);
  assert.equal(recorded.receipt.execution.summary.inheritedPassedOnRetry, 1);
  assert.equal(recorded.receipt.execution.inheritedQualification.length, 1);
  assert.equal(recorded.verdict.effectiveVerdict, 'passed-qualified');
  assert.equal(recorded.verdict.inheritedPassedOnRetry, 1);

  // 10. Mode 1 reuse via release-content-identity on a version-bump commit
  // preserves inherited findings.
  fs.writeFileSync(path.join(repo.source, 'package.json'),
    JSON.stringify({name: 'lagrange-server', version: '0.4.6'}, null, 2));
  git(repo.source, 'add', 'package.json');
  git(repo.source, 'commit', '--quiet', '-m', 'version bump');
  const releaseSha = git(repo.source, 'rev-parse', 'HEAD');
  const reused = resolveProof({proofId: PROOF.RELEASE_FULL, sha: releaseSha, cwd: repo.source});
  assert.equal(reused.outcome, OUTCOME.PROVEN, reused.because);
  assert.equal(reused.resolution, RESOLUTION.RELEASE_CONTENT_IDENTITY);
  assert.equal(reused.verdict.effectiveVerdict, 'passed-qualified');
  assert.equal(reused.verdict.inheritedPassedOnRetry, 1);
});

test('2B: missing release-hardening-tail manifest or golden-guard script fails closed', (t) => {
  const repo = makeRepo(t, {withTailManifest: false});
  const report = validReleaseExecutionReport({...repo, mode: RELEASE_MODE_FULL});
  assertReleaseRefused(repo, report, RELEASE_OBLIGATION_PROBLEM.TAIL_MANIFEST_UNREADABLE);

  // Manifest present, but golden-capability-guard script unreadable at SHA -> fail closed.
  const noGuardRepo = makeRepo(t, {withTailManifest: false});
  writeTinyReleaseTailManifest(noGuardRepo.source, TINY_RELEASE_TAIL_MANIFEST,
    {withGoldenGuard: false});
  git(noGuardRepo.source, 'add', '.');
  git(noGuardRepo.source, 'commit', '--quiet', '-m', 'manifest without golden guard script');
  const sha = git(noGuardRepo.source, 'rev-parse', 'HEAD');
  const tree = git(noGuardRepo.source, 'rev-parse', 'HEAD^{tree}');
  const brokenReport = validReleaseExecutionReport({...noGuardRepo, sha, tree,
    mode: RELEASE_MODE_FULL});
  assertReleaseRefused({...noGuardRepo, sha, tree}, brokenReport,
    RELEASE_OBLIGATION_PROBLEM.TAIL_MANIFEST_UNREADABLE);
});

test('2A/2C adversarial regressions: real runner->relay immutability, forged failureClass refusal, global retry cap, scope enforcement, and delta blocking', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step2-adversarial-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  // 1. Real run-test-files.js retry -> live placement relay + CI summary schema parity
  //    AND multi-file settled === results immutability (coveredThermalStop contract).
  const repo = makeRepo(t);
  const flakyTest = 'test/infra-flaky.test.js';
  const passTest = 'test/plain-pass.test.js';
  const marker = path.join(dir, 'flaky-marker.txt');
  fs.writeFileSync(path.join(repo.source, flakyTest), [
    'import fs from \'node:fs\';',
    `const m = ${JSON.stringify(marker)};`,
    'if (!fs.existsSync(m)) {',
    '  fs.writeFileSync(m, \'1\');',
    '  console.error(\'Bearer ghp_0123456789abcdef0123456789abcdef01234567\');',
    '  process.kill(process.pid, \'SIGTERM\');',
    '}',
    'import {test} from \'node:test\'; import assert from \'node:assert/strict\';',
    'test(\'recovers after SIGTERM\', () => assert.equal(1, 1));',
  ].join('\n'));
  fs.writeFileSync(path.join(repo.source, passTest), [
    'import {test} from \'node:test\'; import assert from \'node:assert/strict\';',
    'test(\'passes with small delay\', async () => {',
    '  await new Promise((r) => setTimeout(r, 25));',
    '  assert.equal(2, 2);',
    '});',
  ].join('\n'));
  git(repo.source, 'add', flakyTest, passTest);
  git(repo.source, 'commit', '--quiet', '-m', 'add real runner fixtures');

  const sectionsFile = path.join(repo.source, 'test-output/reports/execution-sections.ndjson');
  const childEnv = {
    ...process.env,
    [EXECUTION_SECTIONS_ENV]: sectionsFile,
    LAGRANGE_RETRY_FAILED_ONCE: '1',
  };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv[RETRY_LEDGER_ENV];
  const runResult = spawnSync(
    process.execPath,
    [path.resolve('scripts/run-test-files.js'), '--jobs=1', flakyTest, passTest],
    {cwd: repo.source, encoding: UTF8, env: childEnv},
  );
  assert.equal(runResult.status, 0, `${runResult.stdout}\n${runResult.stderr}`);

  const rawLines = fs.readFileSync(sectionsFile, UTF8).trim().split('\n');
  const relayTarget = path.join(dir, 'relayed-sections.ndjson');
  const relay = createLiveExecutionReportRelay(relayTarget);
  for (const line of rawLines) {
    assert.equal(relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${line}`), true);
  }
  const relayedRuns = readExecutionRuns(relayTarget);
  assert.equal(relayedRuns.length, 1);
  assert.equal(relayedRuns[0].complete, true);
  // Every settled entry must match END results deep-strictly (coveredThermalStop invariant).
  for (const ended of relayedRuns[0].results) {
    const settled = relayedRuns[0].settled.find((entry) => entry.file === ended.file);
    assert.equal(isDeepStrictEqual(settled, ended), true,
      `settled and END result diverged for ${ended.file}`);
  }

  // Real runner sections -> emitCiExecutionSummary must populate non-null diagnostics & redact secrets.
  const ciSummary = emitCiExecutionSummary({root: repo.source, sectionsPath: sectionsFile});
  assert.equal(ciSummary.summary.ownResult, 'passed-qualified');
  assert.equal(ciSummary.summary.passedOnRetry, 1);
  assert.ok(ciSummary.detailsOut && fs.existsSync(ciSummary.detailsOut));
  const ciDetails = JSON.parse(fs.readFileSync(ciSummary.detailsOut, UTF8));
  assert.equal(ciDetails.entries.length, 1);
  const firstFail = ciDetails.entries[0].firstAttempt;
  assert.equal(firstFail.signal, 'SIGTERM');
  assert.equal(firstFail.retryReason, 'infrastructure interruption without verdict');
  assert.ok(firstFail.outputFile?.includes('.attempt-1.tap'),
    `expected attempt-1 tap path, got ${firstFail.outputFile}`);
  assert.ok(firstFail.stderrExcerpt?.includes('[REDACTED]'),
    `expected scrubbed stderr excerpt, got ${firstFail.stderrExcerpt}`);
  assert.doesNotMatch(JSON.stringify(ciDetails), /ghp_0123456789/u);

  // Continued passing report -> emitCiExecutionSummary reports passed-qualified (not failed).
  const sha = git(repo.source, 'rev-parse', 'HEAD');
  const tree = git(repo.source, 'rev-parse', 'HEAD^{tree}');
  const continuedPath = path.join(dir, 'continued-report.json');
  writeExecutionReport(continuedPath, buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'cont-test'},
    commands: [
      {label: 'cone', argv: ['node'], exitStatus: 1, obligation: 'test-execution', runs: ['r1']},
      {label: 'continuation', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
        runs: ['r2']},
    ],
    planned: [flakyTest],
    runs: [
      {runId: 'r1', complete: true, checkout: {head: sha, tree, clean: true}, argv: [flakyTest],
        planned: [flakyTest], exitStatus: 1,
        results: [{file: flakyTest, ok: false, assertions: 0,
          attempts: [{attempt: 1, ok: false, assertions: 0, status: null, signal: 'SIGKILL',
            reasons: ['test process received SIGKILL']}]}]},
      {runId: 'r2', complete: true, checkout: {head: sha, tree, clean: true}, argv: [flakyTest],
        planned: [flakyTest], exitStatus: 0,
        results: [{file: flakyTest, ok: true, assertions: 2,
          attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}]}]},
    ],
    continuation: {files: [flakyTest], rounds: [{runs: ['r2'], trigger: 'automatic'}],
      of: 'e'.repeat(64)},
  }));
  const contSummary = emitCiExecutionSummary({root: dir, reportPath: continuedPath});
  assert.equal(contSummary.summary.ownResult, 'passed-qualified');
  assert.equal(contSummary.summary.failed, 0);
  assert.equal(contSummary.summary.passedOnRetry, 1);

  // 2. Forged failureClass: 'infrastructure_interruption' on safety assertion is refused end-to-end.
  const safetyFile = 'test/raft/quorum-safety.test.js';
  const forgedAttempt = {
    attempt: 1, ok: false, assertions: 5, status: 1, signal: null, timeout: null,
    failureClass: FAILURE_CLASS.INFRASTRUCTURE_INTERRUPTION,
    reasons: ['TAP assertions failed (observed test point)', 'test process exited 1'],
    firstFailureLine: 'not ok 1 - quorum linearizability violated',
  };
  assert.equal(classifyAttemptFailure(forgedAttempt), FAILURE_CLASS.ASSERTION_FAILURE);
  assert.equal(evaluateRetryEligibility(safetyFile, forgedAttempt).eligible, false);
  const forgedReport = buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'forged'},
    commands: [{label: 'corpus', argv: ['npm', 'run', 'test:all'], exitStatus: 0}],
    planned: [safetyFile],
    runs: [{
      runId: 'forged-1', complete: true, checkout: {head: sha, tree, clean: true},
      argv: [safetyFile], planned: [safetyFile], exitStatus: 0,
      results: [{file: safetyFile, ok: true, assertions: 5,
        attempts: [forgedAttempt, {attempt: 2, ok: true, assertions: 5, reasons: []}]}],
    }],
  });
  assert.throws(() => recordProof({
    proofId: PROOF.CORPUS_FULL, sha, cwd: repo.source, report: forgedReport,
    completedAt: RECORDED_AT, now: NOW, producer: {kind: 'test-fixture', id: 'forged'},
  }), (error) => (error.problems || []).some((entry) =>
    entry.code === EXECUTION_PROBLEM.RETRY_NOT_ADMISSIBLE));

  // 3. Clean status:1 runtime error (ECONNRESET), 0-assertion crash, and mid-run timeout
  //    on a durability test are NOT classified as retry-eligible infrastructure_interruption.
  assert.equal(evaluateRetryEligibility(safetyFile, {
    ok: false, assertions: 4, status: 1, signal: null, timeout: null,
    reasons: ['test process exited 1'], stderr: 'Error: read ECONNRESET at RaftPeer.send',
  }).eligible, false);
  assert.equal(evaluateRetryEligibility(safetyFile, {
    ok: false, assertions: 0, status: 1, signal: null, timeout: null,
    reasons: ['TAP parser rejected the stream', 'no assertions executed', 'test process exited 1'],
    stderr: 'Error: timed out waiting for quorum commit',
  }).eligible, false);
  assert.equal(evaluateRetryEligibility(safetyFile, {
    ok: false, assertions: 5, status: null, signal: 'SIGKILL',
    timeout: {budgetMs: 60000, elapsedMs: 60005},
    reasons: ['timed out after 60000ms', 'test process received SIGKILL'],
  }).eligible, false);

  // 4. Global 5-file retry cap enforced across separate runs/shards at admission.
  const sixFiles = Array.from({length: 6}, (_, index) => `test/shard-retry-${index}.test.js`);
  const sixShardReport = buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'placed', id: 'six-shards'},
    commands: [{label: 'corpus', argv: ['npm', 'run', 'test:all'], exitStatus: 0}],
    planned: sixFiles,
    runs: sixFiles.map((file, index) => ({
      runId: `shard-${index}`, complete: true, checkout: {head: sha, tree, clean: true},
      argv: [file], planned: [file], exitStatus: 0,
      results: [{file, ok: true, assertions: 2, attempts: [
        {attempt: 1, ok: false, assertions: 0, status: null, signal: 'SIGTERM',
          reasons: ['test process received SIGTERM']},
        {attempt: 2, ok: true, assertions: 2, reasons: []},
      ]}],
    })),
  });
  const capChecked = executionReportProblems(sixShardReport, {
    sha, tree, requiredFiles: sixFiles, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  });
  assert.ok(capChecked.problems.some((entry) =>
    entry.code === EXECUTION_PROBLEM.RETRY_BUDGET_EXCEEDED));

  // 5. Reviewed disposition scope must match failureClass (incomplete_cleanup never admits assertion_failure).
  assert.equal(evaluateRetryEligibility(REPORT_FILE_A, {
    ok: false, assertions: 1, status: 1, reasons: ['TAP assertions failed (observed test point)'],
  }, {
    dispositions: [{
      id: 'disp-wrong-scope', file: REPORT_FILE_A, scope: FAILURE_CLASS.INCOMPLETE_CLEANUP,
      owner: 'test-infra', reason: 'cleanup only', reviewedBy: 'reviewer',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }],
  }).eligible, false);

  // 6. Delta continuation refuses auto-retrying a blocking safety assertion failure.
  const priorSha = '1'.repeat(40);
  const priorTree = '2'.repeat(40);
  const deltaRedReport = buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'delta-block'},
    commands: [{label: 'delta-continuation', argv: ['node'], exitStatus: 1,
      obligation: 'test-execution', runs: ['d1']}],
    planned: [REPORT_FILE_A, safetyFile],
    runs: [
      {runId: 'p1', complete: true, checkout: {head: priorSha, tree: priorTree, clean: true},
        argv: [REPORT_FILE_A], planned: [REPORT_FILE_A], exitStatus: 0,
        results: [{file: REPORT_FILE_A, ok: true, assertions: 2,
          attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}]}]},
      {runId: 'd1', complete: true, checkout: {head: sha, tree, clean: true},
        argv: [safetyFile], planned: [safetyFile], exitStatus: 1,
        results: [{file: safetyFile, ok: false, assertions: 2,
          attempts: [{attempt: 1, ok: false, assertions: 2, status: 1,
            reasons: ['TAP assertions failed (observed test point)']}]}]},
    ],
    deltaContinuation: {
      fromSha: priorSha, fromTree: priorTree, of: 'd'.repeat(64),
      priorCommits: [{sha: priorSha, tree: priorTree}],
      changedPaths: ['src/raft/x.js'], invalidatedFiles: [safetyFile],
      executedFiles: [safetyFile],
      reusedFiles: [{file: REPORT_FILE_A, fromSha: priorSha, fromTree: priorTree,
        runId: 'p1', dependencyDigest: 'c'.repeat(64)}],
      rounds: [{runs: ['d1'], trigger: 'automatic'}],
    },
  });
  const deltaPlan = continuationPlan(deltaRedReport, {
    sha, tree, planned: [REPORT_FILE_A, safetyFile], allowDelta: true, root: repo.source,
  });
  assert.equal(deltaPlan.outcome, 'investigate');
  assert.deepEqual(deltaPlan.blocked, [safetyFile]);
});

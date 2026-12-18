// Falsifiers for the proof receipt's evidence binding
// (proof-receipt-bound-to-validated-execution). A passing durable receipt may
// only be minted from a validated execution report of the exact candidate:
// every test below hands recordProof one deliberately broken report and
// the receipt is refused with its typed problem and that no proof ref
// reached the remote. The positive case mints from a complete report; the
// consumption cases prove receipts missing execution evidence, carrying partial
// cone summaries, or failing corpus coverage fail closed.
//
// A file of its own, beside test/scripts/proof-authority-falsifiers.test.js:
// that file's bytes are bound by
// test/manifests/proof-authority-falsifiers.receipt.json.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  AUTOMATIC_RERUN_MAX_FILES, CONTINUATION_REFUSAL, RETRY_POLICY as POLICY,
  continuationPlan, executionReportProblems as reportProblems, readExecutionRuns,
} from '../../scripts/test-execution-report.js';
import {
  OUTCOME, PROOF, buildReceipt, buildTagBody, proofRef, recordProof, resolveProof,
  subjectCorpusFiles,
} from '../../scripts/proof-authority.js';
import {computeReleaseProofIdentity} from '../../scripts/release-proof-identity.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  FIRST_FAILURE, REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C, continuedExecutionReport,
  failedResult, passingResult, redExecutionReport, validExecutionReport,
  validReleaseExecutionReport, writeTinyReleaseTailManifest,
} from './execution-report-fixture.js';
import {
  RELEASE_MODE_EXACT_CORPUS, RELEASE_OBLIGATION_PROBLEM,
} from '../../scripts/release-proof-obligations.js';

const RECORDED_AT = '2026-11-02T12:00:00.000Z';
const NOW = Date.parse(RECORDED_AT);

const RUNNER = path.resolve('scripts/run-test-files.js');
const AUTHORITY = path.resolve('scripts/proof-authority.js');

function git(cwd, ...args) {
  return execGit(args, {cwd, encoding: 'utf8', env: gitProcessEnvironment()}).trim();
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-receipt-report-'));
  const source = path.join(root, 'source');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(source);
  git(source, 'init', '--quiet');
  git(source, 'config', 'user.name', 'Report Fixture');
  git(source, 'config', 'user.email', 'report@example.invalid');
  fs.writeFileSync(path.join(source, 'subject.txt'), 'subject\n');
  writeTinyReleaseTailManifest(source);
  git(source, 'add', '.');
  git(source, 'commit', '--quiet', '-m', 'subject');
  const sha = git(source, 'rev-parse', 'HEAD');
  const tree = git(source, 'rev-parse', 'HEAD^{tree}');
  git(root, 'init', '--bare', '--quiet', remote);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '--quiet', 'origin', 'HEAD:main');
  return {root, source, remote, sha, tree};
}

function remoteRef(source, proofId, sha) {
  return git(source, 'ls-remote', '--refs', 'origin', proofRef(proofId, sha));
}

function record(context, report, proofId = PROOF.CORPUS_FULL) {
  return recordProof({proofId, sha: context.sha, cwd: context.source, report,
    completedAt: RECORDED_AT, now: NOW, producer: {kind: 'test-fixture', id: 'recorder'}});
}

// The falsifier's assertion: refused, with exactly this typed problem among
// its reasons, and nothing on the remote.
function assertRefused(context, report, code, proofId = PROOF.CORPUS_FULL) {
  assert.throws(() => record(context, report, proofId), (error) => {
    const codes = (error.problems || []).map((entry) => entry.code);
    assert.ok(codes.includes(code), `expected ${code} among ${JSON.stringify(codes)}`);
    return true;
  }, `a ${code} report must be refused`);
  assert.equal(remoteRef(context.source, proofId, context.sha), '',
    'a refused report leaves no receipt on the remote');
}

function mutated(context, mutate) {
  const report = validExecutionReport(context);
  mutate(report);
  return report;
}

test('absent: no execution report mints no receipt', () => {
  const context = fixture();
  assertRefused(context, undefined, 'execution-report-absent');
});

test('partial: a report without its commands mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    delete report.commands;
  }), 'execution-report-partial');
});

test('schema: a report of another schema mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.schema = 'lagrange-test-execution-report/v0';
  }), 'execution-report-schema-mismatch');
});

test('not-clean: a report of a dirty candidate mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.candidate.clean = false;
  }), 'execution-report-candidate-not-clean');
});

test('run-failed: a runner that exited non-zero mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].exitStatus = 1;
  }), 'execution-report-run-failed');
});

test('sha-mismatch: a report of another commit mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.candidate.sha = 'c'.repeat(40);
  }), 'execution-report-candidate-sha-mismatch');
});

test('tree-mismatch: a report of another tree mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.candidate.tree = 'd'.repeat(40);
  }), 'execution-report-candidate-tree-mismatch');
});

test('identity-mismatch: a release report of another identity mints no receipt', () => {
  const context = fixture();
  const identity = computeReleaseProofIdentity(context.source);
  assertRefused(context, mutated(context, (report) => {
    report.candidate.identity = {algorithm: identity.algorithm, digest: 'e'.repeat(64)};
  }), 'execution-report-identity-mismatch', PROOF.RELEASE_FULL);
});

test('identity-unverifiable: a release proof recorded from a dirty checkout mints no receipt',
  () => {
    const context = fixture();
    const identity = computeReleaseProofIdentity(context.source);
    const report = validExecutionReport({...context,
      identity: {algorithm: identity.algorithm, digest: identity.digest}});
    fs.writeFileSync(path.join(context.source, 'subject.txt'), 'edited\n');
    assertRefused(context, report, 'execution-report-identity-mismatch', PROOF.RELEASE_FULL);
  });

test('run-other-checkout: a run in another checkout mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].checkout = {head: 'f'.repeat(40), tree: context.tree, clean: true};
  }), 'execution-report-run-other-checkout');
});

test('failed-command: a failed command mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.commands.push({label: 'static', argv: ['npm', 'run', 'test:static'], exitStatus: 1});
  }), 'execution-report-command-failed');
});

test('failed-file: a failed planned file mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].results[1] = {file: REPORT_FILE_B, ok: false, assertions: 2,
      attempts: [{attempt: 1, ok: false, assertions: 2, reasons: ['TAP assertions failed']}]};
  }), 'execution-report-planned-file-failed');
});

test('skipped-file: a planned file without a result mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].results.pop();
  }), 'execution-report-planned-file-not-executed');
});

test('omitted-required-file: a corpus file omitted from both planned and runs mints no receipt',
  async () => {
    const {executionReportProblems} = await import('../../scripts/test-execution-report.js');
    const context = fixture();
    const omitted = 'test/c.test.js';
    const checked = executionReportProblems(validExecutionReport(context), {
      sha: context.sha,
      tree: context.tree,
      requiredFiles: [REPORT_FILE_A, REPORT_FILE_B, omitted],
    });
    assert.deepEqual(checked.problems, [
      {code: 'execution-report-planned-file-not-executed', detail: omitted},
    ]);

    const unplannedOnly = mutated(context, (report) => {
      report.runs[0].planned = [...report.runs[0].planned, omitted];
      report.runs[0].results.push(passingResult(omitted));
    });
    assert.deepEqual(executionReportProblems(unplannedOnly, {
      sha: context.sha,
      tree: context.tree,
      requiredFiles: [REPORT_FILE_A, REPORT_FILE_B, omitted],
    }).problems, [
      {code: 'execution-report-planned-file-not-executed', detail: omitted},
    ]);

    for (const file of [REPORT_FILE_A, REPORT_FILE_B, omitted]) {
      const target = path.join(context.source, file);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, '// corpus test\n');
    }
    git(context.source, 'add', 'test');
    git(context.source, 'commit', '--quiet', '-m', 'corpus with three tests');
    const sha = git(context.source, 'rev-parse', 'HEAD');
    const tree = git(context.source, 'rev-parse', 'HEAD^{tree}');
    const subjectContext = {...context, sha, tree};
    assertRefused(subjectContext, validExecutionReport(subjectContext),
      'execution-report-planned-file-not-executed');
  });

test('subject-corpus-unreadable: plumbing failure reading subject tree or shard fails closed', () => {
  const context = fixture();
  const brokenLsTree = () => ({status: 128, stdout: '', stderr: 'fatal: not a tree object'});
  assert.deepEqual(subjectCorpusFiles({sha: context.sha, cwd: context.source, git: brokenLsTree}), {
    ok: false,
    reason: 'subject-corpus-unreadable',
    files: [],
  });
  const brokenShardShow = (args) => args[0] === 'ls-tree' ?
    {status: 0, stdout: 'test/a.test.js\ntest/shards/convergence-probes.txt\n', stderr: ''} :
    {status: 128, stdout: '', stderr: 'fatal: bad blob'};
  assert.deepEqual(
    subjectCorpusFiles({sha: context.sha, cwd: context.source, git: brokenShardShow}),
    {ok: false, reason: 'subject-corpus-unreadable', files: []},
  );
  assert.throws(() => recordProof({
    proofId: PROOF.CORPUS_FULL,
    sha: context.sha,
    report: validExecutionReport(context),
    cwd: context.source,
    now: NOW,
    git: (args) => args[0] === 'ls-tree' ?
      {status: 128, stdout: '', stderr: 'fatal: unreadable tree'} :
      {status: 0, stdout: `${context.tree}\n`, stderr: ''},
  }), (error) => {
    assert.equal(error?.code, 'proof-record-refused');
    assert.ok(error.problems.some((problem) =>
      problem.code === 'execution-report-planned-file-not-executed' &&
      problem.detail === 'subject-corpus-unreadable'));
    return true;
  });
});

test('zero-assertion: a pass with no assertions mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].results[0] = passingResult(REPORT_FILE_A, 0);
  }), 'execution-report-zero-assertion-pass');
});

test('truncated: a run that started and never ended mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs.push({runId: 'run-2', complete: false, checkout: report.runs[0].checkout,
      argv: ['test/c.test.js'], planned: ['test/c.test.js']});
  }), 'execution-report-run-truncated');
});

test('passed-on-retry: an interrupted file green on retry mints a qualified receipt, while a failed assertion stays blocking', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].results[0] = {file: REPORT_FILE_A, ok: true, assertions: 3, attempts: [
      {attempt: 1, ok: false, assertions: 3, reasons: ['TAP assertions failed']},
      {attempt: 2, ok: true, assertions: 3, reasons: []}]};
  }), 'execution-report-retry-not-admissible');
  const recorded = record(context, mutated(context, (report) => {
    report.runs[0].results[0] = {file: REPORT_FILE_A, ok: true, assertions: 3, attempts: [
      {attempt: 1, ok: false, assertions: 0, failureClass: 'infrastructure_interruption',
        reasons: ['ended by SIGTERM']},
      {attempt: 2, ok: true, assertions: 3, reasons: []}]};
  }));
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  assert.equal(recorded.receipt.outcome, 'passed-qualified',
    'a retried pass is carried as passed-qualified, never disguised as clean passed');
  assert.equal(recorded.receipt.execution.summary.passedOnRetry, 1);
  assert.equal(recorded.receipt.execution.qualification.length, 1);
  assert.equal(recorded.receipt.execution.qualification[0].attempts[0].ok, false,
    'the qualification retains attempt 1 failure evidence');
  const resolved = resolveProof({proofId: PROOF.CORPUS_FULL, sha: context.sha,
    cwd: context.source});
  assert.equal(resolved.outcome, OUTCOME.PROVEN,
    'a qualified corpus receipt resolves as proven under ADMIT_QUALIFIED');
});

test('reused-proof: a cited proof the store does not hold mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.planned = [];
    report.runs = [];
    report.reusedProofs = [{proofId: PROOF.CORPUS_FULL, objectSha: 'a'.repeat(40)}];
  }), 'execution-report-reused-proof-unproven', PROOF.RELEASE_FULL);
});

test('qualified: strict REFUSE policy still rejects passed-on-retry and tampered qualified receipts fail closed', async () => {
  const {RETRY_POLICY, executionReportProblems} =
    await import('../../scripts/test-execution-report.js');
  const context = fixture();
  const report = mutated(context, (draft) => {
    draft.runs[0].results[0] = {file: REPORT_FILE_A, ok: true, assertions: 3, attempts: [
      {attempt: 1, ok: false, assertions: 0, failureClass: 'infrastructure_interruption',
        reasons: ['ended by SIGTERM']},
      {attempt: 2, ok: true, assertions: 3, reasons: []}]};
  });
  const refused = executionReportProblems(report, {sha: context.sha, tree: context.tree,
    retryPolicy: RETRY_POLICY.REFUSE});
  assert.ok(refused.problems.some((entry) => entry.code === 'execution-report-passed-on-retry'),
    'explicit RETRY_POLICY.REFUSE callers still reject retried passes');
  const admitted = executionReportProblems(report, {sha: context.sha, tree: context.tree,
    retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED});
  assert.deepEqual(admitted.problems, []);
  assert.equal(admitted.qualification.length, 1);
  assert.equal(admitted.qualification[0].attempts[0].ok, false,
    'the qualification keeps the first failure');
  const receipt = buildReceipt({proofId: PROOF.CORPUS_FULL, sha: context.sha,
    completedAt: RECORDED_AT, execution: {summary: admitted.summary,
      qualification: admitted.qualification}});
  assert.notEqual(receipt.outcome, 'passed', 'a qualified receipt is never a clean pass');
  assert.equal(receipt.execution.qualification.length, 1);
  // A tampered receipt claiming outcome='passed' despite passedOnRetry > 0 fails closed.
  const disguised = {...receipt, outcome: 'passed'};
  const tagBody = buildTagBody({
    proofId: PROOF.CORPUS_FULL, sha: context.sha, receipt: disguised, now: NOW,
  });
  const objectSha = execGit(['mktag'], {cwd: context.source, encoding: 'utf8',
    input: tagBody}).trim();
  git(context.source, 'update-ref', 'refs/tmp/qualified', objectSha);
  git(context.source, 'push', '--quiet', 'origin',
    `refs/tmp/qualified:${proofRef(PROOF.CORPUS_FULL, context.sha)}`);
  const resolved = resolveProof({proofId: PROOF.CORPUS_FULL, sha: context.sha,
    cwd: context.source});
  assert.notEqual(resolved.outcome, OUTCOME.PROVEN);
});

test('positive: a complete report of the exact candidate mints a receipt bound to it', () => {
  const context = fixture();
  const identity = computeReleaseProofIdentity(context.source);
  const report = validReleaseExecutionReport({...context,
    identity: {algorithm: identity.algorithm, digest: identity.digest}});
  const recorded = record(context, report, PROOF.RELEASE_FULL);
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  assert.equal(recorded.receipt.outcome, 'passed');
  assert.equal(recorded.receipt.execution.summary.executed, 2);
  assert.equal(recorded.receipt.execution.summary.assertions, 6);
  assert.equal(recorded.receipt.execution.producer.id, 'release-report-run');
  assert.match(recorded.receipt.execution.reportDigest, /^[0-9a-f]{64}$/u);
  assert.notEqual(remoteRef(context.source, PROOF.RELEASE_FULL, context.sha), '');
});

function plantReceipt(context, proofId, receipt) {
  const objectSha = execGit(['mktag'], {cwd: context.source, encoding: 'utf8',
    input: buildTagBody({proofId, sha: context.sha, receipt, now: NOW})}).trim();
  git(context.source, 'update-ref', 'refs/tmp/planted', objectSha);
  git(context.source, 'push', '--quiet', 'origin',
    `refs/tmp/planted:${proofRef(proofId, context.sha)}`);
  git(context.source, 'update-ref', '-d', 'refs/tmp/planted');
  return objectSha;
}

function validExecutionPayload(context, overrides = {}) {
  const report = validExecutionReport(context);
  return {
    reportDigest: createHash('sha256').update(JSON.stringify(report)).digest('hex'),
    producer: {...report.producer},
    summary: {
      planned: 2,
      executed: 2,
      assertions: 6,
      runs: 1,
      commands: [{label: 'corpus', exitStatus: 0}],
      reusedProofs: [],
      passedOnRetry: 0,
    },
    ...overrides,
  };
}

test('check rejects receipts missing execution, reportDigest, producer, or carrying 312-file cone summaries', () => {
  const baseProducer = {kind: 'test-fixture', id: 'legacy-run'};
  for (const [label, overridesOf, expectedPattern] of [
    ['missing execution', () => ({execution: undefined}), /receipt execution is missing/u],
    ['missing reportDigest', (ctx) => ({execution: validExecutionPayload(ctx, {reportDigest: undefined})}),
      /reportDigest/u],
    ['missing execution.producer', (ctx) => ({execution: validExecutionPayload(ctx, {producer: undefined})}),
      /producer identity/u],
    ['missing receipt.producer', () => ({producer: undefined}), /receipt producer is missing/u],
    ['partial 312-file changed-cone summary', () => ({
      execution: {summary: {files: 312, pass: 312, fail: 0, assertions: 15577}, qualification: []},
    }), /reportDigest.*producer identity.*execution totals.*passing commands.*reusedProofs/u],
  ]) {
    const context = fixture();
    const receiptOverrides = overridesOf(context);
    const baseReceipt = {
      schema: 'lagrange-proof-receipt/v1',
      proofId: PROOF.CORPUS_FULL,
      subjectSha: context.sha,
      outcome: 'passed',
      reuse: 'immutable-sha',
      completedAt: RECORDED_AT,
      producer: baseProducer,
      execution: validExecutionPayload(context),
      ...receiptOverrides,
    };
    if (receiptOverrides.execution === undefined) delete baseReceipt.execution;
    if (receiptOverrides.producer === undefined) delete baseReceipt.producer;
    plantReceipt(context, PROOF.CORPUS_FULL, baseReceipt);
    const resolved = resolveProof({
      proofId: PROOF.CORPUS_FULL, sha: context.sha, cwd: context.source,
    });
    assert.equal(resolved.outcome, OUTCOME.UNAVAILABLE, `${label} must fail closed`);
    assert.match(resolved.because, expectedPattern, label);
    assert.throws(() => record(context, validExecutionReport(context)), /proof store unavailable/u,
      `${label} must not be silently replaced`);
  }

  // CLI `check` also rejects a partial 312-file cone receipt with exit code 2 (UNAVAILABLE).
  const cliContext = fixture();
  const coneReceipt = buildReceipt({
    proofId: PROOF.CORPUS_FULL, sha: cliContext.sha, completedAt: RECORDED_AT,
    producer: baseProducer,
    execution: {summary: {files: 312, pass: 312, fail: 0, assertions: 15577}, qualification: []},
  });
  plantReceipt(cliContext, PROOF.CORPUS_FULL, coneReceipt);
  const cliResult = spawnSync(process.execPath,
    [AUTHORITY, 'check', PROOF.CORPUS_FULL, cliContext.sha, '--json'],
    {cwd: cliContext.source, encoding: 'utf8', env: gitProcessEnvironment()});
  assert.equal(cliResult.status, 2);
  const parsedCli = JSON.parse(cliResult.stdout);
  assert.equal(parsedCli.outcome, OUTCOME.UNAVAILABLE);
});

test('check rejects receipts whose execution summary does not cover subjectCorpusFiles', () => {
  const context = fixture();
  for (const file of [REPORT_FILE_A, REPORT_FILE_B, 'test/c.test.js']) {
    const target = path.join(context.source, file);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, '// corpus test\n');
  }
  git(context.source, 'add', 'test');
  git(context.source, 'commit', '--quiet', '-m', 'three corpus tests');
  git(context.source, 'push', '--quiet', 'origin', 'HEAD:main');
  const sha = git(context.source, 'rev-parse', 'HEAD');
  const tree = git(context.source, 'rev-parse', 'HEAD^{tree}');
  const subjectContext = {...context, sha, tree};
  const receipt = buildReceipt({
    proofId: PROOF.CORPUS_FULL, sha, completedAt: RECORDED_AT,
    producer: {kind: 'test-fixture', id: 'cone-run'},
    execution: validExecutionPayload(subjectContext),
  });
  plantReceipt(subjectContext, PROOF.CORPUS_FULL, receipt);
  const resolved = resolveProof({proofId: PROOF.CORPUS_FULL, sha, cwd: subjectContext.source});
  assert.equal(resolved.outcome, OUTCOME.UNAVAILABLE);
  assert.match(resolved.because, /does not cover the subject corpus/u);
});

test('cli: record without --report is refused with its typed problem', () => {
  const context = fixture();
  const result = spawnSync(process.execPath,
    [AUTHORITY, 'record', PROOF.CORPUS_FULL, context.sha],
    {cwd: context.source, encoding: 'utf8', env: gitProcessEnvironment()});
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /execution-report-absent/u);
  assert.equal(remoteRef(context.source, PROOF.CORPUS_FULL, context.sha), '');
});

test('cli: an unparsable report file is malformed, not absent', () => {
  const context = fixture();
  const reportFile = path.join(context.root, 'broken-report.json');
  fs.writeFileSync(reportFile, '{"schema": "lagrange-test-execution-report/v1", "cand');
  const result = spawnSync(process.execPath,
    [AUTHORITY, 'record', PROOF.CORPUS_FULL, context.sha, '--report', reportFile],
    {cwd: context.source, encoding: 'utf8', env: gitProcessEnvironment()});
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /execution-report-malformed/u);
  assert.equal(remoteRef(context.source, PROOF.CORPUS_FULL, context.sha), '');
});

test('malformed: a report that is no object mints no receipt', () => {
  const context = fixture();
  assertRefused(context, ['not', 'a', 'report'], 'execution-report-malformed');
});

test('empty-plan: a report planning nothing and citing nothing mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.planned = [];
    report.runs = [];
  }), 'execution-report-partial');
});

test('started-not-planned: a file a run started is owed a result too', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].planned = [...report.runs[0].planned, 'test/c.test.js'];
  }), 'execution-report-planned-file-not-executed');
});

test('not-citable: a contract cites only the proofs its seal names', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.planned = [];
    report.runs = [];
    report.reusedProofs = [{proofId: PROOF.RELEASE_FULL, objectSha: 'a'.repeat(40)}];
  }), 'execution-report-reused-proof-not-citable', PROOF.RELEASE_FULL);
  assertRefused(context, mutated(context, (report) => {
    report.reusedProofs = [{proofId: PROOF.CORPUS_FULL, objectSha: 'a'.repeat(40)}];
  }), 'execution-report-reused-proof-not-citable');
});

test('cited: a release report citing corpus still requires static, model, chart, and hardening proof', () => {
  const context = fixture();
  const corpus = record(context, validExecutionReport(context));
  const identity = computeReleaseProofIdentity(context.source);
  // Overly permissive legacy report omitting release commands must be refused.
  assertRefused(context, mutated(context, (report) => {
    report.candidate.identity = {algorithm: identity.algorithm, digest: identity.digest};
    report.planned = [];
    report.runs = [];
    report.reusedProofs = [{proofId: PROOF.CORPUS_FULL, objectSha: corpus.objectSha}];
  }), RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_MISSING, PROOF.RELEASE_FULL);
  // Valid cited-corpus report with empty local corpus plan AND all non-corpus commands mints.
  const recorded = record(context, validReleaseExecutionReport({
    ...context,
    identity: {algorithm: identity.algorithm, digest: identity.digest},
    mode: RELEASE_MODE_EXACT_CORPUS,
    reusedProofs: [{proofId: PROOF.CORPUS_FULL, objectSha: corpus.objectSha}],
  }), PROOF.RELEASE_FULL);
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  assert.deepEqual(recorded.receipt.execution.summary.reusedProofs,
    [{proofId: PROOF.CORPUS_FULL, objectSha: corpus.objectSha}]);
});

// One file in two complete runs of the same report (the release proof's
// corpus, then its hardening tail): the verdict is the worst of every run, in
// whichever order the runs appear. A last-wins or first-wins merge lets the
// clean run erase the other's evidence.
const RETRIED_PASS = {file: REPORT_FILE_A, ok: true, assertions: 3, attempts: [
  {attempt: 1, ok: false, assertions: 0, failureClass: 'infrastructure_interruption',
    reasons: ['ended by SIGTERM']},
  {attempt: 2, ok: true, assertions: 3, reasons: []}]};
const FAILED = {file: REPORT_FILE_A, ok: false, assertions: 3,
  attempts: [{attempt: 1, ok: false, assertions: 3, reasons: ['TAP assertions failed']}]};

function twoRuns(context, first, second) {
  return mutated(context, (report) => {
    const run = report.runs[0];
    report.runs = [
      {...run, runId: 'run-1', results: [first, passingResult(REPORT_FILE_B)]},
      {...run, runId: 'run-2', argv: [REPORT_FILE_A], planned: [REPORT_FILE_A],
        results: [second]},
    ];
  });
}

for (const [label, odd, code] of [
  ['a failure', FAILED, 'execution-report-planned-file-failed'],
  ['a zero-assertion pass', passingResult(REPORT_FILE_A, 0),
    'execution-report-zero-assertion-pass'],
]) {
  test(`two-runs: ${label} in either run is never erased by a clean one`, () => {
    const context = fixture();
    assertRefused(context, twoRuns(context, odd, passingResult(REPORT_FILE_A)), code);
    assertRefused(context, twoRuns(context, passingResult(REPORT_FILE_A), odd), code);
  });
}

test('two-runs: a retry pass in either run stays qualified and is never erased by a clean one', () => {
  for (const [first, second] of [
    [RETRIED_PASS, passingResult(REPORT_FILE_A)],
    [passingResult(REPORT_FILE_A), RETRIED_PASS],
  ]) {
    const context = fixture();
    const recorded = record(context, twoRuns(context, first, second));
    assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
    assert.equal(recorded.receipt.outcome, 'passed-qualified');
    assert.equal(recorded.receipt.execution.summary.passedOnRetry, 1);
    assert.equal(recorded.receipt.execution.qualification.length, 1);
  }
});

test('two-runs: a file clean in both runs still mints its receipt', () => {
  const context = fixture();
  const recorded = record(context,
    twoRuns(context, passingResult(REPORT_FILE_A), passingResult(REPORT_FILE_A)));
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  assert.equal(recorded.receipt.outcome, 'passed');
});

// The runner side: a run whose environment names a sections file writes the
// start and end sections the report is assembled from, the retry included.
test('runner: sections carry the checkout, assertion counts and the retry record', () => {
  const context = fixture();
  const marker = path.join(context.root, 'first-attempt-done');
  fs.mkdirSync(path.join(context.source, 'test'), {recursive: true});
  fs.writeFileSync(path.join(context.source, REPORT_FILE_A),
    'import {test} from \'node:test\';\nimport assert from \'node:assert\';\n' +
    'test(\'a\', () => { assert.ok(true); });\n');
  fs.writeFileSync(path.join(context.source, REPORT_FILE_B),
    'import {test} from \'node:test\';\nimport assert from \'node:assert\';\n' +
    'import fs from \'node:fs\';\n' +
    `const marker = ${JSON.stringify(marker)};\n` +
    'test(\'b\', () => { const first = !fs.existsSync(marker); ' +
    'fs.writeFileSync(marker, \'x\'); if (first) process.kill(process.pid, \'SIGTERM\'); ' +
    'assert.ok(!first); });\n');
  git(context.source, 'add', 'test');
  git(context.source, 'commit', '--quiet', '-m', 'tests');
  const head = git(context.source, 'rev-parse', 'HEAD');
  const sections = path.join(context.root, 'sections.ndjson');
  const env = {...gitProcessEnvironment(), LAGRANGE_EXECUTION_REPORT: sections,
    LAGRANGE_RETRY_FAILED_ONCE: '1'};
  delete env.NODE_TEST_CONTEXT;
  delete env.LAGRANGE_RETRY_LEDGER_FILE;
  const result = spawnSync(process.execPath, [RUNNER, REPORT_FILE_A, REPORT_FILE_B],
    {cwd: context.source, encoding: 'utf8', env});
  assert.equal(result.status, 0, 'the retry passed, so the runner exits green');
  const lines = fs.readFileSync(sections, 'utf8').trim().split('\n').map((line) =>
    JSON.parse(line));
  // Finding 3: each first attempt writes a `file` section, and each in-run
  // retry appends a `file` section carrying both attempts before `end`.
  assert.deepEqual(lines.map((line) => line.kind), ['start', 'file', 'file', 'file', 'end'],
    'every first attempt and every in-run retry settles into its own file section');
  assert.equal(lines[0].envelope.node, process.version, 'the run records its environment');
  assert.equal(lines[0].checkout.head, head);
  assert.equal(lines[0].checkout.clean, true);
  assert.deepEqual(lines[0].planned, [REPORT_FILE_A, REPORT_FILE_B]);
  const truncated = path.join(context.root, 'truncated-sections.ndjson');
  fs.writeFileSync(truncated, `${lines.slice(0, -1).map((line) => JSON.stringify(line)).join('\n')}\n`);
  const [cutShortRun] = readExecutionRuns(truncated);
  assert.equal(cutShortRun.complete, false);
  assert.equal(cutShortRun.settled.length, 2, 'retry file section upserts without duplication');
  const cutShortB = cutShortRun.settled.find((entry) => entry.file === REPORT_FILE_B);
  assert.deepEqual(cutShortB.attempts.map((attempt) => attempt.ok), [false, true],
    'a kill after retry still preserves both attempts');
  const end = lines[lines.length - 1];
  const byFile = new Map(end.results.map((entry) => [entry.file, entry]));
  assert.equal(byFile.get(REPORT_FILE_A).attempts.length, 1);
  assert.ok(byFile.get(REPORT_FILE_A).assertions > 0);
  const retried = byFile.get(REPORT_FILE_B);
  assert.deepEqual(retried.attempts.map((attempt) => attempt.ok), [false, true],
    'the first failure is kept beside the retry pass');
  assert.equal(end.exitStatus, 0);
});

// A runner a test spawns is that test's fixture, never part of the proof run
// that reports it: the corpus holds tests that drive the runner over
// deliberately failing files in throwaway repositories. Were the sections
// file inherited, every real whole-corpus report would carry those runs.
test('runner: a test file never inherits the sections file its run reports to', () => {
  const context = fixture();
  fs.mkdirSync(path.join(context.source, 'test'), {recursive: true});
  const nested = path.join(context.root, 'nested.test.js');
  fs.writeFileSync(nested, 'import {test} from \'node:test\';\n' +
    'test(\'nested\', () => { throw new Error(\'a fixture failure\'); });\n');
  fs.writeFileSync(path.join(context.source, REPORT_FILE_A),
    'import {test} from \'node:test\';\nimport assert from \'node:assert\';\n' +
    'import {spawnSync} from \'node:child_process\';\n' +
    `const runner = ${JSON.stringify(RUNNER)};\n` +
    `const nested = ${JSON.stringify(nested)};\n` +
    'test(\'a\', () => {\n' +
    '  const env = {...process.env};\n' +
    '  delete env.NODE_TEST_CONTEXT;\n' +
    `  const run = spawnSync(process.execPath, [runner, nested], {cwd: ${
      JSON.stringify(context.root)}, env, encoding: 'utf8'});\n` +
    '  assert.notEqual(run.status, 0, \'the nested fixture run is red\');\n' +
    '});\n');
  git(context.source, 'add', 'test');
  git(context.source, 'commit', '--quiet', '-m', 'tests');
  const sections = path.join(context.root, 'sections.ndjson');
  const env = {...gitProcessEnvironment(), LAGRANGE_EXECUTION_REPORT: sections};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [RUNNER, REPORT_FILE_A],
    {cwd: context.source, encoding: 'utf8', env});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = fs.readFileSync(sections, 'utf8').trim().split('\n').map((line) =>
    JSON.parse(line));
  assert.deepEqual(lines.map((line) => [line.kind, line.planned ?? line.results?.length]),
    [['start', [REPORT_FILE_A]], ['file', undefined], ['end', 1]],
    'only the proof run itself reports; the run its test spawned does not');
});

test('runner: a test file never inherits the retry ledger its run reports to', () => {
  const context = fixture();
  fs.mkdirSync(path.join(context.source, 'test'), {recursive: true});
  fs.writeFileSync(path.join(context.source, REPORT_FILE_A),
    'import {test} from \'node:test\';\nimport assert from \'node:assert\';\n' +
    'test(\'a\', () => {\n' +
    '  assert.equal(process.env.LAGRANGE_RETRY_LEDGER_FILE, undefined,\n' +
    '    \'nested test must never inherit the outer runner retry ledger\');\n' +
    '});\n');
  git(context.source, 'add', 'test');
  git(context.source, 'commit', '--quiet', '-m', 'retry ledger isolation test');
  const ledger = path.join(context.root, 'outer-retry-ledger.json');
  const env = {...gitProcessEnvironment(), LAGRANGE_RETRY_LEDGER_FILE: ledger};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [RUNNER, REPORT_FILE_A],
    {cwd: context.source, encoding: 'utf8', env});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.existsSync(ledger), false);
});

test('trusted-producer-and-retry-qualification: refuses zero-assertion, truncated, missing-producer and failed-retry runs while admitting qualified-retry and clean execution', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    delete report.producer;
  }), 'execution-report-partial');
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].results[0].assertions = 0;
  }), 'execution-report-zero-assertion-pass');
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].complete = false;
  }), 'execution-report-run-truncated');
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].results[0] = {
      file: REPORT_FILE_A, ok: false, assertions: 0,
      attempts: [
        {attempt: 1, ok: false, assertions: 0, reasons: ['failed']},
        {attempt: 2, ok: false, assertions: 0, reasons: ['failed again']},
      ],
    };
  }), 'execution-report-planned-file-failed');
  const retryContext = fixture();
  const qualified = record(retryContext, mutated(retryContext, (report) => {
    report.runs[0].results[0].attempts = [
      {attempt: 1, ok: false, assertions: 0, failureClass: 'infrastructure_interruption',
        reasons: ['ended by SIGTERM']},
      {attempt: 2, ok: true, assertions: 2, reasons: []},
    ];
  }));
  assert.equal(qualified.outcome, OUTCOME.PROVEN, qualified.because);
  assert.equal(qualified.receipt.outcome, 'passed-qualified');
  assert.equal(qualified.receipt.execution.qualification.length, 1);
  const admitted = record(context, validExecutionReport(context));
  assert.equal(admitted.outcome, OUTCOME.PROVEN, admitted.because);
  assert.equal(admitted.receipt.outcome, 'passed');
});

test('continuation: a red report composed with the quiet re-run of its failed file mints a qualified receipt', () => {
  const context = fixture();
  const prior = redExecutionReport(context);
  const composed = continuedExecutionReport(prior);
  const undeclared = JSON.parse(JSON.stringify(composed));
  delete undeclared.continuation;
  const refusedCodes = (report) => reportProblems(report, {sha: context.sha,
    tree: context.tree, retryPolicy: POLICY.ADMIT_QUALIFIED}).problems
    .map((entry) => entry.code).sort();
  assert.deepEqual(refusedCodes(undeclared), ['execution-report-command-failed',
    'execution-report-planned-file-failed', 'execution-report-run-failed'],
  'without a declared continuation the composed report stays refused');
  assert.deepEqual(refusedCodes(composed), [], 'the declared continuation is admitted');
  const recorded = record(context, composed);
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  assert.equal(recorded.receipt.outcome, 'passed-qualified');
  const [entry, ...others] = recorded.receipt.execution.qualification;
  assert.deepEqual(others, [], 'only the continued file is a finding');
  assert.equal(entry.file, REPORT_FILE_B);
  assert.equal(entry.clearedBy, 'continuation');
  assert.deepEqual(entry.attempts.map((attempt) => attempt.ok), [false, true],
    'every attempt of the cleared file is kept, prior failures first');
  assert.deepEqual(entry.attempts[0].reasons, [FIRST_FAILURE]);
});

test('continuation: clean, retry-qualified, incomplete and unresolved executions are four different outcomes', () => {
  const cleanContext = fixture();
  const clean = record(cleanContext, validExecutionReport(cleanContext));
  assert.equal(clean.receipt.outcome, 'passed');
  assert.equal(clean.receipt.execution.qualification, undefined, 'a clean pass carries no finding');
  const context = fixture();
  const qualified = record(context, continuedExecutionReport(redExecutionReport(context)));
  assert.equal(qualified.receipt.outcome, 'passed-qualified');
  assert.deepEqual(qualified.receipt.execution.qualification.map((entry) => entry.clearedBy),
    ['continuation']);
  const incompleteContext = fixture();
  const incomplete = redExecutionReport({...incompleteContext, red: []});
  incomplete.runs[0].complete = false;
  delete incomplete.runs[0].results;
  assertRefused(incompleteContext, incomplete, 'execution-report-run-truncated');
  const unresolvedContext = fixture();
  assertRefused(unresolvedContext, redExecutionReport(unresolvedContext),
    'execution-report-planned-file-failed');
});

const REFUSED = 'execution-report-continuation-refused';
const SUBJECT = Object.freeze({sha: 'a'.repeat(40), tree: 'b'.repeat(40)});
const OWNER_BOUND = 5;
const MANY_FILES = Array.from({length: OWNER_BOUND + 1},
  (_, index) => `test/many-${index}.test.js`);

function admission(report, options = {}) {
  return reportProblems(report, {...SUBJECT, retryPolicy: POLICY.ADMIT_QUALIFIED, ...options});
}

function codesOf(report, options = {}) {
  return admission(report, options).problems.map((entry) => entry.code);
}

function continued(mutate, options) {
  const report = JSON.parse(JSON.stringify(
    continuedExecutionReport(redExecutionReport(SUBJECT), options)));
  mutate(report);
  return report;
}

const CONTINUATION_REFUSALS = Object.freeze([
  ['a green file listed in the continued set', (report) => {
    report.continuation.files.push(REPORT_FILE_A);
    report.runs[1].planned.push(REPORT_FILE_A);
    report.runs[1].results.push(passingResult(REPORT_FILE_A));
  }, REFUSED],
  ['a red file missing from the continued set (set too small)', (report) => {
    report.runs[0].results[2] = failedResult(REPORT_FILE_C);
  }, REFUSED],
  ['a continuation run that is red', (report) => {
    report.runs[1].exitStatus = 1;
    report.runs[1].results[0] = failedResult(REPORT_FILE_B);
  }, 'execution-report-run-failed'],
  ['a continuation run in another checkout', (report) => {
    report.runs[1].checkout = {head: 'c'.repeat(40), tree: SUBJECT.tree, clean: true};
  }, 'execution-report-run-other-checkout'],
  ['a continuation run that never ended', (report) => {
    report.runs[1].complete = false;
  }, 'execution-report-run-truncated'],
  ['a truncated prior run', (report) => {
    report.runs.unshift({runId: 'run-0', complete: false, checkout: report.runs[0].checkout,
      argv: [REPORT_FILE_C], planned: [REPORT_FILE_C]});
  }, 'execution-report-run-truncated'],
  ['a continuation run that ran a file outside the set', (report) => {
    report.runs[1].planned.push(REPORT_FILE_C);
  }, REFUSED],
  ['a continued file the continuation did not pass', (report) => {
    report.runs[1].results = [];
  }, REFUSED],
  ['a continuation that is no object', (report) => {
    report.continuation = 'continuation';
  }, REFUSED],
  ['a continuation naming no rounds', (report) => {
    report.continuation.rounds = [];
  }, REFUSED],
  ['a failed test execution naming no run that accounts for it', (report) => {
    delete report.commands[0].runs;
  }, 'execution-report-command-failed'],
  ['a failed test execution whose named runs failed nothing', (report) => {
    report.commands[0].runs = ['run-2'];
  }, 'execution-report-command-failed'],
  ['a failed command naming no obligation', (report) => {
    delete report.commands[0].obligation;
  }, 'execution-report-command-failed'],
  ['a failed non-test obligation no later execution of it passed', (report) => {
    report.commands.push({label: 'gate', argv: [], exitStatus: 1,
      obligation: 'checkout-integrity'});
  }, 'execution-report-command-failed'],
  ['a failed non-test obligation even when a later execution of it passed (Verif-3 Finding 1)',
    (report) => {
      report.commands.push(
        {label: 'gate', argv: [], exitStatus: 1, obligation: 'checkout-integrity'},
        {label: 'continuation', argv: [], exitStatus: 0, obligation: 'checkout-integrity'},
      );
    }, 'execution-report-command-failed'],
  ['a continuation round naming no runs', (report) => {
    report.continuation.rounds[0].runs = [];
  }, REFUSED],
  ['an explicitly requested round without a reason', (report) => {
    report.continuation.rounds[0] = {runs: ['run-2'], trigger: 'explicit', reason: ' '};
  }, REFUSED],
  ['a round of no known trigger', (report) => {
    report.continuation.rounds[0].trigger = 'operator';
  }, REFUSED],
  ['a failed prior run that failed with no file verdict', (report) => {
    report.runs.unshift({runId: 'run-0', complete: true, checkout: report.runs[0].checkout,
      argv: [REPORT_FILE_C], planned: [REPORT_FILE_C], exitStatus: 1,
      results: [passingResult(REPORT_FILE_C)]});
  }, 'execution-report-run-failed'],
  ['an unrelated failed command', (report) => {
    report.commands.push({label: 'static', argv: ['npm', 'run', 'test:static'], exitStatus: 1});
  }, 'execution-report-command-failed'],
  ['a continuation command that failed', (report) => {
    report.commands.find((command) => command.label === 'continuation').exitStatus = 1;
  }, 'execution-report-command-failed'],
  ['a cleared file that counted no assertions', (report) => {
    report.runs[1].results[0].assertions = 0;
  }, 'execution-report-zero-assertion-pass'],
  ['a report of another tree', (report) => {
    report.candidate.tree = 'd'.repeat(40);
  }, 'execution-report-candidate-tree-mismatch'],
]);

for (const [label, mutate, code] of CONTINUATION_REFUSALS) {
  test(`continuation refused: ${label}`, () => {
    const report = continued(mutate);
    assert.ok(codesOf(report).includes(code), `${code} among ${codesOf(report)}`);
    assert.notEqual(admission(report).problems.length, 0);
  });
}

test('continuation refused: a continuation run that exited non-zero is never forgiven, even over green results', () => {
  const report = continued((mutated) => {
    mutated.runs[1].exitStatus = 1;
  });
  assert.ok(admission(report).problems.some((entry) =>
    entry.code === 'execution-report-run-failed' && entry.detail.includes('run-2')));
});

test('continuation refused: the continuation never forgives its own failed command', () => {
  const report = continued((mutated) => {
    mutated.commands.find((command) => command.label === 'continuation').exitStatus = 1;
  });
  assert.ok(admission(report).problems.some((entry) =>
    entry.code === 'execution-report-command-failed' &&
    entry.detail.startsWith('continuation exited 1')));
});

test('a continuation of more files than the automatic bound is admitted: the count never invalidates results', () => {
  assert.equal(AUTOMATIC_RERUN_MAX_FILES, OWNER_BOUND, 'the runner and the authority share one bound');
  const prior = redExecutionReport({...SUBJECT, red: MANY_FILES, files: MANY_FILES});
  const report = continuedExecutionReport(prior, {files: MANY_FILES});
  assert.deepEqual(admission(report).problems, []);
  const qualification = admission(report).qualification.map((entry) => entry.file);
  assert.deepEqual(qualification, [...MANY_FILES].sort());
});

const SUBJECT_CHECKOUT = Object.freeze({head: SUBJECT.sha, tree: SUBJECT.tree, clean: true});

function rounded(rounds) {
  const report = JSON.parse(JSON.stringify(redExecutionReport(SUBJECT)));
  report.continuation = {files: [REPORT_FILE_B], rounds: [], of: 'e'.repeat(64)};
  rounds.forEach(({red, exitStatus = red ? 1 : 0, complete = true, reason = null}, index) => {
    const runId = `round-${index + 1}`;
    report.runs.push({runId, complete, checkout: {...SUBJECT_CHECKOUT}, argv: [REPORT_FILE_B],
      planned: [REPORT_FILE_B], exitStatus,
      ...(complete ? {results: [red ? failedResult(REPORT_FILE_B) : passingResult(REPORT_FILE_B)]} :
        {})});
    report.commands.push({label: 'continuation', argv: ['node'], exitStatus,
      obligation: 'test-execution', runs: [runId]});
    report.continuation.rounds.push(reason === null ? {runs: [runId], trigger: 'automatic'} :
      {runs: [runId], trigger: 'explicit', reason});
  });
  return report;
}

const REPAIRED = 'repaired the shared fixture';

test('continuation: an explicitly requested round supersedes a red automatic round, and every attempt stays in the receipt', () => {
  const report = rounded([{red: true}, {red: false, reason: REPAIRED}]);
  const {problems, qualification} = admission(report);
  assert.deepEqual(problems, []);
  assert.deepEqual(qualification.map((entry) => [entry.file, entry.clearedBy,
    entry.attempts.length]), [[REPORT_FILE_B, 'continuation', 3]]);
  assert.ok(admission(rounded([{red: false}, {red: true, reason: REPAIRED}])).problems.length > 0,
    'the last round decides: a red last round never qualifies');
  assert.ok(codesOf(rounded([{red: false}, {red: false, complete: false, reason: REPAIRED}]))
    .includes('execution-report-run-truncated'), 'a last round cut short never qualifies');
});

const BUDGET_SPENT = 'a continued file has spent its automatic re-run budget: ';

test('continuation refused: a file settled by more automatic rounds than the bound', () => {
  const detail = BUDGET_SPENT + REPORT_FILE_B;
  const twice = admission(rounded([{red: true}, {red: false}])).problems;
  assert.ok(twice.some((entry) => entry.code === REFUSED && entry.detail === detail),
    JSON.stringify(twice));
  assert.deepEqual(admission(rounded([{red: true}, {red: false, reason: REPAIRED}])).problems,
    [], 'one automatic round, then an explicit one');
  assert.deepEqual(admission(rounded([{red: false, complete: false}, {red: false}])).problems,
    [], 'a round cut short before it settled the file settled nothing');
  assert.equal(admission(rounded([{red: false}])).qualification[0].attempts.length, 2,
    'every attempt stays visible');
});

test('continuation refused: the automatic re-run budget counts the in-run retry, first run and round alike', () => {
  const retriedFirst = () => {
    const report = rounded([{red: false}]);
    report.runs[0].results[1] = failedResult(REPORT_FILE_B, 2, {retried: true});
    return report;
  };
  const spent = (report) => admission(report).problems.some((entry) =>
    entry.code === REFUSED && entry.detail === BUDGET_SPENT + REPORT_FILE_B);
  assert.ok(spent(retriedFirst()), 'the first run\'s in-run retry already spent it');
  const explicit = retriedFirst();
  explicit.continuation.rounds[0] = {runs: ['round-1'], trigger: 'explicit', reason: REPAIRED};
  assert.deepEqual(admission(explicit).problems, [], 'an explicit round after a repair is not counted');
  const retriedInRound = rounded([{red: false}]);
  retriedInRound.runs[1].results[0].attempts.unshift(
    {attempt: 1, ok: false, assertions: 2, reasons: [FIRST_FAILURE]});
  assert.ok(spent(retriedInRound), 'an in-run retry inside the automatic round is a second re-run');
  assert.deepEqual(admission(rounded([{red: false}])).problems, [], 'control: one automatic round');
});

// Verif-3 Finding 1: a failed non-test obligation (checkout-integrity,
// injection-links, static check) is NEVER settled by a later pass of that same
// obligation — continuation refuses it and runs the unit whole.
test('continuation: a failed non-test gate obligation is never forgiven even by a later pass', () => {
  const gate = (obligation, exitStatus) => ({label: 'local-corpus', argv: [], exitStatus,
    obligation});
  const dirtied = continued((report) => {
    report.commands.splice(1, 0, gate('checkout-integrity', 1));
  });
  assert.deepEqual(admission(dirtied).problems.map((entry) => entry.detail),
    ['local-corpus exited 1'], 'the re-run file settles nothing of the dirtied checkout');
  dirtied.commands.push(gate('checkout-integrity', 0));
  assert.deepEqual(admission(dirtied).problems.map((entry) => entry.detail),
    ['local-corpus exited 1'], 'a later pass of checkout-integrity never forgives the dirty run');
});

test('a run outside the subject checkout is never read by the verdict and never forgiven', () => {
  const foreign = {head: 'c'.repeat(40), tree: SUBJECT.tree, clean: true};
  const report = JSON.parse(JSON.stringify(validExecutionReport(SUBJECT)));
  Object.assign(report.runs[0], {argv: [REPORT_FILE_A], planned: [REPORT_FILE_A],
    results: [passingResult(REPORT_FILE_A)]});
  report.runs.push({runId: 'elsewhere', complete: true, checkout: foreign, argv: [REPORT_FILE_B],
    planned: [REPORT_FILE_B], exitStatus: 0, results: [passingResult(REPORT_FILE_B)]});
  const unread = admission(report).problems.map((entry) => `${entry.code}:${entry.detail}`);
  assert.ok(unread.includes(`execution-report-planned-file-not-executed:${REPORT_FILE_B}`),
    `its pass is not read: ${unread.join()}`);
  const forgiven = continuedExecutionReport(redExecutionReport(SUBJECT));
  forgiven.runs.unshift({runId: 'foreign-red', complete: true, checkout: foreign,
    argv: [REPORT_FILE_B], planned: [REPORT_FILE_B], exitStatus: 1,
    results: [failedResult(REPORT_FILE_B)]});
  const codes = admission(forgiven).problems.map((entry) => `${entry.code}:${entry.detail}`);
  assert.ok(codes.includes('execution-report-run-failed:foreign-red exited 1'), codes.join());
  assert.ok(codes.some((code) => code.startsWith('execution-report-run-other-checkout:foreign-red')));
  assert.ok(!codes.includes('execution-report-run-failed:run-1 exited 1'),
    'control: the subject\'s own red run is forgiven its failure');
});

test('continuation refused: an earlier round that ran outside the subject checkout clears nothing', () => {
  const foreign = (checkout) => {
    const report = rounded([{red: false, complete: false}, {red: false}]);
    const round = report.runs.find((run) => run.runId === 'round-1');
    Object.assign(round, {settled: [passingResult(REPORT_FILE_B)], checkout});
    if (checkout === undefined) delete round.checkout;
    report.runs.find((run) => run.runId === 'round-2').planned = [];
    report.runs.find((run) => run.runId === 'round-2').results = [];
    return report;
  };
  assert.deepEqual(admission(foreign({...SUBJECT_CHECKOUT})).problems, [],
    'control: in the subject checkout the earlier round\'s settled pass clears the file');
  for (const checkout of [{head: 'c'.repeat(40), tree: SUBJECT.tree, clean: true},
    {...SUBJECT_CHECKOUT, clean: false}, undefined]) {
    const codes = codesOf(foreign(checkout));
    assert.ok(codes.includes('execution-report-run-other-checkout'), codes.join());
    assert.ok(codes.includes(REFUSED), 'its settled pass clears nothing');
    assert.ok(codes.includes('execution-report-planned-file-failed'), 'the verdict reads no result of it');
  }
});

test('continuation: a run cut short is forgiven only when everything it left unsettled is continued', () => {
  const cutShort = (settled) => {
    const report = JSON.parse(JSON.stringify(redExecutionReport(SUBJECT)));
    Object.assign(report.runs[0], {complete: false, settled});
    delete report.runs[0].results;
    delete report.runs[0].exitStatus;
    return report;
  };
  const settledAC = [passingResult(REPORT_FILE_A), passingResult(REPORT_FILE_C)];
  const withRound = (report, files) => {
    const round = {runId: 'round-1', complete: true, checkout: {...SUBJECT_CHECKOUT},
      argv: files, planned: files, exitStatus: 0,
      results: files.map((file) => passingResult(file))};
    return {...report, runs: [...report.runs, round], commands: [...report.commands,
      {label: 'continuation', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
        runs: ['round-1']}],
    continuation: {files, rounds: [{runs: ['round-1'], trigger: 'automatic'}],
      of: 'e'.repeat(64)}};
  };
  assert.deepEqual(admission(withRound(cutShort(settledAC), [REPORT_FILE_B])).problems, [],
    'an interrupted unit resumes its one outstanding file');
  assert.ok(codesOf(withRound(cutShort([passingResult(REPORT_FILE_A)]), [REPORT_FILE_B]))
    .includes(REFUSED), 'a file the cut-short run left unsettled is outstanding and must be named');
  assert.ok(codesOf(withRound(cutShort(settledAC), [REPORT_FILE_B, REPORT_FILE_C]))
    .includes(REFUSED), 'a file already settled is not outstanding');
});

test('continuation: a planned file nobody ran is outstanding, and its continuation is admitted', () => {
  const report = JSON.parse(JSON.stringify(redExecutionReport({...SUBJECT, red: []})));
  report.runs[0].planned = [REPORT_FILE_A, REPORT_FILE_B];
  report.runs[0].results.pop();
  report.runs[0].argv = [REPORT_FILE_A, REPORT_FILE_B];
  report.runs[0].exitStatus = 0;
  report.commands[0].exitStatus = 0;
  assert.ok(codesOf(report).includes('execution-report-planned-file-not-executed'));
  const round = {runId: 'round-1', complete: true, checkout: {...SUBJECT_CHECKOUT},
    argv: [REPORT_FILE_C], planned: [REPORT_FILE_C], exitStatus: 0,
    results: [passingResult(REPORT_FILE_C)]};
  report.runs.push(round);
  report.continuation = {files: [REPORT_FILE_C], rounds: [{runs: ['round-1'],
    trigger: 'automatic'}], of: 'e'.repeat(64)};
  assert.deepEqual(admission(report).problems, []);
});

test('continuation: one report spans hosts, whose environments legitimately differ', () => {
  const report = continued(() => {});
  report.runs[0].envelope = {node: 'v22.0.0', lockInstalledDigest: null,
    env: {LAGRANGE_TEST_MACHINE_FACTOR: '1.6'}};
  report.runs[1].envelope = {node: 'v24.0.0', lockInstalledDigest: 'f'.repeat(64), env: {}};
  assert.deepEqual(admission(report).problems, [],
    'a placed run exports its own machine factor: the keeper binds the controller\'s, not the authority');
});

test('continuation refused: the strict retry policy never admits a cleared file', () => {
  const report = continued(() => {});
  const strict = reportProblems(report, {...SUBJECT, retryPolicy: POLICY.REFUSE});
  assert.ok(strict.problems.some((entry) => entry.code === 'execution-report-passed-on-retry'));
});

test('continuation: a valid declaration clears exactly the continued file and names it', () => {
  const report = continued(() => {});
  const {problems, qualification, summary} = admission(report);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    qualification.map((entry) => [entry.file, entry.clearedBy, entry.attempts.length]),
    [[REPORT_FILE_B, 'continuation', 2]]);
  assert.equal(summary.passedOnRetry, 1);
  assert.equal(summary.runs, 2);
  assert.deepEqual(summary.commands.map((command) => command.label), ['continuation'],
    'a receipt records passing commands only');
  const twoFiles = continued(() => {}, {files: [REPORT_FILE_B, REPORT_FILE_C]});
  assert.ok(codesOf(twoFiles).includes(REFUSED), 'a set that names a green file is refused');
});

test('delta continuation report is never receiptable by proof-authority (zero false receipts)', () => {
  const context = fixture();
  const priorSha = '1'.repeat(40);
  const priorTree = '2'.repeat(40);
  const prior = redExecutionReport({sha: priorSha, tree: priorTree});
  const deltaReport = {
    ...prior,
    candidate: {sha: context.sha, tree: context.tree, clean: true, identity: null},
    commands: [
      ...prior.commands,
      {label: 'delta-continuation', argv: ['node'], exitStatus: 0,
        obligation: 'test-execution', runs: ['delta-1']},
    ],
    runs: [
      ...prior.runs,
      {runId: 'delta-1', complete: true,
        checkout: {head: context.sha, tree: context.tree, clean: true},
        argv: [REPORT_FILE_B], planned: [REPORT_FILE_B], exitStatus: 0,
        results: [passingResult(REPORT_FILE_B)]},
    ],
    deltaContinuation: {
      fromSha: priorSha,
      fromTree: priorTree,
      priorCommits: [{sha: priorSha, tree: priorTree}],
      of: 'e'.repeat(64),
      changedPaths: [REPORT_FILE_B],
      invalidatedFiles: [REPORT_FILE_B],
      reusedFiles: [
        {file: REPORT_FILE_A, fromSha: priorSha, fromTree: priorTree, runId: 'run-1',
          dependencyDigest: 'a'.repeat(64)},
        {file: REPORT_FILE_C, fromSha: priorSha, fromTree: priorTree, runId: 'run-1',
          dependencyDigest: 'c'.repeat(64)},
      ],
      executedFiles: [REPORT_FILE_B],
      rounds: [{runs: ['delta-1'], trigger: 'automatic'}],
    },
  };
  assert.deepEqual(reportProblems(deltaReport, {
    sha: context.sha, tree: context.tree, retryPolicy: POLICY.ADMIT_QUALIFIED, allowDelta: true,
  }).problems, [], 'valid delta report is admitted under allowDelta: true');
  const exactProblems = reportProblems(deltaReport, {
    sha: context.sha, tree: context.tree, retryPolicy: POLICY.ADMIT_QUALIFIED,
  }).problems.map((entry) => entry.code);
  assert.ok(exactProblems.includes('execution-report-delta-not-receiptable'),
    exactProblems.join());
  assert.ok(exactProblems.includes('execution-report-run-other-checkout'),
    exactProblems.join());
  assertRefused(context, deltaReport, 'execution-report-delta-not-receiptable');
});

test('continuationPlan: the report names what it leaves outstanding, whatever surface wrote it', () => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C];
  const plan = (report, subject = {}) => continuationPlan(report,
    {...SUBJECT, planned, ...subject});
  const red = (mutate) => {
    const report = JSON.parse(JSON.stringify(redExecutionReport(SUBJECT)));
    mutate(report);
    return report;
  };
  const outstanding = (report, expected, outcome = 'continue') => {
    const {files, failed, interrupted, unexecuted, ...rest} = plan(report);
    assert.deepEqual({outcome: rest.outcome, files, failed, interrupted, unexecuted},
      {outcome, ...expected});
  };
  outstanding(redExecutionReport(SUBJECT), {files: [REPORT_FILE_B], failed: [REPORT_FILE_B],
    interrupted: [], unexecuted: []});
  outstanding(redExecutionReport({...SUBJECT, red: [REPORT_FILE_C, REPORT_FILE_B]}),
    {files: [REPORT_FILE_B, REPORT_FILE_C], failed: [REPORT_FILE_B, REPORT_FILE_C],
      interrupted: [], unexecuted: []});
  const refused = (report, reason, subject) => assert.deepEqual(plan(report, subject),
    {outcome: 'refused', reason});
  refused(redExecutionReport(SUBJECT), CONTINUATION_REFUSAL.TREE_CHANGED, {tree: 'd'.repeat(40)});
  refused(redExecutionReport(SUBJECT), CONTINUATION_REFUSAL.TREE_CHANGED,
    {planned: [REPORT_FILE_A, REPORT_FILE_B]});
  refused(red((report) => {
    report.candidate.clean = false;
  }), CONTINUATION_REFUSAL.TREE_CHANGED);
  assert.deepEqual(plan(redExecutionReport({...SUBJECT, red: MANY_FILES, files: MANY_FILES}),
    {planned: MANY_FILES}).outcome, 'investigate',
  'more failed files than the bound: no automatic re-run, and not a refusal');
  const killed = JSON.parse(JSON.stringify(
    redExecutionReport({...SUBJECT, red: [], files: MANY_FILES})));
  killed.runs[0].complete = false;
  delete killed.runs[0].results;
  assert.deepEqual(plan(killed, {planned: MANY_FILES}).interrupted, MANY_FILES);
  assert.equal(plan(killed, {planned: MANY_FILES}).outcome, 'continue',
    'interrupted files carry no verdict: any number of them resume automatically');
  assert.deepEqual(plan(redExecutionReport({...SUBJECT, red: MANY_FILES.slice(0, OWNER_BOUND),
    files: MANY_FILES}), {planned: MANY_FILES}).outcome, 'continue', 'exactly the bound re-runs');
  outstanding(red((report) => {
    report.runs[0].complete = false;
    delete report.runs[0].results;
  }), {files: planned, failed: [], interrupted: planned, unexecuted: []});
  outstanding(red((report) => {
    report.runs[0].complete = false;
    report.runs[0].settled = [passingResult(REPORT_FILE_A), passingResult(REPORT_FILE_C)];
    delete report.runs[0].results;
  }), {files: [REPORT_FILE_B], failed: [], interrupted: [REPORT_FILE_B], unexecuted: []});
  outstanding(red((report) => {
    report.runs.push({runId: 'rerun', complete: false, checkout: {...SUBJECT_CHECKOUT},
      argv: [REPORT_FILE_B], planned: [REPORT_FILE_B]});
  }), {files: [REPORT_FILE_B], failed: [], interrupted: [REPORT_FILE_B], unexecuted: []});
  outstanding(red((report) => {
    report.runs[0].exitStatus = null;
  }), {files: [REPORT_FILE_B], failed: [REPORT_FILE_B], interrupted: [], unexecuted: []});
  refused(red((report) => {
    report.runs[0].checkout.head = 'e'.repeat(40);
  }), CONTINUATION_REFUSAL.UNTYPED_OUTCOME);
  outstanding(red((report) => {
    report.runs[0].results.pop();
  }), {files: [REPORT_FILE_B, REPORT_FILE_C], failed: [REPORT_FILE_B], interrupted: [],
    unexecuted: [REPORT_FILE_C]});
  outstanding(red((report) => {
    report.runs[0].results[0].assertions = 0;
  }), {files: [REPORT_FILE_A, REPORT_FILE_B], failed: [REPORT_FILE_A, REPORT_FILE_B],
    interrupted: [], unexecuted: []}, 'investigate');
  refused(red((report) => {
    report.runs[0].results[1] = passingResult(REPORT_FILE_B);
    report.runs[0].exitStatus = 0;
    report.commands[0].exitStatus = 0;
  }), CONTINUATION_REFUSAL.COMPLETE);
  refused(continuedExecutionReport(redExecutionReport(SUBJECT)), CONTINUATION_REFUSAL.COMPLETE);
  refused(red((report) => {
    delete report.runs;
  }), CONTINUATION_REFUSAL.UNREADABLE);
  assert.deepEqual(plan(null), {outcome: 'refused', reason: CONTINUATION_REFUSAL.UNREADABLE});
  refused(red((report) => {
    report.commands.push({label: 'static', argv: [], exitStatus: 1});
  }), CONTINUATION_REFUSAL.UNTYPED_OUTCOME);
  refused(red((report) => {
    report.runs[0].results[1] = passingResult(REPORT_FILE_B);
  }), CONTINUATION_REFUSAL.UNTYPED_OUTCOME);
  refused(red((report) => {
    report.runs[0].results[1] = passingResult(REPORT_FILE_B);
    Object.assign(report.commands[0], {obligation: 'checkout-integrity', runs: undefined});
  }), CONTINUATION_REFUSAL.OBLIGATION_OUTSTANDING);
  // Verif-3 Finding 1: even when a test file is also failing, an outstanding
  // non-test obligation refuses continuation (`obligation-outstanding`).
  refused(red((report) => {
    report.commands.push({label: 'gate', argv: [], exitStatus: 1,
      obligation: 'checkout-integrity'});
  }), CONTINUATION_REFUSAL.OBLIGATION_OUTSTANDING);
  const spent = plan(redExecutionReport({...SUBJECT, retried: true}));
  assert.deepEqual([spent.outcome, spent.spent], ['investigate', [REPORT_FILE_B]]);
  const roundRetried = continuedExecutionReport(redExecutionReport(SUBJECT));
  roundRetried.runs[1].results[0].attempts.unshift(
    {attempt: 1, ok: false, assertions: 2, reasons: [FIRST_FAILURE]});
  assert.deepEqual(plan(roundRetried).failed, [REPORT_FILE_B],
    'a pass on a second attempt inside an automatic round credits nothing');
  assert.equal(plan(roundRetried).outcome, 'investigate');
});

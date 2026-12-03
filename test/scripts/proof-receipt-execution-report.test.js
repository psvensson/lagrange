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
  OUTCOME, PROOF, buildReceipt, buildTagBody, proofRef, recordProof, resolveProof,
  subjectCorpusFiles,
} from '../../scripts/proof-authority.js';
import {computeReleaseProofIdentity} from '../../scripts/release-proof-identity.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import * as executionReportMod from '../../scripts/test-execution-report.js';
import {RANGE_SOURCE} from '../../scripts/checks/change-selection-constants.js';
import {
  describeExecutionEnvelope,
} from '../../scripts/checks/acceptance-proof-manifest-runner.js';
import {
  REPORT_FILE_A, REPORT_FILE_B, passingResult, validExecutionReport,
} from './execution-report-fixture.js';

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
  git(source, 'add', 'subject.txt');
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

test('passed-on-retry: a file green only on its retry mints no clean receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].results[0] = {file: REPORT_FILE_A, ok: true, assertions: 3, attempts: [
      {attempt: 1, ok: false, assertions: 3, reasons: ['TAP assertions failed']},
      {attempt: 2, ok: true, assertions: 3, reasons: []}]};
  }), 'execution-report-passed-on-retry');
});

test('reused-proof: a cited proof the store does not hold mints no receipt', () => {
  const context = fixture();
  assertRefused(context, mutated(context, (report) => {
    report.planned = [];
    report.runs = [];
    report.reusedProofs = [{proofId: PROOF.CORPUS_FULL, objectSha: 'a'.repeat(40)}];
  }), 'execution-report-reused-proof-unproven', PROOF.RELEASE_FULL);
});

test('qualified: an admitted retry is carried as a qualification, never a clean pass', async () => {
  const {RETRY_POLICY, executionReportProblems} =
    await import('../../scripts/test-execution-report.js');
  const context = fixture();
  const report = mutated(context, (draft) => {
    draft.runs[0].results[0] = {file: REPORT_FILE_A, ok: true, assertions: 3, attempts: [
      {attempt: 1, ok: false, assertions: 3, reasons: ['TAP assertions failed']},
      {attempt: 2, ok: true, assertions: 3, reasons: []}]};
  });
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
  // Planted on the store, a qualified receipt does not resolve as proven
  // under a contract whose sealed policy refuses qualified results.
  const objectSha = execGit(['mktag'], {cwd: context.source, encoding: 'utf8',
    input: buildTagBody({proofId: PROOF.CORPUS_FULL, sha: context.sha, receipt, now: NOW})})
    .trim();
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
  const report = validExecutionReport({...context,
    identity: {algorithm: identity.algorithm, digest: identity.digest}});
  const recorded = record(context, report, PROOF.RELEASE_FULL);
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  assert.equal(recorded.receipt.outcome, 'passed');
  assert.equal(recorded.receipt.execution.summary.executed, 2);
  assert.equal(recorded.receipt.execution.summary.assertions, 6);
  assert.equal(recorded.receipt.execution.producer.id, 'report-run');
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
  for (const [label, receiptOverrides, expectedPattern] of [
    ['missing execution', {execution: undefined}, /receipt execution is missing/u],
    ['missing reportDigest', {execution: validExecutionPayload(fixture(), {reportDigest: undefined})},
      /reportDigest/u],
    ['missing execution.producer', {execution: validExecutionPayload(fixture(), {producer: undefined})},
      /producer identity/u],
    ['missing receipt.producer', {producer: undefined}, /receipt producer is missing/u],
    ['partial 312-file changed-cone summary', {
      execution: {summary: {files: 312, pass: 312, fail: 0, assertions: 15577}, qualification: []},
    }, /reportDigest.*producer identity.*execution totals.*passing commands.*reusedProofs/u],
  ]) {
    const context = fixture();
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

test('cited: a release report citing this commit\'s own corpus receipt mints', () => {
  const context = fixture();
  const corpus = record(context, validExecutionReport(context));
  const identity = computeReleaseProofIdentity(context.source);
  const recorded = record(context, mutated(context, (report) => {
    report.candidate.identity = {algorithm: identity.algorithm, digest: identity.digest};
    report.planned = [];
    report.runs = [];
    report.reusedProofs = [{proofId: PROOF.CORPUS_FULL, objectSha: corpus.objectSha}];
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
  {attempt: 1, ok: false, assertions: 3, reasons: ['TAP assertions failed']},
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
  ['a retry pass', RETRIED_PASS, 'execution-report-passed-on-retry'],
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
    'fs.writeFileSync(marker, \'x\'); assert.ok(!first); });\n');
  git(context.source, 'add', 'test');
  git(context.source, 'commit', '--quiet', '-m', 'tests');
  const head = git(context.source, 'rev-parse', 'HEAD');
  const sections = path.join(context.root, 'sections.ndjson');
  const env = {...gitProcessEnvironment(), LAGRANGE_EXECUTION_REPORT: sections,
    LAGRANGE_RETRY_FAILED_ONCE: '1'};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [RUNNER, REPORT_FILE_A, REPORT_FILE_B],
    {cwd: context.source, encoding: 'utf8', env});
  assert.equal(result.status, 0, 'the retry passed, so the runner exits green');
  const lines = fs.readFileSync(sections, 'utf8').trim().split('\n').map((line) =>
    JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.kind), ['start', 'end']);
  assert.equal(lines[0].checkout.head, head);
  assert.equal(lines[0].checkout.clean, true);
  assert.deepEqual(lines[0].planned, [REPORT_FILE_A, REPORT_FILE_B]);
  const byFile = new Map(lines[1].results.map((entry) => [entry.file, entry]));
  assert.equal(byFile.get(REPORT_FILE_A).attempts.length, 1);
  assert.ok(byFile.get(REPORT_FILE_A).assertions > 0);
  const retried = byFile.get(REPORT_FILE_B);
  assert.deepEqual(retried.attempts.map((attempt) => attempt.ok), [false, true],
    'the first failure is kept beside the retry pass');
  assert.equal(lines[1].exitStatus, 0);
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
    [['start', [REPORT_FILE_A]], ['end', 1]],
    'only the proof run itself reports; the run its test spawned does not');
});

test('trusted-producer-and-retry-qualification: refuses zero-assertion, truncated, missing-producer and retry-qualified runs while admitting clean execution', () => {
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
    report.runs[0].results[0].attempts = [
      {attempt: 1, ok: false, assertions: 0, reasons: ['failed']},
      {attempt: 2, ok: true, assertions: 2, reasons: []},
    ];
  }), 'execution-report-passed-on-retry');
  const admitted = record(context, validExecutionReport(context));
  assert.equal(admitted.outcome, OUTCOME.PROVEN, admitted.because);
  assert.equal(admitted.receipt.outcome, 'passed');
});

test('continuation preserves failed, truncated, and retried attempts so a later pass never erases a prior failure at the same candidate', () => {
  assert.equal(typeof executionReportMod.extractContinuationTestEvidence, 'function',
    'extractContinuationTestEvidence must be exported by test-execution-report');
  const context = fixture();
  // 1. Run checkout tree mismatch must be refused by executionReportProblems.
  assertRefused(context, mutated(context, (report) => {
    report.runs[0].checkout.tree = 'f'.repeat(40);
  }), 'execution-report-run-other-checkout');

  const env = describeExecutionEnvelope({
    root: process.cwd(),
    base: context.sha,
    rangeSource: RANGE_SOURCE.ENVIRONMENT,
    env: {...process.env, LAGRANGE_CHECK_BASE: context.sha},
    repoRoot: process.cwd(),
    producer: 'publish-head',
  });
  const cleanRunA = {
    runId: 'attempt1-clean-a',
    complete: true,
    checkout: {head: context.sha, tree: context.tree, clean: true},
    argv: ['scripts/run-test-files.js', REPORT_FILE_A],
    planned: [REPORT_FILE_A],
    results: [passingResult(REPORT_FILE_A)],
    exitStatus: 0,
  };
  const failedRunB = {
    runId: 'attempt1-failed-b',
    complete: true,
    checkout: {head: context.sha, tree: context.tree, clean: true},
    argv: ['scripts/run-test-files.js', REPORT_FILE_B],
    planned: [REPORT_FILE_B],
    results: [{file: REPORT_FILE_B, ok: false, assertions: 1,
      attempts: [{attempt: 1, ok: false, assertions: 1, reasons: ['boom']}]}],
    exitStatus: 1,
  };
  const freshPassB = {
    runId: 'attempt2-pass-b',
    complete: true,
    checkout: {head: context.sha, tree: context.tree, clean: true},
    argv: ['scripts/run-test-files.js', REPORT_FILE_B],
    planned: [REPORT_FILE_B],
    results: [passingResult(REPORT_FILE_B)],
    exitStatus: 0,
  };

  // 2. Prior failure at the same SHA: file B is invalidated AND failed run is preserved,
  //    so a later green pass of B cannot mint a clean corpus-full-v1 receipt.
  const priorFailedReport = executionReportMod.buildExecutionReport({
    candidate: {sha: context.sha, tree: context.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'attempt-1'},
    commands: [{label: 'full-corpus', argv: ['node'], exitStatus: 1}],
    planned: [REPORT_FILE_A, REPORT_FILE_B],
    runs: [cleanRunA, failedRunB],
  });
  const fromFailed = executionReportMod.extractContinuationTestEvidence(
    [{report: priorFailedReport, envelope: env}],
    {sha: context.sha, tree: context.tree, envelope: env,
      planned: [REPORT_FILE_A, REPORT_FILE_B], authorizedProducers: ['publish-head']},
  );
  assert.ok(fromFailed.coveredFiles.has(REPORT_FILE_A));
  assert.ok(!fromFailed.coveredFiles.has(REPORT_FILE_B), 'failed file must re-run');
  assert.equal(fromFailed.preservedFailureRuns.length, 1, 'prior failure must be preserved');
  const composedAfterFailure = executionReportMod.buildExecutionReport({
    candidate: {sha: context.sha, tree: context.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'attempt-2'},
    commands: [{label: 'full-corpus', argv: ['node'], exitStatus: 0}],
    planned: [REPORT_FILE_A, REPORT_FILE_B],
    runs: [...fromFailed.admissibleRuns, ...fromFailed.preservedFailureRuns, freshPassB],
  });
  assertRefused(context, composedAfterFailure, 'execution-report-planned-file-failed');

  // 3. Prior truncated (cleanly interrupted) batch: never reused, tracked in priorAttempts,
  //    and once completed cleanly on Attempt 2, passes real corpus-full-v1 authority.
  const truncatedRunB = {
    runId: 'attempt1-truncated-b',
    complete: false,
    checkout: {head: context.sha, tree: context.tree, clean: true},
    argv: ['scripts/run-test-files.js', REPORT_FILE_B],
    planned: [REPORT_FILE_B],
  };
  const priorTruncatedReport = executionReportMod.buildExecutionReport({
    candidate: {sha: context.sha, tree: context.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'attempt-1'},
    commands: [{label: 'full-corpus', argv: ['node'], exitStatus: 75}],
    planned: [REPORT_FILE_A, REPORT_FILE_B],
    runs: [cleanRunA, truncatedRunB],
  });
  const fromTruncated = executionReportMod.extractContinuationTestEvidence(
    [{report: priorTruncatedReport, envelope: env}],
    {sha: context.sha, tree: context.tree, envelope: env,
      planned: [REPORT_FILE_A, REPORT_FILE_B], authorizedProducers: ['publish-head']},
  );
  assert.ok(fromTruncated.coveredFiles.has(REPORT_FILE_A));
  assert.ok(!fromTruncated.coveredFiles.has(REPORT_FILE_B), 'truncated file must re-run');
  assert.equal(fromTruncated.truncatedRuns.length, 1, 'truncated history must be retained');
  const composedClean = executionReportMod.buildExecutionReport({
    candidate: {sha: context.sha, tree: context.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'attempt-2'},
    commands: [{label: 'full-corpus', argv: ['node'], exitStatus: 0}],
    planned: [REPORT_FILE_A, REPORT_FILE_B],
    runs: [...fromTruncated.admissibleRuns, freshPassB],
  });
  const admitted = record(context, composedClean);
  assert.equal(admitted.outcome, OUTCOME.PROVEN, admitted.because);
  assert.equal(admitted.receipt.outcome, 'passed');

  // 4. Identical runId across multiple prior artifacts is deduplicated idempotently,
  //    while conflicting runs sharing a runId are refused and invalidate their files.
  const deduped = executionReportMod.extractContinuationTestEvidence(
    [{report: priorTruncatedReport, envelope: env}, {report: priorTruncatedReport, envelope: env}],
    {sha: context.sha, tree: context.tree, envelope: env,
      planned: [REPORT_FILE_A, REPORT_FILE_B], authorizedProducers: ['publish-head']},
  );
  assert.equal(deduped.admissibleRuns.length, 1,
    'identical runId repeated across execution-report and sections must deduplicate to 1');
  const conflictingRunA = {
    ...cleanRunA,
    results: [{...passingResult(REPORT_FILE_A), assertions: 99}],
  };
  const conflictReport = {...priorTruncatedReport, runs: [conflictingRunA]};
  const conflicted = executionReportMod.extractContinuationTestEvidence(
    [{report: priorTruncatedReport, envelope: env}, {report: conflictReport, envelope: env}],
    {sha: context.sha, tree: context.tree, envelope: env,
      planned: [REPORT_FILE_A, REPORT_FILE_B], authorizedProducers: ['publish-head']},
  );
  assert.equal(conflicted.coveredFiles.has(REPORT_FILE_A), false,
    'conflicting duplicate runId must invalidate its files');
  assert.ok(conflicted.refusedReasons.some((reason) => reason.startsWith('duplicate-conflicting-run-id:')));
});

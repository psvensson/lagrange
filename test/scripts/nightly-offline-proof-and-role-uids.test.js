import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

import {execGit, spawnGit} from '../../scripts/checks/git-invocation.js';
import {runNightlyCatchUp} from '../../scripts/lab/nightly-catchup.js';
import {
  NIGHTLY_ADMISSIONS_DIRECTORY, freezeNightlyAdmission,
} from '../../scripts/nightly-lab-admission.js';
import {
  NIGHTLY_OBSERVATIONS_DIRECTORY, closeNightlyObservation,
} from '../../scripts/nightly-lab-observation.js';
import {PROOF, buildReceipt, buildTagBody} from '../../scripts/proof-authority.js';
import {RELEASE_PROOF_IDENTITY_ALGORITHM} from '../../scripts/release-proof-identity.js';
import {
  RELEASE_COMMAND_LABEL, RELEASE_EXECUTION_SEMANTICS_VERSION, RELEASE_TAIL_MANIFEST_PATH,
} from '../../scripts/release-proof-obligations.js';
import {TAIL_PRODUCER_KIND} from '../../scripts/release-tail-evidence.js';
import {
  CONTROLLER_STATE, assertEffectiveAdmissionWriterUid, inspectNightlyControllerAccess,
  parseNightlyCoverageStatusArgs, resolveNightlyRoleUids,
} from '../../scripts/solve/nightly-controller-access.js';
import {
  NIGHTLY_CATCHUP_DECISION, NIGHTLY_CATCHUP_REASON, NIGHTLY_CITATION_STATUS,
  NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY, NIGHTLY_FRESHNESS_STATE,
  NIGHTLY_OUTSTANDING_CHANGES_REASON, NIGHTLY_PROOF_OUTCOME_QUALIFIED,
} from '../../scripts/solve/nightly-coverage-constants.js';
import {buildNightlyActionSummary} from '../../scripts/solve/nightly-coverage-guidance.js';
import {
  readNightlyCoverageStatus, runNightlyCoverageStatusCli,
} from '../../scripts/solve/nightly-coverage-status.js';
import {
  summarizeOutstandingChanges, summarizeProofFreshness,
} from '../../scripts/solve/nightly-proof-freshness.js';
import {HISTORICAL_RECEIPT_TAGS} from './historical-receipt-fixtures.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = new Date('2026-12-18T06:00:00.000Z');
const V045_SHA = '9e176795ea91807c12f60d754b3c494dcbb94485';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const REPORT_DIGEST = '1'.repeat(64);
const IDENTITY_DIGEST = '2'.repeat(64);
const OTHER_DIGEST = '3'.repeat(64);
const NETWORK_GIT_CMDS = new Set(['ls-remote', 'fetch', 'push', 'pull', 'clone']);

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function initTempRepo(t, name = 'offline-proof-') {
  const repo = makeTempDir(t, name);
  execGit(['init', '-q', '-b', 'main', repo]);
  return repo;
}

function wireAlternates(repo) {
  const commonDir = path.resolve(
    REPO_ROOT,
    execGit(['-C', REPO_ROOT, 'rev-parse', '--git-common-dir'], {encoding: 'utf8'}).trim(),
  );
  fs.writeFileSync(
    path.join(repo, '.git', 'objects', 'info', 'alternates'),
    `${path.join(commonDir, 'objects')}\n`,
  );
}

function commitFiles(repo, files, isoDate = '2026-12-16T00:00:00Z', message = 'fixture commit') {
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(repo, relPath);
    fs.mkdirSync(path.dirname(full), {recursive: true});
    fs.writeFileSync(full, content);
    execGit(['-C', repo, 'add', relPath]);
  }
  execGit(['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', message], {
    env: {...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate},
  });
  return execGit(['-C', repo, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
}

function writeRawTag(repo, refName, tagBody) {
  const oid = execGit(['-C', repo, 'hash-object', '-t', 'tag', '-w', '--stdin'], {
    input: tagBody, encoding: 'utf8',
  }).trim();
  execGit(['-C', repo, 'update-ref', refName, oid]);
  return oid;
}

function makeNoNetworkGitSpy() {
  const calls = [];
  const git = (args, opts) => {
    calls.push(args);
    assert.equal(
      NETWORK_GIT_CMDS.has(args[0]),
      false,
      `offline proof validation must never invoke network git command: ${args.join(' ')}`,
    );
    return spawnGit(args, {cwd: opts.cwd, encoding: 'utf8'});
  };
  return {git, calls};
}

function validV1CorpusReceipt(sha, completedAt, {
  planned = 1, executed = 1, retryFiles = [], producer = {kind: 'local-cli', id: 'pid-100'},
} = {}) {
  const qualification = retryFiles.map((file) => ({
    file,
    attempts: [
      {attempt: 1, ok: false, assertions: 5, reasons: ['TAP assertions failed (observed test point)']},
      {attempt: 2, ok: true, assertions: 5, reasons: []},
    ],
  }));
  return buildReceipt({
    proofId: PROOF.CORPUS_FULL,
    sha,
    completedAt,
    producer,
    execution: {
      reportDigest: REPORT_DIGEST,
      producer: {kind: 'local-corpus', id: 'fixture-corpus'},
      summary: {
        planned, executed, assertions: 50, runs: 1,
        commands: [{label: 'local-corpus', exitStatus: 0}],
        reusedProofs: [], passedOnRetry: qualification.length,
      },
      ...(qualification.length > 0 ? {qualification} : {}),
    },
  });
}

function validV1ReleaseReceipt(sha, completedAt, {
  citedCorpusOid = null, digest = IDENTITY_DIGEST,
} = {}) {
  const reusedProofs = citedCorpusOid ?
    [{proofId: PROOF.CORPUS_FULL, objectSha: citedCorpusOid}] : [];
  return buildReceipt({
    proofId: PROOF.RELEASE_FULL,
    sha,
    completedAt,
    identity: {algorithm: RELEASE_PROOF_IDENTITY_ALGORITHM, digest},
    execution: {
      reportDigest: REPORT_DIGEST,
      producer: {kind: 'local-cli', id: 'pid-200'},
      summary: {
        planned: citedCorpusOid ? 0 : 1,
        executed: citedCorpusOid ? 8 : 1,
        assertions: 146,
        runs: 1,
        commands: [
          {label: RELEASE_COMMAND_LABEL.STATIC, exitStatus: 0},
          {label: RELEASE_COMMAND_LABEL.MODELS, exitStatus: 0},
          {label: RELEASE_COMMAND_LABEL.CHART_SYNC, exitStatus: 0},
          {label: RELEASE_COMMAND_LABEL.HARDENING_TAIL, exitStatus: 0},
        ],
        reusedProofs,
        passedOnRetry: 0,
      },
    },
  });
}

function seedV045Pair(repo) {
  wireAlternates(repo);
  const corpusRef = `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${V045_SHA}`;
  const releaseRef = `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/${V045_SHA}`;
  const corpusOid = writeRawTag(
    repo, corpusRef, Buffer.from(HISTORICAL_RECEIPT_TAGS.V045_CORPUS.base64, 'base64'),
  );
  const releaseOid = writeRawTag(
    repo, releaseRef, Buffer.from(HISTORICAL_RECEIPT_TAGS.V045_RELEASE.base64, 'base64'),
  );
  assert.equal(corpusOid, HISTORICAL_RECEIPT_TAGS.V045_CORPUS.objectSha);
  assert.equal(releaseOid, HISTORICAL_RECEIPT_TAGS.V045_RELEASE.objectSha);
  return {corpusOid, releaseOid};
}

function buildV2ReleaseFixture(repo, {corpusCompletedAt = '2026-12-17T22:00:00.000Z'} = {}) {
  const focusedFile = 'test/unit/focused.test.js';
  const manifest = {
    commands: [{
      id: 'focused-contracts',
      executable: 'node',
      argv: ['scripts/run-test-files.js', focusedFile],
      requiredArtifact: {path: 'test-output/tail/focused.json'},
    }],
  };
  const manifestText = JSON.stringify(manifest, null, 2) + '\n';
  const sha = commitFiles(repo, {
    [focusedFile]: 'export const ok = true;\n',
    [RELEASE_TAIL_MANIFEST_PATH]: manifestText,
  }, '2026-12-17T00:00:00Z', 'v2 release subject');
  const tree = execGit(['-C', repo, 'rev-parse', `${sha}^{tree}`], {encoding: 'utf8'}).trim();
  const artifactDigest = sha256('focused-artifact-bytes');
  const corpusReceipt = validV1CorpusReceipt(sha, corpusCompletedAt, {
    planned: 1, executed: 1, retryFiles: [focusedFile],
  });
  const corpusOid = writeRawTag(
    repo,
    `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${sha}`,
    buildTagBody({proofId: PROOF.CORPUS_FULL, sha, receipt: corpusReceipt}),
  );
  const tailPayload = {
    schemaVersion: 1,
    tailManifestDigest: sha256(manifestText),
    subjectSha: sha,
    subjectTree: tree,
    children: [{
      id: 'focused-contracts',
      producerKind: TAIL_PRODUCER_KIND.FOCUSED_TESTS,
      artifactPath: 'test-output/tail/focused.json',
      artifactDigest,
      checkoutHead: sha,
      checkoutTree: tree,
      coveredTestFiles: [focusedFile],
    }],
    coveredFocusedTests: [focusedFile],
    coveredGoldenGuards: [],
  };
  const releaseTailEvidence = {...tailPayload, evidenceDigest: sha256(JSON.stringify(tailPayload))};
  const inheritedQualification = [{
    sourceProofId: PROOF.CORPUS_FULL,
    sourceObjectSha: corpusOid,
    sourceSubjectSha: sha,
    sourceProducerUrl: null,
    file: focusedFile,
    attempts: corpusReceipt.execution.qualification[0].attempts,
    historicalDetailIncomplete: true,
  }];
  const releaseReceipt = buildReceipt({
    proofId: PROOF.RELEASE_FULL,
    sha,
    completedAt: '2026-12-18T00:00:00.000Z',
    identity: {algorithm: RELEASE_PROOF_IDENTITY_ALGORITHM, digest: IDENTITY_DIGEST},
    execution: {
      semanticsVersion: RELEASE_EXECUTION_SEMANTICS_VERSION,
      reportDigest: REPORT_DIGEST,
      producer: {kind: 'local-cli', id: 'pid-v2'},
      summary: {
        planned: 0, executed: 1, assertions: 5, runs: 1,
        commands: [
          {label: RELEASE_COMMAND_LABEL.STATIC, argv: ['npm', 'run', 'test:static'], exitStatus: 0},
          {
            label: RELEASE_COMMAND_LABEL.MODELS,
            argv: ['npm', 'run', 'model:contracts'],
            exitStatus: 0,
          },
          {
            label: RELEASE_COMMAND_LABEL.CHART_SYNC,
            argv: ['npm', 'run', 'test:chart:endpoint-sync'],
            exitStatus: 0,
          },
          {
            label: RELEASE_COMMAND_LABEL.HARDENING_TAIL,
            argv: ['node', 'scripts/run-project-hardening-acceptance.js', '--manifest',
              RELEASE_TAIL_MANIFEST_PATH],
            exitStatus: 0,
            children: [{
              id: 'focused-contracts',
              argv: ['node', 'scripts/run-test-files.js', focusedFile],
              exitStatus: 0,
              artifactPath: 'test-output/tail/focused.json',
              artifactDigest,
            }],
          },
        ],
        reusedProofs: [{proofId: PROOF.CORPUS_FULL, objectSha: corpusOid}],
        passedOnRetry: 0,
        inheritedPassedOnRetry: 1,
      },
      releaseTailEvidence,
      inheritedQualification,
    },
  });
  return {sha, corpusOid, releaseReceipt};
}

test('offline proof-authority validates historical v1 clean, v1 v0.4.5 qualified, identity refs, and v2 qualified with zero network calls',
  (t) => {
    // 1. Historical v0.4.5 corpus + release pair via local Git refs with network-throwing spy.
    const v045Repo = initTempRepo(t, 'nightly-v045-');
    seedV045Pair(v045Repo);
    const spy = makeNoNetworkGitSpy();
    const v045Freshness = summarizeProofFreshness({
      now: NOW, repoRoot: v045Repo, readGitProofs: true, git: spy.git,
    });
    assert.equal(v045Freshness.lastCleanProofSha, null);
    assert.equal(v045Freshness.lastCleanProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(v045Freshness.lastQualifiedProofSha, V045_SHA);
    assert.equal(v045Freshness.lastQualifiedProofAt, '2026-12-15T01:31:17.887Z');
    assert.equal(v045Freshness.lastQualifiedProofVerdict, NIGHTLY_PROOF_OUTCOME_QUALIFIED);
    assert.equal(v045Freshness.lastQualifiedInheritedPassedOnRetry, 3);
    assert.equal(v045Freshness.citationStatus, NIGHTLY_CITATION_STATUS.VERIFIED);
    assert.deepEqual(v045Freshness.incompleteCitations, []);
    assert.deepEqual(v045Freshness.invalidProofs, []);
    assert.ok(spy.calls.length > 0);

    // 2. Same v0.4.5 v1 pair validated through explicit proofReceipts (no repoRoot needed).
    const corpusJson = JSON.parse(
      Buffer.from(HISTORICAL_RECEIPT_TAGS.V045_CORPUS.base64, 'base64')
        .toString('utf8').split('\n\n')[1],
    );
    const releaseJson = JSON.parse(
      Buffer.from(HISTORICAL_RECEIPT_TAGS.V045_RELEASE.base64, 'base64')
        .toString('utf8').split('\n\n')[1],
    );
    const explicitV045 = summarizeProofFreshness({
      now: NOW,
      proofReceipts: [
        {objectSha: HISTORICAL_RECEIPT_TAGS.V045_RELEASE.objectSha, receipt: releaseJson},
        {objectSha: HISTORICAL_RECEIPT_TAGS.V045_CORPUS.objectSha, receipt: corpusJson},
      ],
      git: makeNoNetworkGitSpy().git,
    });
    assert.equal(explicitV045.lastCleanProofSha, null);
    assert.equal(explicitV045.lastQualifiedProofSha, V045_SHA);
    assert.equal(explicitV045.lastQualifiedProofVerdict, NIGHTLY_PROOF_OUTCOME_QUALIFIED);
    assert.equal(explicitV045.lastQualifiedInheritedPassedOnRetry, 3);
    assert.equal(explicitV045.citationStatus, NIGHTLY_CITATION_STATUS.VERIFIED);
    assert.deepEqual(explicitV045.invalidProofs, []);

    // 3. Clean v1 release + identity ref validates cleanly, while mismatched identity digest fails.
    const cleanRepo = initTempRepo(t, 'nightly-clean-v1-');
    const cleanSha = commitFiles(cleanRepo, {'src/ok.js': 'export const ok = 1;\n'});
    const cleanCorpus = validV1CorpusReceipt(cleanSha, '2026-12-17T18:00:00.000Z', {
      planned: 1, executed: 1,
    });
    const cleanCorpusOid = writeRawTag(
      cleanRepo,
      `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${cleanSha}`,
      buildTagBody({proofId: PROOF.CORPUS_FULL, sha: cleanSha, receipt: cleanCorpus}),
    );
    const cleanRelease = validV1ReleaseReceipt(cleanSha, '2026-12-17T20:00:00.000Z', {
      citedCorpusOid: cleanCorpusOid, digest: IDENTITY_DIGEST,
    });
    const releaseTagOid = writeRawTag(
      cleanRepo,
      `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/identity/${IDENTITY_DIGEST}`,
      buildTagBody({proofId: PROOF.RELEASE_FULL, sha: cleanSha, receipt: cleanRelease}),
    );
    const cleanResult = summarizeProofFreshness({
      now: NOW, repoRoot: cleanRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(cleanResult.lastCleanProofSha, cleanSha);
    assert.equal(cleanResult.lastCleanProofAgeHours, 10);
    assert.equal(cleanResult.citationStatus, NIGHTLY_CITATION_STATUS.VERIFIED);
    assert.deepEqual(cleanResult.invalidProofs, []);

    // Add a mismatched identity ref pointing to the same tag under the wrong digest -> rejected.
    execGit([
      '-C', cleanRepo, 'update-ref',
      `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/identity/${OTHER_DIGEST}`, releaseTagOid,
    ]);
    const mismatchIdentity = summarizeProofFreshness({
      now: NOW, repoRoot: cleanRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(mismatchIdentity.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(mismatchIdentity.invalidProofs.length, 1);
    assert.match(mismatchIdentity.invalidProofs[0].detail, /identity does not match/u);

    // 4. Real v2 qualified release receipt validates offline and preserves v2 qualification.
    const v2Repo = initTempRepo(t, 'nightly-v2-');
    const {sha: v2Sha, releaseReceipt: v2Release} = buildV2ReleaseFixture(v2Repo);
    const v2Ref = `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/${v2Sha}`;
    writeRawTag(
      v2Repo, v2Ref, buildTagBody({proofId: PROOF.RELEASE_FULL, sha: v2Sha, receipt: v2Release}),
    );
    const v2Result = summarizeProofFreshness({
      now: NOW, repoRoot: v2Repo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(v2Result.lastCleanProofSha, null);
    assert.equal(v2Result.lastQualifiedProofSha, v2Sha);
    assert.equal(v2Result.lastQualifiedProofAt, '2026-12-18T00:00:00.000Z');
    assert.equal(v2Result.lastQualifiedProofVerdict, NIGHTLY_PROOF_OUTCOME_QUALIFIED);
    assert.equal(v2Result.lastQualifiedInheritedPassedOnRetry, 1);
    assert.equal(v2Result.citationStatus, NIGHTLY_CITATION_STATUS.VERIFIED);
    assert.deepEqual(v2Result.invalidProofs, []);

    // V2 tamper negative control: altered evidenceDigest is rejected by proof-authority.
    const tamperedV2 = structuredClone(v2Release);
    tamperedV2.execution.releaseTailEvidence.evidenceDigest = 'f'.repeat(64);
    writeRawTag(
      v2Repo, v2Ref, buildTagBody({proofId: PROOF.RELEASE_FULL, sha: v2Sha, receipt: tamperedV2}),
    );
    const tamperedV2Result = summarizeProofFreshness({
      now: NOW, repoRoot: v2Repo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(tamperedV2Result.lastCleanProofSha, null);
    assert.equal(tamperedV2Result.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(tamperedV2Result.invalidProofs.length, 1);
    assert.match(tamperedV2Result.invalidProofs[0].detail, /evidenceDigest mismatch/u);
  });

test('negative controls: missing execution, legacy execution shape, wrong tag identity, mismatched ref, non-tag, missing producer, missing reusedProofs, and unresolvable citations NEVER count as clean',
  (t) => {
    // Negative control 1: passed-looking annotated tag missing `execution` (Git ref AND explicit).
    const noExecRepo = initTempRepo(t, 'nightly-no-exec-');
    const sha1 = commitFiles(noExecRepo, {'src/a.js': 'export const a = 1;\n'});
    const noExecReceipt = buildReceipt({
      proofId: PROOF.CORPUS_FULL, sha: sha1, completedAt: '2026-12-18T01:00:00.000Z',
    });
    writeRawTag(
      noExecRepo,
      `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${sha1}`,
      buildTagBody({proofId: PROOF.CORPUS_FULL, sha: sha1, receipt: noExecReceipt}),
    );
    const noExecGit = summarizeProofFreshness({
      now: NOW, repoRoot: noExecRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(noExecGit.lastCleanProofSha, null);
    assert.equal(noExecGit.lastCleanProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(noExecGit.lastQualifiedProofSha, null);
    assert.equal(noExecGit.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(noExecGit.invalidProofs.length, 1);
    assert.match(noExecGit.invalidProofs[0].detail, /receipt execution is missing/u);

    const noExecExplicit = summarizeProofFreshness({now: NOW, proofReceipts: [noExecReceipt]});
    assert.equal(noExecExplicit.lastCleanProofSha, null);
    assert.equal(noExecExplicit.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(noExecExplicit.invalidProofs.length, 1);

    // Action guidance surfaces invalidProofs and refuses green status.
    const guidance = buildNightlyActionSummary({
      stockholmToday: '2026-12-18', windowOpen: false, catchUpEligible: false,
      nights: [], proofFreshness: noExecGit,
      outstandingChanges: {state: NIGHTLY_FRESHNESS_STATE.UNKNOWN, reason: 'missing-base-proof-sha'},
    });
    assert.equal(guidance.status, 'attention-required');
    assert.ok(guidance.signals.includes('invalidProofs=1'));

    // Negative control 1b: legacy Oct/Nov shape (`{files, pass, fail}` lacking reportDigest/commands/reusedProofs).
    const legacyReceipt = buildReceipt({
      proofId: PROOF.CORPUS_FULL, sha: sha1, completedAt: '2026-12-18T01:00:00.000Z',
      execution: {summary: {files: 312, pass: 312, fail: 0, assertions: 15577}, qualification: []},
    });
    const legacyResult = summarizeProofFreshness({now: NOW, proofReceipts: [legacyReceipt]});
    assert.equal(legacyResult.lastCleanProofSha, null);
    assert.equal(legacyResult.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(legacyResult.invalidProofs.length, 1);

    // Negative control 2a: wrong tag identity header in annotated tag object.
    const wrongTagRepo = initTempRepo(t, 'nightly-wrong-tag-');
    const sha2 = commitFiles(wrongTagRepo, {'src/b.js': 'export const b = 2;\n'});
    const validReceipt2 = validV1CorpusReceipt(sha2, '2026-12-18T02:00:00.000Z');
    const wrongTagBody = buildTagBody({
      proofId: PROOF.CORPUS_FULL, sha: sha2, receipt: validReceipt2,
    }).replace(`tag lagrange-proof/${PROOF.CORPUS_FULL}/${sha2}`, `tag lagrange-proof/${PROOF.CORPUS_FULL}/${SHA_A}`);
    writeRawTag(wrongTagRepo, `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${sha2}`, wrongTagBody);
    const wrongTagRes = summarizeProofFreshness({
      now: NOW, repoRoot: wrongTagRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(wrongTagRes.lastCleanProofSha, null);
    assert.equal(wrongTagRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(wrongTagRes.invalidProofs.length, 1);
    assert.match(wrongTagRes.invalidProofs[0].detail, /tag identity does not equal proof identity/u);

    // Negative control 2b: ref name shaA pointing to tag built for shaB, plus non-tag commit ref and malformed ref.
    const mismatchRepo = initTempRepo(t, 'nightly-mismatch-ref-');
    const commitA = commitFiles(mismatchRepo, {'src/a.js': 'export const a = 1;\n'});
    const commitB = commitFiles(mismatchRepo, {'src/b.js': 'export const b = 2;\n'});
    const validForB = validV1CorpusReceipt(commitB, '2026-12-18T02:00:00.000Z');
    writeRawTag(
      mismatchRepo,
      `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${commitA}`,
      buildTagBody({proofId: PROOF.CORPUS_FULL, sha: commitB, receipt: validForB}),
    );
    execGit(['-C', mismatchRepo, 'update-ref', `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${commitB}`, commitB]);
    execGit(['-C', mismatchRepo, 'update-ref', `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/not-a-sha`, commitB]);
    const mismatchRes = summarizeProofFreshness({
      now: NOW, repoRoot: mismatchRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(mismatchRes.lastCleanProofSha, null);
    assert.equal(mismatchRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(mismatchRes.invalidProofs.length, 3);
    assert.ok(mismatchRes.invalidProofs.some((p) => p.reason === 'invalid-proof-ref'));
    assert.ok(mismatchRes.invalidProofs.some((p) => p.detail.includes('does not point to an annotated tag')));
    assert.ok(mismatchRes.invalidProofs.some((p) => p.detail.includes('tag target does not equal subject SHA')));

    // Negative control 3a: missing producer.
    const noProducer = structuredClone(validV1CorpusReceipt(SHA_A, '2026-12-18T02:00:00.000Z'));
    noProducer.producer = {};
    const noProducerRes = summarizeProofFreshness({now: NOW, proofReceipts: [noProducer]});
    assert.equal(noProducerRes.lastCleanProofSha, null);
    assert.equal(noProducerRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.match(noProducerRes.invalidProofs[0].detail, /receipt producer is missing/u);

    // Negative control 3b: missing reusedProofs array must fail (NOT turn into empty citation list!).
    const noReused = structuredClone(validV1CorpusReceipt(SHA_A, '2026-12-18T02:00:00.000Z'));
    delete noReused.execution.summary.reusedProofs;
    const noReusedRes = summarizeProofFreshness({now: NOW, proofReceipts: [noReused]});
    assert.equal(noReusedRes.lastCleanProofSha, null);
    assert.equal(noReusedRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(noReusedRes.incompleteCitations.length, 1);
    assert.equal(noReusedRes.incompleteCitations[0].reason, 'invalid-reused-proofs');

    // Negative control 3c: missing/unresolvable cited proof fails offline with zero network calls.
    const missingCitationRelease = validV1ReleaseReceipt(SHA_A, '2026-12-18T02:00:00.000Z', {
      citedCorpusOid: 'e'.repeat(40),
    });
    const missingCiteRes = summarizeProofFreshness({
      now: NOW, proofReceipts: [missingCitationRelease], git: makeNoNetworkGitSpy().git,
    });
    assert.equal(missingCiteRes.lastCleanProofSha, null);
    assert.equal(missingCiteRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(missingCiteRes.incompleteCitations.length, 1);
    assert.equal(missingCiteRes.incompleteCitations[0].reason, 'cited-proof-unavailable');

    // Negative control 3d: incomplete corpus coverage on a real local commit fails subjectCorpusFiles check.
    const corpusRepo = initTempRepo(t, 'nightly-corpus-short-');
    const corpusSha = commitFiles(corpusRepo, {
      'test/unit/one.test.js': 'export const one = 1;\n',
      'test/unit/two.test.js': 'export const two = 2;\n',
    });
    const shortReceipt = validV1CorpusReceipt(corpusSha, '2026-12-18T02:00:00.000Z', {
      planned: 1, executed: 1,
    });
    writeRawTag(
      corpusRepo,
      `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${corpusSha}`,
      buildTagBody({proofId: PROOF.CORPUS_FULL, sha: corpusSha, receipt: shortReceipt}),
    );
    const shortRes = summarizeProofFreshness({
      now: NOW, repoRoot: corpusRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(shortRes.lastCleanProofSha, null);
    assert.equal(shortRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.match(shortRes.invalidProofs[0].detail, /does not cover the subject corpus/u);

    // Negative control 3e: future completedAt timestamp rejected.
    const futureReceipt = validV1CorpusReceipt(SHA_B, '2026-12-18T08:00:00.000Z');
    const futureRes = summarizeProofFreshness({now: NOW, proofReceipts: [futureReceipt]});
    assert.equal(futureRes.lastCleanProofSha, null);
    assert.equal(futureRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(futureRes.invalidProofs[0].reason, 'future-completion-time');
  });

test('service identities resolve independently from normalized effective paths including explicit default paths with trailing slashes and fail closed when absent',
  (t) => {
    const customRoot = makeTempDir(t, 'nightly-role-uids-');
    const customAdm = path.join(customRoot, 'adm');
    const customObs = path.join(customRoot, 'obs');
    const customCust = path.join(customRoot, 'cust');
    for (const dir of [customAdm, customObs, customCust]) fs.mkdirSync(dir, {mode: 0o700});
    const callerUid = process.getuid();
    const uidMap = {'lagrange-admission': 991, 'lagrange-observer': 992, 'lagrange-evidence': 993};
    const lookupUid = (account) => uidMap[account] ?? null;
    const presentStat = () => ({isDirectory: () => true});
    const allowAccess = () => {};

    // 1. Explicit default paths (exact AND with trailing slashes) resolve service-account UIDs via CLI & API.
    const parsedExact = parseNightlyCoverageStatusArgs([
      '--admissions', NIGHTLY_ADMISSIONS_DIRECTORY,
      '--observations', `${NIGHTLY_OBSERVATIONS_DIRECTORY}/`,
      '--custody', `${NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY}/`,
    ]);
    assert.equal(parsedExact.ok, true);
    assert.equal(Object.hasOwn(parsedExact, 'usingDefaultPaths'), false);

    const cliExplicitDefault = runNightlyCoverageStatusCli(
      [
        '--admissions', `${NIGHTLY_ADMISSIONS_DIRECTORY}/`,
        '--observations', `${NIGHTLY_OBSERVATIONS_DIRECTORY}/`,
        '--custody', `${NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY}/`,
        '--lookback', '1',
      ],
      {
        now: NOW,
        readGitProofs: false,
        statFn: presentStat,
        accessFn: allowAccess,
        lookupUid,
      },
    );
    assert.equal(cliExplicitDefault.exitCode, 0);
    assert.equal(cliExplicitDefault.report.controllerState, CONTROLLER_STATE.COMMISSIONED);
    assert.deepEqual(cliExplicitDefault.report.controllerAccess.resolvedUids, {
      admissionUid: 991, observerUid: 992, evidenceUid: 993,
    });
    assert.deepEqual(cliExplicitDefault.report.controllerAccess.defaultPaths, {
      admission: true, observations: true, custody: true,
    });

    // 2. Mixed paths resolve EACH role independently from its own effective path!
    const mixedCustomAdmDefaultObs = resolveNightlyRoleUids({
      admissionDirectory: customAdm,
      observationsDirectory: `${NIGHTLY_OBSERVATIONS_DIRECTORY}/`,
      custodyDirectory: customCust,
      lookupUid,
    });
    assert.equal(mixedCustomAdmDefaultObs.ok, true);
    assert.deepEqual(mixedCustomAdmDefaultObs.resolvedUids, {
      admissionUid: callerUid, observerUid: 992, evidenceUid: callerUid,
    });
    assert.deepEqual(mixedCustomAdmDefaultObs.defaultPaths, {
      admission: false, observations: true, custody: false,
    });

    const mixedDefaultAdmCustomOthers = inspectNightlyControllerAccess({
      admissionDirectory: `${NIGHTLY_ADMISSIONS_DIRECTORY}/`,
      observationsDirectory: customObs,
      custodyDirectory: customCust,
      statFn: presentStat,
      accessFn: allowAccess,
      lookupUid,
    });
    assert.equal(mixedDefaultAdmCustomOthers.state, CONTROLLER_STATE.COMMISSIONED);
    assert.deepEqual(mixedDefaultAdmCustomOthers.resolvedUids, {
      admissionUid: 991, observerUid: callerUid, evidenceUid: callerUid,
    });

    // 3. Missing service account on an explicit default path fails closed (NEVER falls back to process.getuid()).
    const missingAccountAccess = readNightlyCoverageStatus({
      now: NOW,
      lookbackNights: 1,
      admissionDirectory: `${NIGHTLY_ADMISSIONS_DIRECTORY}/`,
      observationsDirectory: NIGHTLY_OBSERVATIONS_DIRECTORY,
      custodyDirectory: NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
      statFn: presentStat,
      accessFn: allowAccess,
      lookupUid: (account) => (account === 'lagrange-observer' ? null : uidMap[account]),
    });
    assert.equal(missingAccountAccess.controllerState, CONTROLLER_STATE.UNREADABLE);
    assert.equal(missingAccountAccess.controllerAccess.reason, 'controller-account-unavailable');
    assert.deepEqual(missingAccountAccess.controllerAccess.resolvedUids, {
      admissionUid: null, observerUid: null, evidenceUid: null,
    });
    assert.deepEqual(missingAccountAccess.nights, []);
    assert.match(missingAccountAccess.controllerAccess.detail, /lagrange-observer/u);
  });

test('duplicate and contended catch-up resolve distinct role UIDs from effective paths and never weaken ownership checks',
  async (t) => {
    if (process.platform !== 'linux') return;
    const root = makeTempDir(t, 'nightly-catchup-uids-');
    const admissions = path.join(root, 'admissions');
    const observations = path.join(root, 'observations');
    const locks = path.join(root, 'locks');
    for (const dir of [admissions, observations, locks]) fs.mkdirSync(dir, {mode: 0o700});
    const approval = path.join(root, 'reviewed-main-sha');
    fs.writeFileSync(approval, `${SHA_A}\n`, {mode: 0o600});
    const uid = process.getuid();
    const date = '2026-12-18';
    const phases = {
      corpus: {outcome: 'complete', reason: 'validated-corpus-execution'},
      static: {outcome: 'complete', reason: 'validated-static-evidence'},
      models: {outcome: 'complete', reason: 'validated-model-evidence'},
      physical: {outcome: 'complete', reason: 'validated-physical-evidence'},
      cleanup: {outcome: 'complete', reason: 'resources-released'},
    };
    const admission = freezeNightlyAdmission({
      directory: admissions, approval, ownerUid: uid, approvalUid: uid,
      mainSha: () => SHA_A, now: () => new Date(`${date}T00:05:00.000Z`),
    });
    const closedObservation = closeNightlyObservation({
      directory: observations, admission, ownerUid: uid,
      observedAt: `${date}T00:35:00.000Z`, phases,
    });
    const inWindow = () => new Date(`${date}T01:30:00.000Z`);

    // 1. Missing service accounts on default controller paths fail closed before touching disk.
    await assert.rejects(() => runNightlyCatchUp({
      directory: `${NIGHTLY_ADMISSIONS_DIRECTORY}/`,
      observationsDirectory: `${NIGHTLY_OBSERVATIONS_DIRECTORY}/`,
      now: inWindow,
      lookupUid: () => null,
    }), (error) => {
      assert.equal(error.code, 'nightly-catchup-account-unavailable');
      assert.deepEqual(error.accounts, ['lagrange-admission', 'lagrange-observer']);
      return true;
    });

    await assert.rejects(() => runNightlyCatchUp({
      directory: admissions,
      observationsDirectory: `${NIGHTLY_OBSERVATIONS_DIRECTORY}/`,
      lockDirectory: locks,
      now: inWindow,
      lookupUid: () => null,
    }), (error) => {
      assert.equal(error.code, 'nightly-catchup-account-unavailable');
      assert.deepEqual(error.accounts, ['lagrange-observer']);
      return true;
    });

    // 2. Ownership checks are NOT weakened: real filesystem read fails closed when observerUid != owner.
    await assert.rejects(() => runNightlyCatchUp({
      directory: admissions,
      observationsDirectory: observations,
      lockDirectory: locks,
      approval,
      ownerUid: uid,
      approvalUid: uid,
      observerUid: uid + 1,
      now: inWindow,
      mainSha: () => SHA_A,
    }), /nightly-admission-directory-untrusted/u);

    // Same fail-closed ownership check under a contended live-PID lock!
    const lockFile = path.join(locks, `${date}.catchup.lock`);
    const writeLiveLock = () => fs.writeFileSync(lockFile, JSON.stringify({
      pid: process.pid, date, acquiredAt: `${date}T01:00:00.000Z`,
    }) + '\n', {mode: 0o600});
    writeLiveLock();
    await assert.rejects(() => runNightlyCatchUp({
      directory: admissions,
      observationsDirectory: observations,
      lockDirectory: locks,
      approval,
      ownerUid: uid,
      approvalUid: uid,
      observerUid: uid + 1,
      now: inWindow,
      mainSha: () => SHA_A,
    }), /nightly-admission-directory-untrusted/u);
    fs.unlinkSync(lockFile);

    // Mismatched admission ownerUid fails closed on assertNightlyDirectory immediately.
    await assert.rejects(() => runNightlyCatchUp({
      directory: admissions,
      observationsDirectory: observations,
      lockDirectory: locks,
      ownerUid: uid + 1,
      observerUid: uid,
      now: inWindow,
    }), /nightly-admission-directory-untrusted/u);

    // 3. Distinct role UIDs resolved from effective paths: real admission/lock ownership checked with
    // caller UID (custom admissions dir) while default observations dir resolves observerUid=992!
    const distinctObserverUid = uid === 992 ? 993 : 992;
    const distinctAdmissionUid = uid === 991 ? 994 : 991;
    const obsCalls = [];
    const lookupDistinct = (account) => (
      account === 'lagrange-observer' ? distinctObserverUid : distinctAdmissionUid
    );
    const spyReadObservation = (params) => {
      obsCalls.push(params);
      assert.equal(params.ownerUid, distinctObserverUid);
      assert.notEqual(params.ownerUid, uid);
      return closedObservation;
    };

    const duplicateReuse = await runNightlyCatchUp({
      directory: admissions,
      observationsDirectory: `${NIGHTLY_OBSERVATIONS_DIRECTORY}/`,
      lockDirectory: locks,
      approval,
      approvalUid: uid,
      now: inWindow,
      mainSha: () => assert.fail('duplicate replay must not query canonical main'),
      lookupUid: lookupDistinct,
      readObservation: spyReadObservation,
      observe: () => assert.fail('duplicate replay must never re-execute'),
    });
    assert.equal(duplicateReuse.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(duplicateReuse.reason, NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED);
    assert.equal(duplicateReuse.duplicatePrevented, true);
    assert.deepEqual(duplicateReuse.observation, closedObservation);
    assert.equal(obsCalls.length, 1);
    assert.equal(obsCalls[0].ownerUid, distinctObserverUid);

    // Contended live-PID lock with distinct role UIDs passes exact distinct observerUid too.
    writeLiveLock();
    const contendedReuse = await runNightlyCatchUp({
      directory: admissions,
      observationsDirectory: NIGHTLY_OBSERVATIONS_DIRECTORY,
      lockDirectory: locks,
      approval,
      approvalUid: uid,
      now: inWindow,
      mainSha: () => assert.fail('contended lock replay must not query canonical main'),
      lookupUid: lookupDistinct,
      readObservation: spyReadObservation,
      observe: () => assert.fail('contended lock must never re-execute'),
    });
    fs.unlinkSync(lockFile);
    assert.equal(contendedReuse.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(contendedReuse.reason, NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED);
    assert.equal(contendedReuse.duplicatePrevented, true);
    assert.deepEqual(contendedReuse.observation, closedObservation);
    assert.equal(obsCalls.length, 2);
    assert.equal(obsCalls[1].ownerUid, distinctObserverUid);

    // Matching real filesystem owner succeeds on both duplicate replay and contended lock.
    const realReplay = await runNightlyCatchUp({
      directory: admissions, observationsDirectory: observations, lockDirectory: locks,
      approval, ownerUid: uid, approvalUid: uid, observerUid: uid, now: inWindow,
    });
    assert.equal(realReplay.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(realReplay.reason, NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED);
    writeLiveLock();
    const realContended = await runNightlyCatchUp({
      directory: admissions, observationsDirectory: observations, lockDirectory: locks,
      approval, ownerUid: uid, approvalUid: uid, observerUid: uid, now: inWindow,
    });
    fs.unlinkSync(lockFile);
    assert.equal(realContended.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(realContended.reason, NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED);

    // Trailing slashes on real existing directories normalize cleanly without tripping assertNightlyDirectory.
    const custody = path.join(root, 'custody');
    fs.mkdirSync(custody, {mode: 0o700});
    const canonicalStatus = readNightlyCoverageStatus({
      now: inWindow,
      lookbackNights: 1,
      admissionDirectory: admissions,
      observationsDirectory: observations,
      custodyDirectory: custody,
      checkCustody: false,
      repoRoot: REPO_ROOT,
      readGitProofs: false,
      proofReceipts: [],
    });
    const trailingSlashStatus = readNightlyCoverageStatus({
      now: inWindow,
      lookbackNights: 1,
      admissionDirectory: `${admissions}/`,
      observationsDirectory: `${observations}/`,
      custodyDirectory: `${custody}/`,
      checkCustody: false,
      repoRoot: REPO_ROOT,
      readGitProofs: false,
      proofReceipts: [],
    });
    assert.equal(trailingSlashStatus.controllerState, CONTROLLER_STATE.COMMISSIONED);
    assert.equal(trailingSlashStatus.controllerAccess.admissionDirectory, admissions);
    assert.equal(trailingSlashStatus.controllerAccess.observationsDirectory, observations);
    assert.equal(trailingSlashStatus.controllerAccess.custodyDirectory, custody);
    assert.equal(trailingSlashStatus.nights[0].sha, SHA_A);
    assert.equal(trailingSlashStatus.nights[0].admittedAt, admission.admittedAt);
    assert.equal(trailingSlashStatus.nights[0].observedAt, closedObservation.observedAt);
    assert.equal(trailingSlashStatus.nights[0].cleanup.confirmed, true);
    assert.deepEqual(trailingSlashStatus.nights[0], canonicalStatus.nights[0]);

    const trailingSlashReplay = await runNightlyCatchUp({
      directory: `${admissions}/`, observationsDirectory: `${observations}/`,
      lockDirectory: `${locks}/`, approval, ownerUid: uid, approvalUid: uid,
      observerUid: uid, now: inWindow,
    });
    assert.equal(trailingSlashReplay.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(trailingSlashReplay.reason, NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED);

    // Symlinked directory passed with a trailing slash MUST still fail closed (never dereferenced!).
    const symlinkAdmissions = path.join(root, 'admissions-link');
    fs.symlinkSync(admissions, symlinkAdmissions);
    const symlinkAccess = inspectNightlyControllerAccess({
      admissionDirectory: `${symlinkAdmissions}/`,
      observationsDirectory: `${observations}/`,
      custodyDirectory: `${custody}/`,
    });
    assert.equal(symlinkAccess.state, CONTROLLER_STATE.UNREADABLE);
    assert.equal(symlinkAccess.reason, 'controller-directory-unreadable');

    const symlinkStatus = readNightlyCoverageStatus({
      now: inWindow,
      lookbackNights: 1,
      admissionDirectory: `${symlinkAdmissions}/`,
      observationsDirectory: `${observations}/`,
      custodyDirectory: `${custody}/`,
      checkCustody: false,
      repoRoot: REPO_ROOT,
      readGitProofs: false,
      proofReceipts: [],
    });
    assert.equal(symlinkStatus.controllerState, CONTROLLER_STATE.UNREADABLE);

    await assert.rejects(
      () => runNightlyCatchUp({
        directory: `${symlinkAdmissions}/`, observationsDirectory: `${observations}/`,
        lockDirectory: `${locks}/`, approval, ownerUid: uid, approvalUid: uid,
        observerUid: uid, now: inWindow,
      }),
      /nightly-admission-directory-untrusted/u,
    );
  });

test('cited future-dated proofs are rejected transitively across exact, identity, v2, and explicit receipts while preserving unrelated valid proofs',
  (t) => {
    // 1. Repo with valid past proof on commit A AND past release citing future corpus on commit B.
    const mixedRepo = initTempRepo(t, 'nightly-future-cited-mixed-');
    const commitA = commitFiles(mixedRepo, {'src/a.js': 'export const a = 1;\n'});
    const commitB = commitFiles(mixedRepo, {'src/b.js': 'export const b = 2;\n'});
    const validCorpusA = validV1CorpusReceipt(commitA, '2026-12-17T18:00:00.000Z');
    writeRawTag(
      mixedRepo,
      `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${commitA}`,
      buildTagBody({proofId: PROOF.CORPUS_FULL, sha: commitA, receipt: validCorpusA}),
    );
    const futureCorpusB = validV1CorpusReceipt(commitB, '2026-12-18T08:00:00.000Z');
    const futureCorpusBOid = writeRawTag(
      mixedRepo,
      `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${commitB}`,
      buildTagBody({proofId: PROOF.CORPUS_FULL, sha: commitB, receipt: futureCorpusB}),
    );
    const pastReleaseB = validV1ReleaseReceipt(commitB, '2026-12-18T02:00:00.000Z', {
      citedCorpusOid: futureCorpusBOid, digest: IDENTITY_DIGEST,
    });
    const pastReleaseBOid = writeRawTag(
      mixedRepo,
      `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/${commitB}`,
      buildTagBody({proofId: PROOF.RELEASE_FULL, sha: commitB, receipt: pastReleaseB}),
    );
    execGit([
      '-C', mixedRepo, 'update-ref',
      `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/identity/${IDENTITY_DIGEST}`, pastReleaseBOid,
    ]);
    const mixedRes = summarizeProofFreshness({
      now: NOW, repoRoot: mixedRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(mixedRes.lastCleanProofSha, commitA);
    assert.equal(mixedRes.lastQualifiedProofSha, commitA);
    assert.equal(mixedRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(mixedRes.invalidProofs.length, 3);
    assert.ok(mixedRes.invalidProofs.every((entry) => entry.reason === 'future-completion-time'));
    assert.equal(mixedRes.incompleteCitations.length, 2);
    const expectedDetail =
      `cited proof ${PROOF.CORPUS_FULL} (${futureCorpusBOid}) completion time is in the future`;
    for (const cited of mixedRes.incompleteCitations) {
      assert.equal(cited.proofId, PROOF.RELEASE_FULL);
      assert.equal(cited.reason, 'future-completion-time');
      assert.equal(cited.detail, expectedDetail);
    }

    // 2. Repo with ONLY a past release citing a future corpus supplies NO clean or qualified SHA.
    const onlyFutureRepo = initTempRepo(t, 'nightly-future-cited-only-');
    const soloSha = commitFiles(onlyFutureRepo, {'src/solo.js': 'export const solo = 1;\n'});
    const soloFutureCorpusOid = writeRawTag(
      onlyFutureRepo,
      `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${soloSha}`,
      buildTagBody({
        proofId: PROOF.CORPUS_FULL, sha: soloSha,
        receipt: validV1CorpusReceipt(soloSha, '2026-12-18T09:00:00.000Z'),
      }),
    );
    writeRawTag(
      onlyFutureRepo,
      `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/${soloSha}`,
      buildTagBody({
        proofId: PROOF.RELEASE_FULL, sha: soloSha,
        receipt: validV1ReleaseReceipt(soloSha, '2026-12-18T01:00:00.000Z', {
          citedCorpusOid: soloFutureCorpusOid,
        }),
      }),
    );
    const soloRes = summarizeProofFreshness({
      now: NOW, repoRoot: onlyFutureRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(soloRes.lastCleanProofSha, null);
    assert.equal(soloRes.lastCleanProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(soloRes.lastQualifiedProofSha, null);
    assert.equal(soloRes.lastQualifiedProofStatus, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(soloRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(soloRes.incompleteCitations.length, 1);
    assert.equal(soloRes.incompleteCitations[0].reason, 'future-completion-time');
    assert.ok(soloRes.incompleteCitations[0].detail.includes(soloFutureCorpusOid));

    // 3. Past-dated v2 qualified release citing a future-dated qualified corpus is rejected too.
    const v2FutureRepo = initTempRepo(t, 'nightly-v2-future-cited-');
    const {
      sha: v2Sha, corpusOid: v2FutureCorpusOid, releaseReceipt: v2PastRelease,
    } = buildV2ReleaseFixture(v2FutureRepo, {corpusCompletedAt: '2026-12-18T09:00:00.000Z'});
    writeRawTag(
      v2FutureRepo,
      `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/${v2Sha}`,
      buildTagBody({proofId: PROOF.RELEASE_FULL, sha: v2Sha, receipt: v2PastRelease}),
    );
    const v2FutureRes = summarizeProofFreshness({
      now: NOW, repoRoot: v2FutureRepo, readGitProofs: true, git: makeNoNetworkGitSpy().git,
    });
    assert.equal(v2FutureRes.lastCleanProofSha, null);
    assert.equal(v2FutureRes.lastQualifiedProofSha, null);
    assert.equal(v2FutureRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(v2FutureRes.incompleteCitations.length, 1);
    assert.equal(v2FutureRes.incompleteCitations[0].reason, 'future-completion-time');
    assert.ok(v2FutureRes.incompleteCitations[0].detail.includes(v2FutureCorpusOid));

    // 4. Explicit proofReceipts (no repoRoot) also reject past release citing future corpus while
    // preserving an unrelated valid past proof.
    const explicitValidA = validV1CorpusReceipt(SHA_A, '2026-12-17T18:00:00.000Z');
    const explicitFutureCorpusB = validV1CorpusReceipt(SHA_B, '2026-12-18T08:00:00.000Z');
    const explicitFutureBody = buildTagBody({
      proofId: PROOF.CORPUS_FULL, sha: SHA_B, receipt: explicitFutureCorpusB,
    });
    const explicitFutureOid = createHash('sha1')
      .update(`tag ${Buffer.byteLength(explicitFutureBody, 'utf8')}\0`)
      .update(explicitFutureBody, 'utf8').digest('hex');
    const explicitPastReleaseB = validV1ReleaseReceipt(SHA_B, '2026-12-18T02:00:00.000Z', {
      citedCorpusOid: explicitFutureOid,
    });
    const explicitRes = summarizeProofFreshness({
      now: NOW,
      proofReceipts: [
        explicitValidA,
        {objectSha: explicitFutureOid, objectBody: explicitFutureBody},
        explicitPastReleaseB,
      ],
      git: makeNoNetworkGitSpy().git,
    });
    assert.equal(explicitRes.lastCleanProofSha, SHA_A);
    assert.equal(explicitRes.lastQualifiedProofSha, SHA_A);
    assert.equal(explicitRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(explicitRes.incompleteCitations.length, 1);
    assert.equal(explicitRes.incompleteCitations[0].reason, 'future-completion-time');
    assert.ok(explicitRes.incompleteCitations[0].detail.includes(explicitFutureOid));
  });

test('partial-clone missing-object reads stay strictly offline with zero lazy promisor fetches',
  (t) => {
    if (process.platform !== 'linux') return;
    const root = makeTempDir(t, 'nightly-partial-clone-');
    const bare = path.join(root, 'origin.git');
    const work = path.join(root, 'work');
    const partialBlob = path.join(root, 'partial-blob');
    const partialTree = path.join(root, 'partial-tree');
    const spyLog = path.join(root, 'uploadpack.log');
    const spyBin = path.join(root, 'spy-upload-pack.sh');
    fs.writeFileSync(
      spyBin,
      `#!/bin/sh\necho "CALLED $*" >> "${spyLog}"\nexec git-upload-pack "$@"\n`,
      {mode: 0o755},
    );

    execGit(['init', '--bare', '-q', bare]);
    execGit(['-C', bare, 'config', 'uploadpack.allowFilter', 'true']);
    execGit(['init', '-q', '-b', 'main', work]);
    const sha1 = commitFiles(work, {
      'test/shards/convergence-probes.txt': 'test/unit/probe.test.js\n',
      'test/unit/one.test.js': 'export const one = 1;\n',
      'src/alpha.js': 'export const alpha = 1;\n',
    }, '2026-12-17T00:00:00Z', 'base commit');
    const sha2 = commitFiles(work, {
      'src/beta.js': 'export const beta = 2;\n',
    }, '2026-12-17T12:00:00Z', 'behavioral change');
    const missingBlobOid = execGit(
      ['-C', work, 'rev-parse', `${sha2}:src/beta.js`], {encoding: 'utf8'},
    ).trim();
    const proofRefName = `refs/lagrange-proofs/${PROOF.CORPUS_FULL}/${sha1}`;
    writeRawTag(
      work, proofRefName,
      buildTagBody({
        proofId: PROOF.CORPUS_FULL, sha: sha1,
        receipt: validV1CorpusReceipt(sha1, '2026-12-17T20:00:00.000Z'),
      }),
    );
    execGit(['-C', work, 'remote', 'add', 'origin', bare]);
    execGit(['-C', work, 'push', '-q', 'origin', 'main', proofRefName]);

    // Clone partial repos and materialize the proof ref BEFORE wiring the upload-pack spy.
    execGit(['clone', '-q', '--filter=blob:none', '--no-checkout', `file://${bare}`, partialBlob]);
    execGit(['-C', partialBlob, 'fetch', '-q', '--no-tags', 'origin',
      `${proofRefName}:${proofRefName}`]);
    execGit(['clone', '-q', '--filter=tree:0', '--no-checkout', `file://${bare}`, partialTree]);
    execGit(['-C', partialBlob, 'config', 'remote.origin.uploadpack', spyBin]);
    execGit(['-C', partialTree, 'config', 'remote.origin.uploadpack', spyBin]);

    // 1. Proof freshness hits missing promisor blob (convergence-probes.txt): fails closed, 0 fetches.
    const freshness = summarizeProofFreshness({
      now: NOW, repoRoot: partialBlob, readGitProofs: true,
    });
    assert.equal(freshness.lastCleanProofSha, null);
    assert.equal(freshness.lastQualifiedProofSha, null);
    assert.equal(freshness.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(freshness.invalidProofs.length, 1);
    assert.match(freshness.invalidProofs[0].detail, /subject-corpus-unreadable/u);
    assert.equal(fs.existsSync(spyLog), false);

    // 2. Outstanding changes on blob:none partial clone succeeds locally with 0 fetches.
    const blobChanges = summarizeOutstandingChanges({
      now: NOW, repoRoot: partialBlob, baseProofSha: sha1, headSha: sha2,
    });
    assert.equal(blobChanges.state, NIGHTLY_FRESHNESS_STATE.KNOWN);
    assert.equal(blobChanges.hasBehavioralChanges, true);
    assert.deepEqual(blobChanges.behavioralPaths, ['src/beta.js']);
    assert.equal(fs.existsSync(spyLog), false);

    // 3. Outstanding changes on tree:0 partial clone fails closed to unknown with 0 fetches.
    const treeChanges = summarizeOutstandingChanges({
      now: NOW, repoRoot: partialTree, baseProofSha: sha1, headSha: sha2,
    });
    assert.equal(treeChanges.state, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
    assert.equal(treeChanges.reason, NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_UNAVAILABLE);
    assert.equal(fs.existsSync(spyLog), false);

    // 4. Proof ref pointing directly to a missing promisor blob fails closed with 0 fetches
    // and diagnoses the unreadable object explicitly without aborting the whole ref scan.
    const missingRefPath = path.join(
      partialBlob, '.git', 'refs', 'lagrange-proofs', PROOF.CORPUS_FULL, sha2,
    );
    fs.mkdirSync(path.dirname(missingRefPath), {recursive: true});
    fs.writeFileSync(missingRefPath, `${missingBlobOid}\n`);
    const missingObjRes = summarizeProofFreshness({
      now: NOW, repoRoot: partialBlob, readGitProofs: true,
    });
    assert.equal(missingObjRes.lastCleanProofSha, null);
    assert.equal(missingObjRes.lastQualifiedProofSha, null);
    assert.equal(missingObjRes.citationStatus, NIGHTLY_CITATION_STATUS.INCOMPLETE);
    assert.equal(missingObjRes.invalidProofs.length, 2);
    assert.ok(
      missingObjRes.invalidProofs.some(
        (entry) => entry.sha === sha2 && /unreadable in local git store/u.test(entry.detail),
      ),
      'missing promisor object ref must be diagnosed individually without aborting ref scan',
    );
    assert.equal(fs.existsSync(spyLog), false);

    // 5. Positive control: omitting GIT_NO_LAZY_FETCH/GIT_ALLOW_PROTOCOL WOULD invoke the spy!
    const lazyControl = spawnGit(['show', `${sha1}:test/shards/convergence-probes.txt`], {
      cwd: partialBlob, encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      },
    });
    assert.equal(lazyControl.status, 0);
    assert.equal(fs.existsSync(spyLog), true);
  });

test('mismatched effective writer UID refuses before creating locks, unlinking stale locks, or linking admissions while preserving distinct role reads',
  async (t) => {
    if (process.platform !== 'linux') return;
    const uid = process.getuid();
    const mismatchedUid = uid === 0 ? 1 : 0;
    const date = '2026-12-18';
    const inWindow = () => new Date(`${date}T01:30:00.000Z`);
    const workers = [{name: 'worker-a', roles: ['corpus', 'static', 'models']}];
    const workerStates = {
      'worker-a': {
        reachable: true, busy: false,
        telemetry: {state: 'ok', cpuCelsius: 45, nvmeCelsius: 35},
      },
    };

    // Pure helper contract: throws typed error on mismatch or invalid UIDs.
    assert.doesNotThrow(() => assertEffectiveAdmissionWriterUid(uid, uid));
    for (const [expected, actual] of [[991, 0], [991, null], [991, -1], [null, 0]]) {
      assert.throws(() => assertEffectiveAdmissionWriterUid(expected, actual), (err) => {
        assert.equal(err.code, 'nightly-catchup-writer-uid-mismatch');
        assert.equal(err.expectedOwnerUid, expected);
        assert.equal(err.effectiveUid, actual);
        return true;
      });
    }

    // 1. Empty admission + lock dirs: mismatched effectiveUid refuses before any side effects.
    const root = makeTempDir(t, 'nightly-writer-uid-');
    const admissions = path.join(root, 'admissions');
    const observations = path.join(root, 'observations');
    const locks = path.join(root, 'locks');
    for (const dir of [admissions, observations, locks]) fs.mkdirSync(dir, {mode: 0o700});
    const approval = path.join(root, 'reviewed-main-sha');
    fs.writeFileSync(approval, `${SHA_A}\n`, {mode: 0o600});
    let mainShaCalls = 0;
    let observeCalls = 0;

    await assert.rejects(() => runNightlyCatchUp({
      directory: admissions, observationsDirectory: observations, lockDirectory: locks,
      approval, ownerUid: uid, approvalUid: uid, observerUid: uid, effectiveUid: mismatchedUid,
      now: inWindow, workers, workerStates,
      mainSha: () => {
        mainShaCalls += 1;
        return SHA_A;
      },
      observe: () => {
        observeCalls += 1;
        return null;
      },
    }), (error) => {
      assert.equal(error.code, 'nightly-catchup-writer-uid-mismatch');
      assert.equal(error.expectedOwnerUid, uid);
      assert.equal(error.effectiveUid, mismatchedUid);
      return true;
    });
    assert.deepEqual(fs.readdirSync(locks), []);
    assert.deepEqual(fs.readdirSync(admissions), []);
    assert.equal(mainShaCalls, 0);
    assert.equal(observeCalls, 0);

    // Subsequent legitimate run with matching effectiveUid succeeds cleanly (unobstructed).
    const admitted = await runNightlyCatchUp({
      directory: admissions, observationsDirectory: observations, lockDirectory: locks,
      approval, ownerUid: uid, approvalUid: uid, observerUid: uid, effectiveUid: uid,
      now: inWindow, workers, workerStates, mainSha: () => SHA_A,
    });
    assert.equal(admitted.decision, NIGHTLY_CATCHUP_DECISION.ADMIT);
    assert.equal(admitted.admitted, true);
    assert.equal(admitted.sha, SHA_A);
    assert.deepEqual(fs.readdirSync(admissions), [`${date}.json`]);
    assert.deepEqual(fs.readdirSync(locks), []);

    // 2. Dead-PID stale lock present: mismatched effectiveUid MUST NOT remove or modify it.
    const admissions2 = path.join(root, 'admissions-stale');
    const locks2 = path.join(root, 'locks-stale');
    for (const dir of [admissions2, locks2]) fs.mkdirSync(dir, {mode: 0o700});
    const exitedChild = spawnSync(process.execPath, ['-e', '']);
    const deadPid = exitedChild.pid;
    assert.ok(Number.isSafeInteger(deadPid) && deadPid > 1);
    assert.throws(() => process.kill(deadPid, 0), {code: 'ESRCH'});
    const staleLockPath = path.join(locks2, `${date}.catchup.lock`);
    const stalePayload = JSON.stringify({
      pid: deadPid, date, acquiredAt: `${date}T00:15:00.000Z`,
    }) + '\n';
    fs.writeFileSync(staleLockPath, stalePayload, {mode: 0o600});
    const beforeStat = fs.lstatSync(staleLockPath, {bigint: true});

    await assert.rejects(() => runNightlyCatchUp({
      directory: admissions2, observationsDirectory: observations, lockDirectory: locks2,
      approval, ownerUid: uid, approvalUid: uid, observerUid: uid, effectiveUid: mismatchedUid,
      now: inWindow, workers, workerStates,
      mainSha: () => assert.fail('mismatched writer must never query canonical main'),
      observe: () => assert.fail('mismatched writer must never execute'),
    }), (error) => {
      assert.equal(error.code, 'nightly-catchup-writer-uid-mismatch');
      assert.equal(error.expectedOwnerUid, uid);
      assert.equal(error.effectiveUid, mismatchedUid);
      return true;
    });
    const afterStat = fs.lstatSync(staleLockPath, {bigint: true});
    assert.equal(afterStat.dev, beforeStat.dev);
    assert.equal(afterStat.ino, beforeStat.ino);
    assert.equal(fs.readFileSync(staleLockPath, 'utf8'), stalePayload);
    assert.deepEqual(fs.readdirSync(admissions2), []);

    // Matching effectiveUid cleans the dead-PID stale lock and admits cleanly.
    const recovered = await runNightlyCatchUp({
      directory: admissions2, observationsDirectory: observations, lockDirectory: locks2,
      approval, ownerUid: uid, approvalUid: uid, observerUid: uid, effectiveUid: uid,
      now: inWindow, workers, workerStates, mainSha: () => SHA_A,
    });
    assert.equal(recovered.decision, NIGHTLY_CATCHUP_DECISION.ADMIT);
    assert.equal(recovered.admitted, true);
    assert.deepEqual(fs.readdirSync(locks2), []);

    // 3. Distinct role-aware reads (observerUid !== ownerUid) still succeed when effectiveUid === ownerUid.
    const distinctObserverUid = uid === 992 ? 993 : 992;
    const distinctObs = closeNightlyObservation({
      directory: observations, admission: admitted.admission, ownerUid: uid,
      observedAt: `${date}T01:40:00.000Z`,
      phases: {
        corpus: {outcome: 'complete', reason: 'validated-corpus-execution'},
        static: {outcome: 'complete', reason: 'validated-static-evidence'},
        models: {outcome: 'complete', reason: 'validated-model-evidence'},
        physical: {outcome: 'complete', reason: 'validated-physical-evidence'},
        cleanup: {outcome: 'complete', reason: 'resources-released'},
      },
    });
    const obsCalls = [];
    const distinctReplay = await runNightlyCatchUp({
      directory: admissions, observationsDirectory: `${NIGHTLY_OBSERVATIONS_DIRECTORY}/`,
      lockDirectory: locks, approval, approvalUid: uid, effectiveUid: uid, now: inWindow,
      lookupUid: (account) => (account === 'lagrange-observer' ? distinctObserverUid : uid),
      readObservation: (params) => {
        obsCalls.push(params);
        assert.equal(params.ownerUid, distinctObserverUid);
        return distinctObs;
      },
      mainSha: () => assert.fail('replay must not query canonical main'),
      observe: () => assert.fail('replay must not re-execute'),
    });
    assert.equal(distinctReplay.decision, NIGHTLY_CATCHUP_DECISION.VALID_REUSE);
    assert.equal(distinctReplay.reason, NIGHTLY_CATCHUP_REASON.ALREADY_COMPLETED);
    assert.equal(obsCalls.length, 1);
    assert.equal(obsCalls[0].ownerUid, distinctObserverUid);
  });

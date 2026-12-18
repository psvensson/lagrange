import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  OUTCOME,
  PROOF,
  RECEIPT_REF_ROOT,
  buildReceipt,
  defaultProducer,
  proofRef,
  recordProof,
  resolveProof,
} from '../../scripts/proof-authority.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {fetchNightlySource} from '../../scripts/nightly-lab-admission.js';
import {writeNightlyReceipt} from '../../scripts/solve/nightly-corpus-proof.js';
import {
  checkoutExecutionReport, writeTinyReleaseTailManifest,
} from './execution-report-fixture.js';

function git(cwd, ...args) {
  return execGit(args, {cwd, encoding: 'utf8'}).trim();
}

function disableAutoMaintenance(repoDir) {
  git(repoDir, 'config', 'maintenance.auto', 'false');
  git(repoDir, 'config', 'gc.auto', '0');
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-authority-'));
  const source = path.join(root, 'source');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(source);
  git(source, 'init', '--quiet');
  disableAutoMaintenance(source);
  git(source, 'config', 'user.name', 'Proof Fixture');
  git(source, 'config', 'user.email', 'proof@example.invalid');
  fs.writeFileSync(path.join(source, 'subject.txt'), 'subject\n');
  writeTinyReleaseTailManifest(source);
  git(source, 'add', '.');
  git(source, 'commit', '--quiet', '-m', 'subject');
  const sha = git(source, 'rev-parse', 'HEAD');
  git(root, 'init', '--bare', '--quiet', remote);
  disableAutoMaintenance(remote);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '--quiet', 'origin', 'HEAD:main');
  return {root, source, remote, sha};
}

test('proof identity is exact proof contract plus full immutable SHA', () => {
  const sha = 'a'.repeat(40);
  assert.equal(
    proofRef(PROOF.RELEASE_FULL, sha),
    `${RECEIPT_REF_ROOT}/${PROOF.RELEASE_FULL}/${sha}`,
  );
  assert.throws(() => proofRef(PROOF.RELEASE_FULL, 'abc'), /full commit SHA/u);
});

test('absent durable receipt is unproven, never guessed from workflow state', () => {
  const {source, sha} = fixture();
  const result = resolveProof({proofId: PROOF.RELEASE_FULL, sha, cwd: source});
  assert.equal(result.outcome, OUTCOME.UNPROVEN);
});

test('one recorded proof is reusable from another checkout and is not a release tag', () => {
  const {root, source, remote, sha} = fixture();
  const first = recordProof({
    proofId: PROOF.RELEASE_FULL,
    sha,
    cwd: source, report: checkoutExecutionReport(source),
    completedAt: '2026-09-11T18:00:00.000Z',
    now: Date.parse('2026-09-11T18:00:00.000Z'),
    producer: {kind: 'test-fixture', id: 'first-run'},
  });
  assert.equal(first.outcome, OUTCOME.PROVEN);
  assert.equal(first.reused, false);

  const ref = proofRef(PROOF.RELEASE_FULL, sha);
  const remoteLine = git(source, 'ls-remote', '--refs', 'origin', ref);
  assert.match(remoteLine, new RegExp(`${ref}$`, 'u'));
  assert.equal(git(source, 'ls-remote', '--tags', 'origin', `proof/*${sha}*`), '',
    'proof receipts do not pollute the release tag namespace');

  const other = path.join(root, 'other');
  git(root, 'clone', '--quiet', remote, other);
  const resolved = resolveProof({proofId: PROOF.RELEASE_FULL, sha, cwd: other});
  assert.equal(resolved.outcome, OUTCOME.PROVEN);
  assert.equal(resolved.receipt.subjectSha, sha);
  assert.equal(resolved.receipt.producer.id, 'first-run');
});

test('recording the same proof twice is idempotent and never rewrites the receipt', () => {
  const {source, sha} = fixture();
  const first = recordProof({
    proofId: PROOF.RELEASE_FULL, sha, cwd: source, report: checkoutExecutionReport(source),
    completedAt: '2026-09-11T18:00:00.000Z', now: 1_789_150_400_000,
    producer: {kind: 'fixture', id: 'first'},
  });
  const ref = proofRef(PROOF.RELEASE_FULL, sha);
  const before = git(source, 'ls-remote', '--refs', 'origin', ref).split(/\s/u)[0];
  const second = recordProof({
    proofId: PROOF.RELEASE_FULL, sha, cwd: source, report: checkoutExecutionReport(source),
    completedAt: '2026-09-12T18:00:00.000Z', now: 1_789_236_800_000,
    producer: {kind: 'fixture', id: 'second'},
  });
  const after = git(source, 'ls-remote', '--refs', 'origin', ref).split(/\s/u)[0];
  assert.equal(first.objectSha, before);
  assert.equal(second.outcome, OUTCOME.PROVEN);
  assert.equal(second.reused, true);
  assert.equal(after, before, 'second recorder did not replace the first receipt');
  assert.equal(second.receipt.producer.id, 'first');
});

test('a malformed existing proof ref fails closed instead of being blessed or replaced', () => {
  const {source, sha} = fixture();
  const ref = proofRef(PROOF.RELEASE_FULL, sha);
  const localRef = 'refs/lagrange-proof-fixture/malformed';
  git(source, 'update-ref', localRef, sha);
  git(source, 'push', '--quiet', 'origin', `${localRef}:${ref}`);
  git(source, 'update-ref', '-d', localRef);
  const result = resolveProof({proofId: PROOF.RELEASE_FULL, sha, cwd: source});
  assert.equal(result.outcome, OUTCOME.UNAVAILABLE);
  assert.match(result.because, /annotated tag/u);
  assert.throws(
    () => recordProof({proofId: PROOF.RELEASE_FULL, sha, cwd: source,
      report: checkoutExecutionReport(source)}),
    /proof store unavailable/u,
  );
});

test('unregistered proof names never become reusable by convention', () => {
  const {source, sha} = fixture();
  const result = resolveProof({proofId: 'some-future-proof-v1', sha, cwd: source});
  assert.equal(result.outcome, OUTCOME.UNAVAILABLE);
  assert.match(result.because, /unregistered proof contract/u);
});

test('defaultProducer produces attributable local CLI metadata when unconfigured', () => {
  const producer = defaultProducer({}, {});
  assert.equal(producer.kind, 'local-cli');
  assert.equal(producer.id, `pid-${process.pid}`);
  assert.equal(producer.url, undefined);
});

test('defaultProducer produces attributable GitHub Actions metadata when in CI', () => {
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_WORKFLOW: 'Release Gate',
    GITHUB_RUN_ID: '987654',
    GITHUB_RUN_ATTEMPT: '3',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_REPOSITORY: 'org/lagrange',
  };
  const producer = defaultProducer({}, env);
  assert.equal(producer.kind, 'github-actions');
  assert.equal(producer.id, 'Release Gate:987654:3');
  assert.equal(producer.url, 'https://github.com/org/lagrange/actions/runs/987654');

  const overridden = defaultProducer({kind: 'custom-ci', id: 'manual-run'}, env);
  assert.equal(overridden.kind, 'custom-ci');
  assert.equal(overridden.id, 'manual-run');
  assert.equal(overridden.url, 'https://github.com/org/lagrange/actions/runs/987654');
});

test('buildReceipt and recordProof populate non-empty producer attribution by default', () => {
  const sha = 'b'.repeat(40);
  const receipt = buildReceipt({proofId: PROOF.RELEASE_FULL, sha});
  assert.ok(receipt.producer.kind && receipt.producer.kind.length > 0);
  assert.ok(receipt.producer.id && receipt.producer.id.length > 0);

  const {source, sha: commitSha} = fixture();
  const recorded = recordProof({
    proofId: PROOF.RELEASE_FULL,
    sha: commitSha,
    cwd: source, report: checkoutExecutionReport(source),
  });
  assert.equal(recorded.outcome, OUTCOME.PROVEN);
  assert.ok(recorded.receipt.producer.kind && recorded.receipt.producer.kind.length > 0);
  assert.ok(recorded.receipt.producer.id && recorded.receipt.producer.id.length > 0);
});

test('nightly recorder validates the exact corpus before pushing from its private bare clone', (t) => {
  const {root, source, remote, sha} = fixture();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const params = {sha, date: '2026-12-03', report: checkoutExecutionReport(source)};
  git(source, 'commit', '--quiet', '--allow-empty', '-m', 'main advances after admission');
  git(source, 'push', '--quiet', remote, 'HEAD:main');
  const mirror = path.join(root, 'mirror.git');
  git(root, 'init', '--template=', '--bare', '--quiet', mirror);
  disableAutoMaintenance(mirror);
  fs.chmodSync(mirror, 0o750);
  const localTransport = {mirror, remote, env: {PATH: '/usr/bin:/bin', HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file'}};
  fetchNightlySource(sha, localTransport);
  assert.equal(git(mirror, 'rev-parse', 'refs/lagrange-nightly/frozen'), sha);
  assert.throws(() => fetchNightlySource('a'.repeat(40), localTransport), /fetch-incomplete/u);
  assert.throws(() => fetchNightlySource(sha, {...localTransport, deadline: 0}), /window-closed/u);
  assert.equal(git(mirror, 'rev-parse', 'refs/lagrange-nightly/frozen'), sha);
  const facade = path.join(root, 'reader-view');
  fs.mkdirSync(facade, {mode: 0o750});
  fs.cpSync(path.join(mirror, 'objects'), path.join(facade, 'objects'), {recursive: true});
  const transport = {source: facade, sourceUid: process.getuid(), remote, credential: () => 'fixture'};
  const ref = proofRef(PROOF.CORPUS_FULL, sha);
  const malformed = structuredClone(params);
  malformed.report.candidate.sha = 'b'.repeat(40);
  assert.throws(() => writeNightlyReceipt(malformed, transport), {name: 'ProofRecordRefused'});
  assert.equal(git(source, 'ls-remote', '--refs', remote, ref), '');
  const first = writeNightlyReceipt(params, transport);
  assert.equal(first.outcome, OUTCOME.PROVEN);
  assert.equal(first.reused, false);
  assert.equal(writeNightlyReceipt(params, transport).objectSha, first.objectSha);
  assert.equal(git(source, 'ls-remote', '--refs', remote, ref).split(/\s/u)[0], first.objectSha);
  const release = resolveProof({proofId: PROOF.RELEASE_FULL, sha, cwd: source});
  assert.equal(release.outcome, OUTCOME.UNPROVEN);
});

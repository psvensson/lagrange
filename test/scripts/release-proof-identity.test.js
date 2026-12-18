// A release proof is a proof of shipped logic. Its identity must survive
// exactly the edits that cannot change that logic - the version string in
// the version authorities, the changelog, Solver records, publication
// receipts - and change on any other byte.

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  OUTCOME, PROOF, RESOLUTION, buildReceipt, buildTagBody, identityRef, indexProof,
  proofRef, recordProof, resolveProof, subjectCorpusFiles,
} from '../../scripts/proof-authority.js';
import {executionReportProblems} from '../../scripts/test-execution-report.js';
import {
  RELEASE_PROOF_IDENTITY_ALGORITHM, VERSION_AUTHORITIES, computeReleaseProofIdentity,
} from '../../scripts/release-proof-identity.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {
  checkoutExecutionReport, writeTinyReleaseTailManifest,
} from './execution-report-fixture.js';

const RC_VERSION = '0.9.0-rc.2';
const RELEASE_VERSION = '0.9.0';
const LOGIC_FILE = 'src/logic.js';

function git(cwd, ...args) {
  return execGit(args, {cwd, encoding: 'utf8'}).trim();
}

function write(root, relativePath, content) {
  fs.mkdirSync(path.dirname(path.join(root, relativePath)), {recursive: true});
  fs.writeFileSync(path.join(root, relativePath), content);
}

// A candidate tree shaped like the repository's release surface: every
// version authority carries the version, plus logic, a changelog, Solver
// records and a publication receipt.
function writeCandidate(root, version, logic = 'export const answer = 42;\n') {
  write(root, 'package.json', `{"name":"fixture","version":"${version}"}\n`);
  write(root, 'package-lock.json',
    `{"name":"fixture","version":"${version}","packages":{"":{"version":"${version}"}}}\n`);
  write(root, 'charts/lagrange-node/Chart.yaml',
    `apiVersion: v2\nname: lagrange-node\nversion: ${version}\nappVersion: "${version}"\n`);
  write(root, 'src/cli/cli-constants.js', `const CLI_VERSION = '${version}';\nexport {CLI_VERSION};\n`);
  write(root, 'src/constants/entrypoint.js',
    `const ENTRYPOINT_VERSION = '${version}';\nexport {ENTRYPOINT_VERSION};\n`);
  write(root, LOGIC_FILE, logic);
  write(root, 'CHANGELOG.md', `## [${version}]\n\nnotes for ${version}\n`);
  write(root, 'solve/quests/q/log.ndjson', `{"version":"${version}"}\n`);
  write(root, 'data/releases/v0.9.0-rc.1.json', '{"tag":"v0.9.0-rc.1"}\n');
  writeTinyReleaseTailManifest(root);
}

function commitAll(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-proof-identity-'));
  const source = path.join(root, 'source');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(source);
  git(source, 'init', '--quiet');
  git(source, 'config', 'user.name', 'Identity Fixture');
  git(source, 'config', 'user.email', 'identity@example.invalid');
  write(source, '.gitignore', 'test-output/\n');
  writeCandidate(source, RC_VERSION);
  const rcSha = commitAll(source, 'rc');
  git(root, 'init', '--bare', '--quiet', remote);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '--quiet', 'origin', 'HEAD:main');
  return {root, source, remote, rcSha};
}

test('the identity masks the version authorities and ignores changelog, solve/ and receipts', () => {
  const {source} = fixture();
  const rc = computeReleaseProofIdentity(source);
  assert.deepEqual(rc.maskedFiles, [...VERSION_AUTHORITIES],
    'every version authority in the tree is masked');
  assert.equal(rc.releaseVersion, RC_VERSION);

  writeCandidate(source, RELEASE_VERSION);
  commitAll(source, 'release');
  const release = computeReleaseProofIdentity(source);
  assert.equal(release.releaseVersion, RELEASE_VERSION);
  assert.equal(release.digest, rc.digest,
    'a version bump plus changelog, Solver records and receipts keeps the identity');

  writeCandidate(source, RELEASE_VERSION, 'export const answer = 43;\n');
  commitAll(source, 'logic change');
  const changed = computeReleaseProofIdentity(source);
  assert.notEqual(changed.digest, rc.digest, 'one shipped byte changes the identity');
});

test('a receipt proves every commit with the same release content identity', () => {
  const {root, source, remote, rcSha} = fixture();
  const recorded = recordProof({
    proofId: PROOF.RELEASE_FULL, sha: rcSha, cwd: source, report: checkoutExecutionReport(source),
    completedAt: '2026-09-12T18:00:00.000Z', now: Date.parse('2026-09-12T18:00:00.000Z'),
    producer: {kind: 'test-fixture', id: 'rc-run'},
  });
  assert.equal(recorded.outcome, OUTCOME.PROVEN);
  assert.equal(recorded.resolution, RESOLUTION.EXACT_SHA);
  assert.equal(recorded.receipt.identity.digest, computeReleaseProofIdentity(source).digest,
    'the receipt carries the identity of the tree it proved');
  assert.match(git(source, 'ls-remote', '--refs', 'origin',
    identityRef(PROOF.RELEASE_FULL, recorded.receipt.identity.digest)), /identity/u,
  'recording publishes the identity ref');

  // The release commit: same logic, released version, notes, receipts.
  writeCandidate(source, RELEASE_VERSION);
  const releaseSha = commitAll(source, 'release');
  git(source, 'push', '--quiet', 'origin', 'HEAD:main');
  const release = resolveProof({proofId: PROOF.RELEASE_FULL, sha: releaseSha, cwd: source});
  assert.equal(release.outcome, OUTCOME.PROVEN, release.because);
  assert.equal(release.resolution, RESOLUTION.RELEASE_CONTENT_IDENTITY);
  assert.equal(release.provenBy, rcSha, 'proven by the rc receipt');
  assert.equal(release.subjectSha, releaseSha);

  // From a checkout of something else the identity of releaseSha is unknown:
  // unproven, never guessed.
  const other = path.join(root, 'other');
  git(root, 'clone', '--quiet', remote, other);
  git(other, 'checkout', '--quiet', rcSha);
  const elsewhere = resolveProof({proofId: PROOF.RELEASE_FULL, sha: releaseSha, cwd: other});
  assert.equal(elsewhere.outcome, OUTCOME.UNPROVEN);

  // A logic change is a new identity: unproven until proven itself.
  writeCandidate(source, RELEASE_VERSION, 'export const answer = 43;\n');
  const changedSha = commitAll(source, 'logic change');
  const changed = resolveProof({proofId: PROOF.RELEASE_FULL, sha: changedSha, cwd: source});
  assert.equal(changed.outcome, OUTCOME.UNPROVEN, 'a changed tree is not proven by the rc receipt');
});

test('index backfills the identity ref of a receipt recorded without one', () => {
  const {source, rcSha} = fixture();
  const recorded = recordProof({
    proofId: PROOF.RELEASE_FULL, sha: rcSha, cwd: source, report: checkoutExecutionReport(source),
    completedAt: '2026-09-12T18:00:00.000Z', now: Date.parse('2026-09-12T18:00:00.000Z'),
  });
  const ref = identityRef(PROOF.RELEASE_FULL, recorded.receipt.identity.digest);
  git(source, 'push', '--quiet', 'origin', `:${ref}`);
  assert.equal(git(source, 'ls-remote', '--refs', 'origin', ref), '', 'identity ref removed');

  writeCandidate(source, RELEASE_VERSION);
  const releaseSha = commitAll(source, 'release');
  assert.equal(resolveProof({proofId: PROOF.RELEASE_FULL, sha: releaseSha, cwd: source}).outcome,
    OUTCOME.UNPROVEN, 'without the identity ref the release commit is unproven');

  git(source, 'checkout', '--quiet', rcSha);
  const indexed = indexProof({proofId: PROOF.RELEASE_FULL, sha: rcSha, cwd: source});
  assert.equal(indexed.indexed, true);
  git(source, 'checkout', '--quiet', releaseSha);
  const release = resolveProof({proofId: PROOF.RELEASE_FULL, sha: releaseSha, cwd: source});
  assert.equal(release.outcome, OUTCOME.PROVEN, release.because);
  assert.equal(release.resolution, RESOLUTION.RELEASE_CONTENT_IDENTITY);
  assert.equal(indexProof({proofId: PROOF.RELEASE_FULL, sha: rcSha,
    cwd: (git(source, 'checkout', '--quiet', rcSha), source)}).indexed, false,
  'indexing again keeps the existing identity ref');
});

function completeExecution(source, sha) {
  const report = checkoutExecutionReport(source);
  const tree = git(source, 'rev-parse', `${sha}^{tree}`);
  const corpus = subjectCorpusFiles({sha, cwd: source});
  assert.equal(corpus.ok, true);
  const identity = computeReleaseProofIdentity(source);
  const checked = executionReportProblems(report, {
    sha, tree, identity: {algorithm: identity.algorithm, digest: identity.digest},
    requiredFiles: corpus.files,
  });
  assert.deepEqual(checked.problems, []);
  return {
    reportDigest: createHash('sha256').update(JSON.stringify(report)).digest('hex'),
    producer: {...report.producer},
    summary: checked.summary,
  };
}

function plantReleaseTag(source, sha, receipt) {
  const objectSha = execGit(['mktag'], {
    cwd: source, encoding: 'utf8',
    input: buildTagBody({proofId: PROOF.RELEASE_FULL, sha, receipt,
      now: Date.parse('2026-09-11T18:00:00.000Z')}),
  }).trim();
  git(source, 'update-ref', 'refs/tmp/planted', objectSha);
  git(source, 'push', '--quiet', 'origin', `refs/tmp/planted:${proofRef(PROOF.RELEASE_FULL, sha)}`);
  git(source, 'update-ref', '-d', 'refs/tmp/planted');
  return objectSha;
}

test('receipts for identity-reusable contracts without receipt.identity are rejected even on exact-sha checks', () => {
  const {source, rcSha} = fixture();
  const receipt = buildReceipt({
    proofId: PROOF.RELEASE_FULL, sha: rcSha, completedAt: '2026-09-11T18:00:00.000Z',
    producer: {kind: 'test-fixture', id: 'missing-identity-run'},
    execution: completeExecution(source, rcSha),
  });
  assert.equal(receipt.identity, undefined, 'fixture receipt carries no identity');
  plantReleaseTag(source, rcSha, receipt);

  const exact = resolveProof({proofId: PROOF.RELEASE_FULL, sha: rcSha, cwd: source});
  assert.equal(exact.outcome, OUTCOME.UNAVAILABLE,
    'missing receipt.identity fails closed even on exact-sha lookup');
  assert.match(exact.because, /receipt identity is required for identity-reusable contract/u);
  assert.throws(() => indexProof({proofId: PROOF.RELEASE_FULL, sha: rcSha, cwd: source}),
    /no exact receipt to index/u);
});

test('receipts with complete execution and valid identity resolve and index cleanly', () => {
  const {source, rcSha} = fixture();
  const identity = computeReleaseProofIdentity(source);
  const receipt = buildReceipt({
    proofId: PROOF.RELEASE_FULL, sha: rcSha, completedAt: '2026-09-11T18:00:00.000Z',
    producer: {kind: 'test-fixture', id: 'complete-run'},
    identity: {algorithm: identity.algorithm, digest: identity.digest},
    execution: completeExecution(source, rcSha),
  });
  plantReleaseTag(source, rcSha, receipt);

  const exact = resolveProof({proofId: PROOF.RELEASE_FULL, sha: rcSha, cwd: source});
  assert.equal(exact.outcome, OUTCOME.PROVEN, exact.because);
  assert.equal(exact.resolution, RESOLUTION.EXACT_SHA);

  const indexed = indexProof({proofId: PROOF.RELEASE_FULL, sha: rcSha, cwd: source});
  assert.equal(indexed.indexed, true);

  writeCandidate(source, RELEASE_VERSION);
  const releaseSha = commitAll(source, 'release');
  const release = resolveProof({proofId: PROOF.RELEASE_FULL, sha: releaseSha, cwd: source});
  assert.equal(release.outcome, OUTCOME.PROVEN, release.because);
  assert.equal(release.resolution, RESOLUTION.RELEASE_CONTENT_IDENTITY);
  assert.equal(release.provenBy, rcSha);
});

test('a dirty checkout answers nothing: the identity is of the commit, not the tree', () => {
  const {source, rcSha} = fixture();
  recordProof({
    proofId: PROOF.RELEASE_FULL, sha: rcSha, cwd: source, report: checkoutExecutionReport(source),
    completedAt: '2026-09-12T18:00:00.000Z', now: Date.parse('2026-09-12T18:00:00.000Z'),
  });
  writeCandidate(source, RELEASE_VERSION);
  const releaseSha = commitAll(source, 'release');
  // Uncommitted logic on top of the release commit: the bytes on disk are
  // not the commit's, so no identity may be computed from them.
  write(source, LOGIC_FILE, 'export const answer = 44;\n');
  const dirty = resolveProof({proofId: PROOF.RELEASE_FULL, sha: releaseSha, cwd: source});
  assert.equal(dirty.outcome, OUTCOME.UNPROVEN, 'dirty tree: unproven, never guessed');
  // Solver records are outside the identity and do not count as dirt.
  git(source, 'checkout', '--quiet', '--', LOGIC_FILE);
  write(source, 'solve/quests/q/log.ndjson', '{"note":"working"}\n');
  const solverDirty = resolveProof({proofId: PROOF.RELEASE_FULL, sha: releaseSha, cwd: source});
  assert.equal(solverDirty.outcome, OUTCOME.PROVEN, solverDirty.because);
});

const COLLIDING_FROM_VERSION = '0.4.2';
const COLLIDING_TO_VERSION = '0.4.3';

function writeCollidingCandidate(root, version, depVersion = COLLIDING_FROM_VERSION) {
  const pkg = {
    name: 'lagrange-server',
    version,
    dependencies: {
      '@bytecodealliance/jco-transpile': depVersion,
      'lru-cache': `1${depVersion}`,
    },
  };
  const lockfile = {
    name: 'lagrange-server',
    version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'lagrange-server',
        version,
        dependencies: {
          '@bytecodealliance/jco-transpile': depVersion,
          'lru-cache': `1${depVersion}`,
        },
      },
      'node_modules/@bytecodealliance/jco-transpile': {
        version: depVersion,
        resolved: `https://registry.npmjs.org/@bytecodealliance/jco-transpile/-/jco-transpile-${depVersion}.tgz`,
      },
      'node_modules/lru-cache': {
        version: `1${depVersion}`,
        resolved: `https://registry.npmjs.org/lru-cache/-/lru-cache-1${depVersion}.tgz`,
      },
    },
  };
  write(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  write(root, 'package-lock.json', `${JSON.stringify(lockfile, null, 2)}\n`);
  write(root, 'charts/lagrange-node/Chart.yaml',
    `apiVersion: v2\nname: lagrange-node\nversion: ${version}\nappVersion: "${version}"\n`);
  write(root, 'src/cli/cli-constants.js', `const CLI_VERSION = '${version}';\nexport {CLI_VERSION};\n`);
  write(root, 'src/constants/entrypoint.js',
    `const ENTRYPOINT_VERSION = '${version}';\nexport {ENTRYPOINT_VERSION};\n`);
  write(root, LOGIC_FILE, 'export const answer = 42;\n');
  write(root, 'CHANGELOG.md', `## [${version}]\n\nnotes for ${version}\n`);
  writeTinyReleaseTailManifest(root);
}

test('version masking targets only own version fields and preserves third-party dependency versions', () => {
  const {source} = fixture();
  writeCollidingCandidate(source, COLLIDING_FROM_VERSION, COLLIDING_FROM_VERSION);
  const sha042 = commitAll(source, '0.4.2 with colliding third-party dep 0.4.2');
  const id042 = computeReleaseProofIdentity(source);
  const recorded = recordProof({
    proofId: PROOF.RELEASE_FULL, sha: sha042, cwd: source, report: checkoutExecutionReport(source),
    completedAt: '2026-12-03T18:00:00.000Z', now: Date.parse('2026-12-03T18:00:00.000Z'),
    producer: {kind: 'test-fixture', id: '042-run'},
  });
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);

  // Pure version bump 0.4.2 -> 0.4.3 while third-party dep stays 0.4.2 keeps identity.
  writeCollidingCandidate(source, COLLIDING_TO_VERSION, COLLIDING_FROM_VERSION);
  const sha043 = commitAll(source, 'bump 0.4.2 -> 0.4.3');
  const id043 = computeReleaseProofIdentity(source);
  assert.equal(id043.digest, id042.digest,
    'bumping own version while third-party dep holds prior version preserves identity');
  const reused = resolveProof({proofId: PROOF.RELEASE_FULL, sha: sha043, cwd: source});
  assert.equal(reused.outcome, OUTCOME.PROVEN, reused.because);
  assert.equal(reused.resolution, RESOLUTION.RELEASE_CONTENT_IDENTITY);
  assert.equal(reused.provenBy, sha042);

  // Falsifier: upgrading third-party dep 0.4.2 -> 0.4.3 alongside own bump MUST change identity.
  writeCollidingCandidate(source, COLLIDING_TO_VERSION, COLLIDING_TO_VERSION);
  const shaDepUpgrade = commitAll(source, 'bump 0.4.3 plus dep 0.4.3');
  const idDepUpgrade = computeReleaseProofIdentity(source);
  assert.notEqual(idDepUpgrade.digest, id042.digest,
    'third-party dependency bump matching release version must change identity');
  assert.equal(
    resolveProof({proofId: PROOF.RELEASE_FULL, sha: shaDepUpgrade, cwd: source}).outcome,
    OUTCOME.UNPROVEN,
  );

  // Falsifier: drifted package-lock.json root version is NOT masked and changes identity.
  writeCollidingCandidate(source, COLLIDING_TO_VERSION, COLLIDING_FROM_VERSION);
  const driftedLock = JSON.parse(fs.readFileSync(path.join(source, 'package-lock.json'), 'utf8'));
  driftedLock.packages[''].version = COLLIDING_FROM_VERSION;
  write(source, 'package-lock.json', `${JSON.stringify(driftedLock, null, 2)}\n`);
  commitAll(source, 'drifted lockfile root version');
  assert.notEqual(computeReleaseProofIdentity(source).digest, id042.digest,
    'drifted package-lock.json packages[""].version must change identity');

  // Falsifier: unrelated constant containing the version string in cli-constants.js is not masked.
  writeCollidingCandidate(source, COLLIDING_TO_VERSION, COLLIDING_FROM_VERSION);
  write(source, 'src/cli/cli-constants.js',
    `const CLI_VERSION = '${COLLIDING_TO_VERSION}';\n` +
    `const OTHER = '1${COLLIDING_TO_VERSION}';\nexport {CLI_VERSION, OTHER};\n`);
  commitAll(source, 'extra constant containing version substring');
  assert.notEqual(computeReleaseProofIdentity(source).digest, id042.digest,
    'non-version lines containing the version substring must change identity');
});

test('identity algorithm is v2 and malformed or non-object JSON manifests fail closed without throwing', () => {
  assert.match(RELEASE_PROOF_IDENTITY_ALGORITHM, /^release-proof-identity-v2-/u,
    'canonical JSON masking bumps identity algorithm to v2');

  // Malformed and non-object package.json: never throws, releaseVersion stays null, bytes hashed raw.
  for (const [label, rawA, rawB] of [
    ['syntax error', '{"version":"0.4.3"', '{"version":"0.4.4"'],
    ['JSON null', 'null\n', 'null \n'],
    ['JSON array', '["0.4.3"]\n', '["0.4.4"]\n'],
  ]) {
    const {source} = fixture();
    write(source, 'package.json', rawA);
    commitAll(source, `bad package.json A (${label})`);
    const idA = computeReleaseProofIdentity(source);
    assert.equal(idA.releaseVersion, null, `${label}: releaseVersion must be null`);
    assert.equal(idA.algorithm, RELEASE_PROOF_IDENTITY_ALGORITHM);

    write(source, 'package.json', rawB);
    commitAll(source, `bad package.json B (${label})`);
    const idB = computeReleaseProofIdentity(source);
    assert.equal(idB.releaseVersion, null);
    assert.notEqual(idB.digest, idA.digest, `${label}: raw bytes must remain unmasked`);
  }

  // Valid package.json + malformed/non-object package-lock.json: never throws, lockfile stays unmasked.
  for (const [label, badLockA, badLockB] of [
    ['syntax error lockfile', '{"version":"0.4.3"', '{"version":"0.4.3" '],
    ['JSON null lockfile', 'null\n', '[]\n'],
  ]) {
    const {source} = fixture();
    writeCollidingCandidate(source, COLLIDING_TO_VERSION, COLLIDING_FROM_VERSION);
    write(source, 'package-lock.json', badLockA);
    commitAll(source, `bad lockfile A (${label})`);
    const idA = computeReleaseProofIdentity(source);
    assert.equal(idA.releaseVersion, COLLIDING_TO_VERSION);

    write(source, 'package-lock.json', badLockB);
    commitAll(source, `bad lockfile B (${label})`);
    const idB = computeReleaseProofIdentity(source);
    assert.notEqual(idB.digest, idA.digest, `${label}: malformed lockfile must not be masked`);
  }
});

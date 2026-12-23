import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it, test} from 'node:test';

import {
  receiptVerdicts,
  verifyDockerHubOverview,
} from '../../scripts/checks/release-publication-receipt.js';
import {OUTCOME as PROOF_OUTCOME, PROOF} from '../../scripts/proof-authority.js';
import {
  CHECK,
  NPM_AVAILABILITY,
  evaluateReleasePreflight,
} from '../../scripts/release/preflight-core.js';
import {
  computeRootFsDigest,
  prepareCandidateBundleWithSteps as prepareCandidateBundle,
  verifyAndLoadCandidateBundleWithLoader as verifyAndLoadCandidateBundle,
} from '../../scripts/release/candidate-bundle-core.js';
import {
  ORDERING_OUTCOME,
  evaluateChannelOrdering,
  isValidSha256Digest,
  observeNpmState,
} from '../../scripts/release/channel-ordering.js';
import {
  BOUNDARY,
  RECEIPT_READ_STATE,
  RECONCILE_OUTCOME,
  RECONCILE_STATE,
  ReconcileError,
  reconcileDockerChannel,
  reconcileGitHubChannel,
  reconcileNpmChannel,
  reconcileReceiptChannel,
  reconcileReleasePublication,
} from '../../scripts/release/channel-reconciler.js';
import {
  createLiveNpmAdapter,
  runLivePublishabilityChecks,
} from '../../scripts/release/live-adapters.js';
import {TAG_INSPECTION_STATE} from '../../scripts/release/post-tag-identity.js';
import {
  expectedGitHubAssets,
  isValidSha256Digest as receiptIsValidSha256Digest,
  validateReceiptPublishedStructure,
} from '../../scripts/release/receipt-verification.js';

const SAMPLE_CHANGELOG = [
  '# Changelog',
  '',
  '## [0.2.7] — 2026-10-28',
  '',
  '### Fixed',
  '- 0.2.7 fix.',
  '',
  '## [0.2.6] — 2026-09-20',
  '',
  '### Added',
  '- 0.2.6 feature.',
  '',
  '## [0.2.5] — 2026-08-15',
  '',
  '### Added',
  '- 0.2.5 feature.',
].join('\n');

test('verifyDockerHubOverview succeeds with target version and no newer versions', () => {
  const content = [
    '# Docker Hub Overview',
    '',
    '### 0.2.6 — 2026-09-20',
    '',
    'Features of 0.2.6.',
    '',
    '### 0.2.5 — 2026-08-15',
    '',
    'Features of 0.2.5.',
  ].join('\n');

  const result = verifyDockerHubOverview({
    content,
    targetVersion: '0.2.6',
    changelogText: SAMPLE_CHANGELOG,
  });
  assert.equal(result.valid, true);
  assert.equal(result.version, '0.2.6');
});

test('verifyDockerHubOverview throws when file is empty or whitespace', () => {
  assert.throws(
    () => verifyDockerHubOverview({content: '', targetVersion: '0.2.6'}),
    /file is empty/u,
  );
  assert.throws(
    () => verifyDockerHubOverview({content: '   \n  ', targetVersion: '0.2.6'}),
    /file is empty/u,
  );
});

test('verifyDockerHubOverview throws when target version heading is missing', () => {
  const content = [
    '# Docker Hub Overview',
    '',
    '### 0.2.5 — 2026-08-15',
    '',
    'Features of 0.2.5.',
  ].join('\n');

  assert.throws(
    () => verifyDockerHubOverview({
      content,
      targetVersion: '0.2.6',
      changelogText: SAMPLE_CHANGELOG,
    }),
    /missing target version heading/u,
  );
});

test('verifyDockerHubOverview throws when overview leaks newer changelog version', () => {
  const content = [
    '# Docker Hub Overview',
    '',
    '### 0.2.7 — 2026-10-28',
    '',
    'Leaked 0.2.7 content.',
    '',
    '### 0.2.6 — 2026-09-20',
    '',
    'Features of 0.2.6.',
  ].join('\n');

  assert.throws(
    () => verifyDockerHubOverview({
      content,
      targetVersion: '0.2.6',
      changelogText: SAMPLE_CHANGELOG,
    }),
    /leaks newer version: 0\.2\.7/u,
  );
});

test('receiptVerdicts with dockerHubOverview option checks overview file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-test-'));
  const overviewFile = path.join(tmpDir, 'DOCKERHUB.md');
  fs.writeFileSync(
    overviewFile,
    '# Overview\n\n### 0.2.6\nValid target version.\n',
  );

  const verdicts = receiptVerdicts(undefined, {
    dockerHubOverview: overviewFile,
    targetVersion: '0.2.6',
  });
  const overviewRow = verdicts.rows.find((r) => r.name === 'dockerhub-overview');
  assert.ok(overviewRow, 'includes dockerhub-overview row');
  assert.equal(overviewRow.published, true);

  const failingVerdicts = receiptVerdicts(undefined, {
    dockerHubOverview: overviewFile,
    targetVersion: '0.9.9',
  });
  const failingRow = failingVerdicts.rows.find((r) => r.name === 'dockerhub-overview');
  assert.ok(failingRow);
  assert.equal(failingRow.published, false);
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

test('receiptVerdicts enforces strict candidate digest formats and distinct manifest digest', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-binding-'));
  fs.mkdirSync(path.join(tmpRoot, 'data/releases'), {recursive: true});
  const receiptPath = path.join(tmpRoot, 'data/releases/v0.4.3.json');
  const validSha512 = `sha512-${'A'.repeat(86)}==`;
  const baseReceipt = {
    schema: 'release-publication-receipt/1',
    tag: 'v0.4.3',
    version: '0.4.3',
    verifiedCandidate: {
      npmTarballSha512: validSha512,
      dockerImageId: `sha256:${'a'.repeat(64)}`,
      dockerRootFsDigest: `sha256:${'c'.repeat(64)}`,
      sha256sumsDigest: `sha256:${'d'.repeat(64)}`,
    },
    published: {
      npm: {published: true},
      docker: {published: true, digest: `sha256:${'b'.repeat(64)}`},
      helm: {published: true},
      github: {published: true},
    },
  };
  const writeAndCheck = (candidateOverrides) => {
    fs.writeFileSync(receiptPath, JSON.stringify({
      ...baseReceipt,
      verifiedCandidate: {...baseReceipt.verifiedCandidate, ...candidateOverrides},
    }));
    return receiptVerdicts(tmpRoot).rows.every((r) => r.published);
  };
  assert.equal(writeAndCheck({}), true);
  assert.equal(writeAndCheck({dockerImageId: baseReceipt.published.docker.digest}), false);
  assert.equal(writeAndCheck({npmTarballSha512: 'sha512-short=='}), false);
  assert.equal(writeAndCheck({dockerImageId: 'sha256:not-a-hex-digest'}), false);
  assert.equal(writeAndCheck({dockerRootFsDigest: 'sha256:short'}), false);
  assert.equal(writeAndCheck({sha256sumsDigest: 'md5:bad'}), false);
  fs.rmSync(tmpRoot, {recursive: true, force: true});
});

const CP4_SHA = '1'.repeat(40);
const CP4_TREE = '2'.repeat(40);
const CP4_FULL_OBJ = '3'.repeat(40);
const CP4_ART_OBJ = '4'.repeat(40);
const CP4_TAG_OBJ = '5'.repeat(40);
const CP4_REPO = 'psvensson/lagrange';
const CP4_REPO_URL = `https://github.com/${CP4_REPO}`;
const CP4_PKG = 'lagrange-server';
const CP4_IMG_ID = `sha256:${'a'.repeat(64)}`;
const CP4_DIFF_IDS = Object.freeze([`sha256:${'b'.repeat(64)}`, `sha256:${'c'.repeat(64)}`]);
const CP4_ROOTFS = computeRootFsDigest(CP4_DIFF_IDS);
const CP4_MANIFEST = `sha256:${'d'.repeat(64)}`;
const CP4_OLD_MANIFEST = `sha256:${'e'.repeat(64)}`;

function sha256Of(buf) {
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

function makeDockerTag(version, sha = CP4_SHA, overrides = {}) {
  return {
    manifestDigest: CP4_MANIFEST,
    configDigest: CP4_IMG_ID,
    rootFsDiffIds: [...CP4_DIFF_IDS],
    labels: {'org.opencontainers.image.version': version, 'org.opencontainers.image.revision': sha},
    ...overrides,
  };
}

async function createCp4Fixture(t, {version = '0.5.0', sha = CP4_SHA} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp4-pub-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: CP4_PKG, version, repository: {url: `git+${CP4_REPO_URL}.git`},
  }));
  const stageDir = path.join(root, 'dist', 'release-candidate');
  const prepared = await prepareCandidateBundle({
    root, stageDir, candidate: {sha, tree: CP4_TREE, clean: true}, version,
    buildDate: '2026-12-21T12:00:00Z', runId: '880011',
    producer: {kind: 'test-fixture', id: 'cp4-prepare'},
    proofAuthority: {
      resolve: () => ({outcome: PROOF_OUTCOME.UNPROVEN}),
      record: () => {
        throw new Error('unexpected record');
      },
    },
    steps: {
      renderNotes() {
        fs.writeFileSync(path.join(stageDir, 'release-notes.md'), `# Notes ${version}\n`);
        fs.writeFileSync(path.join(stageDir, 'DOCKERHUB.md'), `# Overview\n\n### ${version}\n`);
      },
      buildNpm() {
        fs.mkdirSync(path.join(stageDir, 'npm'), {recursive: true});
        fs.writeFileSync(
          path.join(stageDir, `npm/${CP4_PKG}-${version}.tgz`), `tarball-${version}-${sha}`,
        );
      },
      buildSea() {
        fs.writeFileSync(path.join(stageDir, 'lagrange'), `sea-bin-${version}`);
        fs.writeFileSync(path.join(stageDir, 'lagrange-cli'), `sea-cli-${version}`);
      },
      buildHelm() {
        fs.writeFileSync(path.join(stageDir, `lagrange-node-${version}.tgz`), `helm-${version}`);
      },
      buildAndQualifyDocker() {
        fs.writeFileSync(path.join(stageDir, `docker-image-${version}.tar.gz`), `img-${version}`);
        return {
          imageRef: `docker.io/${CP4_REPO}:${version}`,
          imageId: CP4_IMG_ID,
          rootFsDigest: CP4_ROOTFS,
        };
      },
    },
  });
  const artifactReceipt = {
    schema: 'lagrange-proof-receipt/v1',
    proofId: PROOF.RELEASE_ARTIFACT,
    subjectSha: sha,
    outcome: 'passed',
    reuse: 'immutable-sha',
    completedAt: '2026-12-21T12:05:00.000Z',
    producer: {kind: 'test-fixture', id: 'cp4-prepare'},
    execution: {
      reportDigest: createHash('sha256').update(JSON.stringify(prepared.manifest)).digest('hex'),
      producer: prepared.manifest.producer,
      summary: {
        sha, tree: CP4_TREE, version, channel: prepared.manifest.channel,
        distTag: prepared.manifest.distTag, prerelease: prepared.manifest.prerelease,
        bundle: prepared.manifest.bundle, artifacts: prepared.manifest.artifacts,
      },
    },
  };
  return {root, stageDir, prepared, artifactReceipt};
}

function createCp4RecordingEnv(fixture, {draftUrlMode = 'untagged'} = {}) {
  const {artifactReceipt} = fixture;
  const {version, sha, distTag, prerelease} = artifactReceipt.execution.summary;
  const tag = `v${version}`;
  const npmSha512 = artifactReceipt.execution.summary.artifacts.npmTarball.sha512;
  const allAssets = () => {
    const a = artifactReceipt.execution.summary.artifacts;
    return [
      {name: path.basename(a.seaBinaries.lagrange.file), sha256: a.seaBinaries.lagrange.sha256},
      {
        name: path.basename(a.seaBinaries.lagrangeCli.file),
        sha256: a.seaBinaries.lagrangeCli.sha256,
      },
      {name: path.basename(a.helmChart.file), sha256: a.helmChart.sha256},
      {name: path.basename(a.npmTarball.file), sha256: a.npmTarball.sha256},
      {name: path.basename(a.sha256sums.file), sha256: a.sha256sums.sha256},
    ];
  };
  const state = {
    releaseTags: ['v0.4.4', tag],
    npmMeta: {
      'name': CP4_PKG,
      'repository': {url: `git+${CP4_REPO_URL}.git`},
      'dist-tags': {latest: '0.4.4', next: '0.4.4'},
      'versions': {'0.4.4': {}},
    },
    dockerTags: new Map([
      ['latest', makeDockerTag('0.4.4', '8'.repeat(40), {manifestDigest: CP4_OLD_MANIFEST})],
    ]),
    githubRelease: null,
    githubLatestTag: 'v0.4.4',
    remoteReceipt: null,
    localReceipt: null,
    writes: {
      npmPublish: 0, dockerPushVersion: 0, dockerPushLatest: 0, dockerOverview: 0,
      ghCreateDraft: 0, ghUploads: [], ghFinalize: 0,
      remoteReceiptUploads: 0, localReceiptWrites: 0,
    },
    faults: {},
  };
  const totalWrites = () => state.writes.npmPublish + state.writes.dockerPushVersion +
    state.writes.dockerPushLatest + state.writes.dockerOverview +
    state.writes.ghCreateDraft + state.writes.ghUploads.length +
    state.writes.ghFinalize + state.writes.remoteReceiptUploads +
    state.writes.localReceiptWrites;

  const commitNpm = () => {
    if (!state.npmMeta) {
      state.npmMeta = {
        'name': CP4_PKG, 'repository': {url: `git+${CP4_REPO_URL}.git`},
        'dist-tags': {}, 'versions': {},
      };
    }
    state.npmMeta.versions[version] = {
      gitHead: sha,
      dist: {integrity: npmSha512, attestations: {url: 'https://registry.npmjs.org/-/att'}},
    };
    state.npmMeta['dist-tags'][distTag] = version;
  };
  const commitDockerVersion = () => state.dockerTags.set(version, makeDockerTag(version, sha));
  const commitDockerLatest = () => {
    const v = state.dockerTags.get(version);
    if (v) state.dockerTags.set('latest', {...v});
  };
  const commitGitHubPublic = () => {
    state.githubRelease = {
      tag, isDraft: false, isPrerelease: Boolean(prerelease), commitSha: sha,
      url: `${CP4_REPO_URL}/releases/tag/${tag}`, assets: allAssets(),
    };
    if (!prerelease) state.githubLatestTag = tag;
  };
  const adapters = {
    proofAuthority: {
      resolve({proofId}) {
        if (proofId === PROOF.RELEASE_FULL) {
          return {
            outcome: PROOF_OUTCOME.PROVEN, proofId, subjectSha: sha, provenBy: sha,
            resolution: 'exact-sha', objectSha: CP4_FULL_OBJ, receipt: {subjectSha: sha},
          };
        }
        return {
          outcome: PROOF_OUTCOME.PROVEN, proofId, subjectSha: sha, provenBy: sha,
          resolution: 'exact-sha', objectSha: CP4_ART_OBJ, receipt: artifactReceipt,
        };
      },
    },
    artifactStore: {
      loadAndVerify({bundleDir, artifactProofReceipt, expectedSha}) {
        return verifyAndLoadCandidateBundle({
          bundleDir, artifactProofReceipt, expectedSha,
          dockerLoader: {
            loadArchive() {},
            inspectImage: () => ({Id: CP4_IMG_ID, RootFS: {Layers: [...CP4_DIFF_IDS]}}),
          },
        });
      },
    },
    releaseTags: {
      async listReleaseTags() {
        return [...state.releaseTags];
      },
      async inspectReleaseTag() {
        return {
          state: TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN, tag, repository: CP4_REPO,
          tagObjectSha: CP4_TAG_OBJ, peeledCommitSha: sha, remoteMainSha: sha,
        };
      },
    },
    npm: {
      async readMetadata() {
        return structuredClone(state.npmMeta);
      },
      async publish() {
        state.writes.npmPublish += 1;
        commitNpm();
      },
    },
    docker: {
      async inspectRemoteTag(_repo, tagName) {
        return state.dockerTags.has(tagName) ?
          structuredClone(state.dockerTags.get(tagName)) : null;
      },
      async pushTag() {
        state.writes.dockerPushVersion += 1;
        commitDockerVersion();
      },
      async pushLatest() {
        state.writes.dockerPushLatest += 1;
        commitDockerLatest();
      },
      async assertLatestMonotonic() {},
      async updateDescription() {
        state.writes.dockerOverview += 1;
      },
    },
    github: {
      async getRelease() {
        return state.githubRelease ? structuredClone(state.githubRelease) : null;
      },
      async getAssetSha256(_rel, asset) {
        return asset.sha256;
      },
      async createDraftRelease({tag: relTag, prerelease: isPre, sha: commitSha}) {
        state.writes.ghCreateDraft += 1;
        const draftUrl = draftUrlMode === 'untagged' ?
          `${CP4_REPO_URL}/releases/tag/untagged-1234abcd` :
          `${CP4_REPO_URL}/releases/tag/${relTag}`;
        state.githubRelease = {
          tag: relTag, isDraft: true, isPrerelease: Boolean(isPre),
          commitSha, url: draftUrl, assets: [],
        };
      },
      async uploadAsset({assetName, filePath}) {
        state.writes.ghUploads.push(assetName);
        state.githubRelease.assets.push({
          name: assetName, sha256: sha256Of(fs.readFileSync(filePath)),
        });
      },
      async finalizeRelease({tag: relTag, prerelease: isPre}) {
        state.writes.ghFinalize += 1;
        state.githubRelease.isDraft = false;
        state.githubRelease.isPrerelease = Boolean(isPre);
        state.githubRelease.url = `${CP4_REPO_URL}/releases/tag/${relTag}`;
        if (!isPre) state.githubLatestTag = relTag;
      },
      async getLatestTag() {
        return state.githubLatestTag;
      },
    },
    receiptStore: {
      async readRemoteReceipt() {
        return state.remoteReceipt ?
          {state: RECEIPT_READ_STATE.PRESENT, receipt: structuredClone(state.remoteReceipt)} :
          {state: RECEIPT_READ_STATE.ABSENT};
      },
      async readLocalReceipt() {
        return state.localReceipt ?
          {state: RECEIPT_READ_STATE.PRESENT, receipt: structuredClone(state.localReceipt)} :
          {state: RECEIPT_READ_STATE.ABSENT};
      },
      async uploadRemoteReceipt(_tag, receipt) {
        state.writes.remoteReceiptUploads += 1;
        if (state.faults.tamperUploadedReceipt) {
          const bad = structuredClone(receipt);
          bad.published.docker.digest = CP4_OLD_MANIFEST;
          state.remoteReceipt = bad;
          return;
        }
        state.remoteReceipt = structuredClone(receipt);
        if (state.faults.ambiguousReceiptUpload) {
          state.faults.ambiguousReceiptUpload = false;
          throw new Error('HTTP 502 Bad Gateway after receipt stored');
        }
      },
      async materializeLocal(_tag, receipt) {
        state.writes.localReceiptWrites += 1;
        state.localReceipt = structuredClone(receipt);
      },
    },
  };
  return {
    state, adapters, totalWrites, allAssets,
    commitNpm, commitDockerVersion, commitDockerLatest, commitGitHubPublic,
    baseArgs: {
      authorizedVersion: version, sha, bundleDir: fixture.stageDir, root: fixture.root,
      packageName: CP4_PKG, repository: CP4_REPO, dockerRepo: CP4_REPO,
    },
  };
}

describe('CP4 item 1: early Docker digest & GitHub URL rejection and pre-upload validation', () => {
  it('rejects malformed live Docker digests in Phase 0 and final validation with 0 uploads', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});
    const phase0Bad = createCp4RecordingEnv(fixture);
    phase0Bad.state.dockerTags.set('0.5.0', makeDockerTag('0.5.0', CP4_SHA, {
      manifestDigest: 'sha256:bad',
    }));
    await assert.rejects(
      () => reconcileReleasePublication({...phase0Bad.baseArgs, adapters: phase0Bad.adapters}),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
    );
    assert.equal(phase0Bad.totalWrites(), 0);

    const lateBad = createCp4RecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...lateBad.baseArgs,
        adapters: {
          ...lateBad.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) {
              lateBad.state.dockerTags.set('0.5.0', makeDockerTag('0.5.0', CP4_SHA, {
                manifestDigest: 'sha256:bad',
              }));
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.FINAL_CHANNEL_DRIFT,
    );
    assert.equal(lateBad.state.writes.remoteReceiptUploads, 0);
    assert.equal(lateBad.state.writes.localReceiptWrites, 0);

    // Prerelease rejects malformed Docker :latest digest in Phase 0 and final validation.
    const rcFix = await createCp4Fixture(t, {version: '0.5.0-rc.1'});
    const rcPhase0Bad = createCp4RecordingEnv(rcFix);
    rcPhase0Bad.state.dockerTags.set('latest', makeDockerTag('0.4.4', '8'.repeat(40), {
      manifestDigest: 'sha256:bad',
    }));
    await assert.rejects(
      () => reconcileReleasePublication({...rcPhase0Bad.baseArgs, adapters: rcPhase0Bad.adapters}),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_STATE_UNKNOWN,
    );
    assert.equal(rcPhase0Bad.totalWrites(), 0);

    const rcLateBad = createCp4RecordingEnv(rcFix);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...rcLateBad.baseArgs,
        adapters: {
          ...rcLateBad.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) {
              rcLateBad.state.dockerTags.set('latest', makeDockerTag('0.4.4', '8'.repeat(40), {
                manifestDigest: 'sha256:bad',
              }));
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_STATE_UNKNOWN,
    );
    assert.equal(rcLateBad.state.writes.remoteReceiptUploads, 0);
    assert.equal(rcLateBad.state.writes.localReceiptWrites, 0);
  });

  it('rejects wrong public GitHub URLs early while preserving valid draft untagged URLs', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});
    const phase0WrongUrl = createCp4RecordingEnv(fixture);
    phase0WrongUrl.state.githubRelease = {
      tag: 'v0.5.0', isDraft: false, isPrerelease: false, commitSha: CP4_SHA,
      url: `${CP4_REPO_URL}/releases/tag/v0.5.0-rc.1`, assets: phase0WrongUrl.allAssets(),
    };
    await assert.rejects(
      () => reconcileReleasePublication({
        ...phase0WrongUrl.baseArgs, adapters: phase0WrongUrl.adapters,
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
    );
    assert.equal(phase0WrongUrl.totalWrites(), 0);

    const lateWrongUrl = createCp4RecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...lateWrongUrl.baseArgs,
        adapters: {
          ...lateWrongUrl.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) {
              lateWrongUrl.state.githubRelease.url = `${CP4_REPO_URL}/releases/tag/v0.5.0-rc.1`;
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.FINAL_CHANNEL_DRIFT,
    );
    assert.equal(lateWrongUrl.state.writes.remoteReceiptUploads, 0);
    assert.equal(lateWrongUrl.state.writes.localReceiptWrites, 0);

    // Legitimate draft URL (untagged-<hex>) during create/upload succeeds once finalized.
    const draftEnv = createCp4RecordingEnv(fixture, {draftUrlMode: 'untagged'});
    let sawUntaggedDraft = false;
    const res = await reconcileReleasePublication({
      ...draftEnv.baseArgs,
      adapters: {
        ...draftEnv.adapters,
        onBoundary(name) {
          if (name === BOUNDARY.BEFORE_GITHUB_FINALIZE) {
            sawUntaggedDraft = draftEnv.state.githubRelease.url.includes('/tag/untagged-');
          }
        },
      },
    });
    assert.equal(sawUntaggedDraft, true);
    assert.equal(res.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(res.receipt.published.github.url, `${CP4_REPO_URL}/releases/tag/v0.5.0`);
  });

  it('validates generated receipt before first upload and retains independent readback', async (t) => {
    // Direct reconcileReceiptChannel: prerelease with dist-tags.latest pointing to prerelease
    // passes live channel checks unless complete generated receipt contract runs BEFORE upload.
    const rcFix = await createCp4Fixture(t, {version: '0.5.0-rc.1'});
    const loaded = verifyAndLoadCandidateBundle({
      bundleDir: rcFix.stageDir,
      artifactProofReceipt: rcFix.artifactReceipt,
      expectedSha: CP4_SHA,
      dockerLoader: {
        loadArchive() {},
        inspectImage: () => ({Id: CP4_IMG_ID, RootFS: {Layers: [...CP4_DIFF_IDS]}}),
      },
    });
    const candidate = {
      sha: CP4_SHA, version: '0.5.0-rc.1', tag: 'v0.5.0-rc.1', distTag: 'next', prerelease: true,
      packageName: CP4_PKG, repository: CP4_REPO, repositoryUrl: CP4_REPO_URL,
      dockerRepo: CP4_REPO, summary: loaded.summary, paths: loaded.paths,
      verifiedCandidate: loaded.verifiedCandidate,
    };
    const uploads = [];
    const locals = [];
    await assert.rejects(
      () => reconcileReceiptChannel({
        candidate,
        proofs: {releaseFullObject: CP4_FULL_OBJ, releaseArtifactObject: CP4_ART_OBJ},
        anyChannelMutated: false,
        npm: {
          readMetadata: async () => ({
            'name': CP4_PKG,
            'repository': CP4_REPO_URL,
            'dist-tags': {latest: '0.5.0-rc.1', next: '0.5.0-rc.1'},
            'versions': {
              '0.5.0-rc.1': {
                gitHead: CP4_SHA,
                dist: {integrity: loaded.verifiedCandidate.npmTarballSha512, attestations: {}},
              },
            },
          }),
        },
        docker: {
          inspectRemoteTag: async (_r, tagName) => (tagName === '0.5.0-rc.1' ?
            makeDockerTag('0.5.0-rc.1', CP4_SHA) :
            makeDockerTag('0.4.4', '8'.repeat(40), {manifestDigest: CP4_OLD_MANIFEST})),
        },
        github: {
          getRelease: async () => ({
            tag: 'v0.5.0-rc.1', isDraft: false, isPrerelease: true, commitSha: CP4_SHA,
            url: `${CP4_REPO_URL}/releases/tag/v0.5.0-rc.1`,
            assets: expectedGitHubAssets(candidate),
          }),
          getLatestTag: async () => 'v0.4.4',
        },
        receiptStore: {
          readRemoteReceipt: async () => ({state: RECEIPT_READ_STATE.ABSENT}),
          readLocalReceipt: async () => ({state: RECEIPT_READ_STATE.ABSENT}),
          uploadRemoteReceipt: async () => uploads.push('upload'),
          materializeLocal: async () => locals.push('local'),
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );
    assert.deepEqual(uploads, []);
    assert.deepEqual(locals, []);

    // Independent post-upload readback still catches tampered remote storage and blocks local copy.
    const stableFix = await createCp4Fixture(t, {version: '0.5.0'});
    const tamperedEnv = createCp4RecordingEnv(stableFix);
    tamperedEnv.state.faults.tamperUploadedReceipt = true;
    await assert.rejects(
      () => reconcileReleasePublication({
        ...tamperedEnv.baseArgs, adapters: tamperedEnv.adapters,
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );
    assert.equal(tamperedEnv.state.writes.remoteReceiptUploads, 1);
    assert.equal(tamperedEnv.state.writes.localReceiptWrites, 0);
  });

  it('preserves next lag, prerelease, missing-receipt repair, and ambiguous upload recovery', async (t) => {
    // Stable with legitimate next lag (next=0.4.4 < latest=0.5.0)
    const stableFix = await createCp4Fixture(t, {version: '0.5.0'});
    const lagEnv = createCp4RecordingEnv(stableFix);
    const lagRes = await reconcileReleasePublication({
      ...lagEnv.baseArgs, adapters: lagEnv.adapters,
    });
    assert.equal(lagRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(lagRes.receipt.published.npm.nextLagging, true);
    assert.equal(validateReceiptPublishedStructure(lagRes.receipt, {
      ...lagEnv.baseArgs, version: '0.5.0', tag: 'v0.5.0', distTag: 'latest', prerelease: false,
      summary: stableFix.artifactReceipt.execution.summary,
      paths: {},
      verifiedCandidate: lagRes.receipt.verifiedCandidate,
    }).ok, true);

    // Valid prerelease with null Docker :latest (first release before any stable image)
    const rcFix = await createCp4Fixture(t, {version: '0.5.0-rc.1'});
    const rcEnv = createCp4RecordingEnv(rcFix);
    rcEnv.state.dockerTags.clear();
    const rcRes = await reconcileReleasePublication({...rcEnv.baseArgs, adapters: rcEnv.adapters});
    assert.equal(rcRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(rcRes.receipt.published.docker.latestDigest, null);
    assert.equal(rcRes.receipt.published.docker.latestIsThisRelease, false);

    // Missing-receipt repair when all 3 channels already exist + ambiguous upload recovery
    const repairEnv = createCp4RecordingEnv(stableFix);
    repairEnv.commitNpm();
    repairEnv.commitDockerVersion();
    repairEnv.commitDockerLatest();
    repairEnv.commitGitHubPublic();
    repairEnv.state.faults.ambiguousReceiptUpload = true;
    const repairRes = await reconcileReleasePublication({
      ...repairEnv.baseArgs, adapters: repairEnv.adapters,
    });
    assert.equal(repairRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(repairRes.channels.receipt.recoveredAfterAmbiguousUpload, true);
    assert.equal(repairEnv.state.writes.npmPublish, 0);
    assert.equal(repairEnv.state.writes.dockerPushVersion, 0);
    assert.equal(repairEnv.state.writes.dockerPushLatest, 0);
    assert.equal(repairEnv.state.writes.ghCreateDraft, 0);
    assert.equal(repairEnv.state.writes.ghFinalize, 0);
    assert.equal(repairEnv.state.writes.remoteReceiptUploads, 1);
    assert.equal(repairEnv.state.writes.localReceiptWrites, 1);
  });
});

describe('CP4 item 2: GitHub boundary match skip and accurate mutation reporting', () => {
  it('skips create/upload/finalize and reports mutated=false when peer completes before create', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});
    const env = createCp4RecordingEnv(fixture);
    env.commitNpm();
    env.commitDockerVersion();
    env.commitDockerLatest();
    const res = await reconcileReleasePublication({
      ...env.baseArgs,
      adapters: {
        ...env.adapters,
        onBoundary(name) {
          if (name === BOUNDARY.BEFORE_GITHUB_DRAFT_CREATE) {
            env.commitGitHubPublic();
          }
        },
      },
    });
    assert.equal(res.channels.github.mutated, false);
    assert.equal(env.state.writes.ghCreateDraft, 0);
    assert.equal(env.state.writes.ghUploads.length, 0);
    assert.equal(env.state.writes.ghFinalize, 0);
  });

  it('skips uploads when peer supplies all assets and reports mutated accurately', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});
    const draft = (env) => {
      env.state.githubRelease = {
        tag: 'v0.5.0', isDraft: true, isPrerelease: false, commitSha: CP4_SHA,
        url: `${CP4_REPO_URL}/releases/tag/untagged-aaaa`, assets: [],
      };
    };

    // Peer supplies all assets AND finalizes -> 0 uploads, 0 finalize, mutated=false
    const fullPeer = createCp4RecordingEnv(fixture);
    fullPeer.commitNpm();
    fullPeer.commitDockerVersion();
    fullPeer.commitDockerLatest();
    draft(fullPeer);
    const fullRes = await reconcileReleasePublication({
      ...fullPeer.baseArgs,
      adapters: {
        ...fullPeer.adapters,
        onBoundary(name) {
          if (name === BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD) fullPeer.commitGitHubPublic();
        },
      },
    });
    assert.equal(fullRes.channels.github.mutated, false);
    assert.equal(fullPeer.state.writes.ghUploads.length, 0);
    assert.equal(fullPeer.state.writes.ghFinalize, 0);

    // Peer supplies all assets but leaves draft -> 0 uploads, 1 finalize, mutated=true
    const assetsOnly = createCp4RecordingEnv(fixture);
    assetsOnly.commitNpm();
    assetsOnly.commitDockerVersion();
    assetsOnly.commitDockerLatest();
    draft(assetsOnly);
    const assetsRes = await reconcileReleasePublication({
      ...assetsOnly.baseArgs,
      adapters: {
        ...assetsOnly.adapters,
        onBoundary(name) {
          if (name === BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD) {
            assetsOnly.state.githubRelease.assets = assetsOnly.allAssets();
          }
        },
      },
    });
    assert.equal(assetsRes.channels.github.mutated, true);
    assert.equal(assetsOnly.state.writes.ghUploads.length, 0);
    assert.equal(assetsOnly.state.writes.ghFinalize, 1);
  });

  it('skips finalize on peer completion before finalize while preserving prior mutations', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});

    // Case A: draft+assets pre-existed, peer finalizes at BEFORE_GITHUB_FINALIZE -> mutated=false
    const noPrior = createCp4RecordingEnv(fixture);
    noPrior.commitNpm();
    noPrior.commitDockerVersion();
    noPrior.commitDockerLatest();
    noPrior.state.githubRelease = {
      tag: 'v0.5.0', isDraft: true, isPrerelease: false, commitSha: CP4_SHA,
      url: `${CP4_REPO_URL}/releases/tag/untagged-bbbb`, assets: noPrior.allAssets(),
    };
    const boundariesA = [];
    const resA = await reconcileReleasePublication({
      ...noPrior.baseArgs,
      adapters: {
        ...noPrior.adapters,
        onBoundary(name) {
          boundariesA.push(name);
          if (name === BOUNDARY.BEFORE_GITHUB_FINALIZE) noPrior.commitGitHubPublic();
        },
      },
    });
    assert.equal(resA.channels.github.mutated, false);
    assert.equal(noPrior.state.writes.ghFinalize, 0);
    assert.equal(boundariesA.includes(BOUNDARY.AFTER_GITHUB_FINALIZE), false);

    // Case B: this invocation created draft & uploaded assets, then peer finalizes -> mutated=true
    const withPrior = createCp4RecordingEnv(fixture);
    const resB = await reconcileReleasePublication({
      ...withPrior.baseArgs,
      adapters: {
        ...withPrior.adapters,
        onBoundary(name) {
          if (name === BOUNDARY.BEFORE_GITHUB_FINALIZE) withPrior.commitGitHubPublic();
        },
      },
    });
    assert.equal(resB.channels.github.mutated, true);
    assert.equal(withPrior.state.writes.ghCreateDraft, 1);
    assert.equal(withPrior.state.writes.ghUploads.length, 5);
    assert.equal(withPrior.state.writes.ghFinalize, 0);

    // Case C: conflict injected at BEFORE_GITHUB_FINALIZE still refuses with 0 finalize calls
    const conflict = createCp4RecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...conflict.baseArgs,
        adapters: {
          ...conflict.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_GITHUB_FINALIZE) {
              conflict.state.githubRelease.isDraft = false;
              conflict.state.githubRelease.url = `${CP4_REPO_URL}/releases/tag/v0.5.0-wrong`;
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
    );
    assert.equal(conflict.state.writes.ghFinalize, 0);
    assert.equal(conflict.state.writes.remoteReceiptUploads, 0);

    // Direct reconcileGitHubChannel refusal on commit conflict during finalize boundary
    const loaded = verifyAndLoadCandidateBundle({
      bundleDir: fixture.stageDir, artifactProofReceipt: fixture.artifactReceipt,
      expectedSha: CP4_SHA,
      dockerLoader: {
        loadArchive() {},
        inspectImage: () => ({Id: CP4_IMG_ID, RootFS: {Layers: [...CP4_DIFF_IDS]}}),
      },
    });
    const cand = {
      sha: CP4_SHA, version: '0.5.0', tag: 'v0.5.0', distTag: 'latest', prerelease: false,
      packageName: CP4_PKG, repository: CP4_REPO, repositoryUrl: CP4_REPO_URL,
      dockerRepo: CP4_REPO, summary: loaded.summary, paths: loaded.paths,
      verifiedCandidate: loaded.verifiedCandidate,
    };
    let rel = {
      tag: 'v0.5.0', isDraft: true, isPrerelease: false, commitSha: CP4_SHA,
      url: `${CP4_REPO_URL}/releases/tag/untagged-cccc`, assets: expectedGitHubAssets(cand),
    };
    let editCalls = 0;
    await assert.rejects(
      () => reconcileGitHubChannel({
        candidate: cand,
        authorizedTag: 'v0.5.0',
        actionAuthority: {authorizeAction: () => true, isAuthorized: () => true},
        github: {
          getRelease: async () => ({...rel}),
          finalizeRelease: async () => {
            editCalls += 1;
          },
        },
        onBoundary(name) {
          if (name === BOUNDARY.BEFORE_GITHUB_FINALIZE) {
            rel = {...rel, commitSha: '9'.repeat(40)};
          }
        },
      }),
      (e) => e instanceof ReconcileError &&
        e.code === RECONCILE_OUTCOME.GITHUB_RELEASE_COMMIT_CONFLICT,
    );
    assert.equal(editCalls, 0);
  });
});

describe('CP4 item 3: canonical npm name and confirmed 404 absence vs malformed metadata', () => {
  it('refuses missing, malformed, and foreign npm metadata names in Phase 0 with 0 writes', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});
    const badNames = [
      ['missing name', undefined, ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN],
      ['empty name', '', ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN],
      ['whitespace name', '   ', ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN],
      ['non-string name', 123, ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN],
      ['foreign name', 'unrelated', RECONCILE_OUTCOME.OCCUPIED_FOREIGN],
    ];
    for (const [label, nameVal, expectedCode] of badNames) {
      const env = createCp4RecordingEnv(fixture);
      if (nameVal === undefined) delete env.state.npmMeta.name;
      else env.state.npmMeta.name = nameVal;
      await assert.rejects(
        () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
        (e) => e instanceof ReconcileError && e.code === expectedCode,
        `full reconciliation must refuse ${label}`,
      );
      assert.equal(env.totalWrites(), 0, `${label}: zero writes`);

      const ordering = evaluateChannelOrdering({
        candidate: {version: '0.5.0', prerelease: false, packageName: CP4_PKG},
        releaseTags: ['v0.4.4', 'v0.5.0'],
        npmMeta: env.state.npmMeta,
        dockerLatestInfo: null,
        githubLatestTag: null,
      });
      assert.equal(ordering.ok, false, `${label}: ordering rejects`);
      assert.equal(ordering.code, expectedCode, `${label}: ordering code`);

      const obs = observeNpmState(
        {packageName: CP4_PKG, version: '0.5.0', repositoryUrl: CP4_REPO_URL},
        env.state.npmMeta,
      );
      assert.equal(obs.state, RECONCILE_STATE.CONFLICT, `${label}: observeNpmState`);
      assert.equal(obs.code, expectedCode, `${label}: observeNpmState code`);
    }

    // Non-object metadata directly returned to reconcileNpmChannel fails closed with 0 publishes.
    let directPublishCalls = 0;
    for (const badBody of [undefined, [], 'lagrange-server', 42]) {
      const obs = observeNpmState(
        {packageName: CP4_PKG, version: '0.5.0', repositoryUrl: CP4_REPO_URL},
        badBody,
      );
      assert.equal(obs.state, RECONCILE_STATE.UNAVAILABLE);
      await assert.rejects(
        () => reconcileNpmChannel({
          candidate: {packageName: CP4_PKG, version: '0.5.0', repositoryUrl: CP4_REPO_URL},
          authorizedVersion: '0.5.0',
          actionAuthority: {authorizeAction: () => true, isAuthorized: () => true},
          npm: {
            readMetadata: async () => badBody,
            publish: async () => {
              directPublishCalls += 1;
            },
          },
        }),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
      );
    }
    assert.equal(directPublishCalls, 0);
  });

  it('separates confirmed HTTP 404 absence from malformed HTTP 200 JSON null/array/primitive', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});

    // HTTP 200 JSON null, array, or string -> readMetadata throws -> CHANNEL_UNAVAILABLE, 0 writes
    for (const malformedJson of [null, [], 'ok', 99]) {
      const liveNpm = createLiveNpmAdapter({
        fetchImpl: async () => ({ok: true, status: 200, json: async () => malformedJson}),
        runTool: () => {
          throw new Error('must never publish');
        },
      });
      await assert.rejects(
        () => liveNpm.readMetadata(CP4_PKG),
        /malformed non-object metadata/u,
      );
      const env = createCp4RecordingEnv(fixture);
      await assert.rejects(
        () => reconcileReleasePublication({
          ...env.baseArgs, adapters: {...env.adapters, npm: liveNpm},
        }),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
      );
      assert.equal(env.totalWrites(), 0);
    }

    // runLivePublishabilityChecks also handles HTTP 200 JSON null cleanly without TypeError
    const liveCheck = await runLivePublishabilityChecks({
      packageName: CP4_PKG, version: '0.5.0', dockerRepo: CP4_REPO,
      env: {},
      fetchImpl: async () => ({ok: true, status: 200, json: async () => null}),
    });
    assert.equal(liveCheck.ok, false);
    assert.equal(liveCheck.checks[0].ok, false);
    assert.match(liveCheck.checks[0].detail, /malformed non-object metadata/u);

    // Confirmed HTTP 404 returns null and permits clean first-publish through reconciliation
    let publishedFirst = false;
    const firstEnv = createCp4RecordingEnv(fixture);
    firstEnv.state.releaseTags = ['v0.5.0'];
    firstEnv.state.dockerTags.clear();
    firstEnv.state.githubLatestTag = null;
    firstEnv.state.npmMeta = null;
    const npm404Adapter = createLiveNpmAdapter({
      fetchImpl: async () => {
        if (!publishedFirst) return {ok: false, status: 404, json: async () => ({error: '404'})};
        return {ok: true, status: 200, json: async () => structuredClone(firstEnv.state.npmMeta)};
      },
      runTool: () => {
        firstEnv.state.writes.npmPublish += 1;
        publishedFirst = true;
        firstEnv.commitNpm();
        return '';
      },
      pollAttempts: 2,
      pollDelayMs: 1,
      sleep: async () => {},
    });
    assert.equal(await npm404Adapter.readMetadata(CP4_PKG), null);
    const firstRes = await reconcileReleasePublication({
      ...firstEnv.baseArgs,
      adapters: {...firstEnv.adapters, npm: npm404Adapter},
    });
    assert.equal(firstRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(firstEnv.state.writes.npmPublish, 1);
  });

  it('preserves canonical new-version publish, same-version resume, and preflight checks', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});

    // Canonical new-version publish
    const pubEnv = createCp4RecordingEnv(fixture);
    const pubRes = await reconcileReleasePublication({
      ...pubEnv.baseArgs, adapters: pubEnv.adapters,
    });
    assert.equal(pubRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(pubEnv.state.writes.npmPublish, 1);
    assert.equal(pubRes.channels.npm.mutated, true);

    // Same-version resume with canonical name does not re-publish npm
    const resumeEnv = createCp4RecordingEnv(fixture);
    resumeEnv.commitNpm();
    const resumeRes = await reconcileReleasePublication({
      ...resumeEnv.baseArgs, adapters: resumeEnv.adapters,
    });
    assert.equal(resumeRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(resumeEnv.state.writes.npmPublish, 0);
    assert.equal(resumeRes.channels.npm.mutated, false);

    // Preflight refuses non-canonical npm ordering metadata while accepting canonical metadata
    const baseFacts = {
      packageName: CP4_PKG, version: '0.5.0', tag: 'v0.5.0', remote: 'origin',
      repository: CP4_REPO, headSha: CP4_SHA, remoteMainSha: CP4_SHA,
      headMergeBaseWithRemoteMain: CP4_SHA, statusLines: [],
      releaseProof: {outcome: PROOF_OUTCOME.PROVEN, objectSha: CP4_FULL_OBJ},
      artifactProof: {outcome: PROOF_OUTCOME.PROVEN, objectSha: CP4_ART_OBJ},
      versionSources: {
        packageJson: '0.5.0', packageLock: '0.5.0', packageLockRoot: '0.5.0',
        cli: '0.5.0', entrypoint: '0.5.0', chart: '0.5.0', chartApp: '0.5.0',
      },
      changelog: {present: true, problem: ''},
      localTags: [], remoteTagLines: [], releaseTags: ['v0.4.4'],
      npmAvailability: {
        outcome: NPM_AVAILABILITY.AVAILABLE, packageName: CP4_PKG, version: '0.5.0',
        npmMeta: {
          'name': CP4_PKG, 'repository': CP4_REPO_URL,
          'versions': {'0.4.4': {'name': CP4_PKG, 'version': '0.4.4'}},
          'dist-tags': {latest: '0.4.4'},
        },
      },
      bundleAvailability: {outcome: 'verified', runId: '880011', artifactName: 'a'},
    };
    assert.equal(evaluateReleasePreflight(baseFacts).ok, true);
    const missingNamePreflight = evaluateReleasePreflight({
      ...baseFacts,
      npmAvailability: {
        ...baseFacts.npmAvailability,
        npmMeta: {'versions': {'0.4.4': {}}, 'dist-tags': {latest: '0.4.4'}},
      },
    });
    assert.equal(missingNamePreflight.ok, false);
    assert.equal(
      missingNamePreflight.checks.find((c) => c.id === CHECK.VERSION_ORDERING).code,
      ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    );
  });
});

describe('CP5 items 1 & 2: npm version entries and Docker :latest digest validation', () => {
  it('rejects present malformed npm version entries initially and before publish while preserving absence/404/resume', async (t) => {
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});
    const cand = {
      packageName: CP4_PKG, version: '0.5.0', sha: CP4_SHA, distTag: 'latest',
      repositoryUrl: CP4_REPO_URL,
      verifiedCandidate: {
        npmTarballSha512: fixture.artifactReceipt.execution.summary.artifacts.npmTarball.sha512,
      },
    };
    const malformedEntries = [
      ['null', null], ['false', false], ['empty-string', ''], ['zero', 0],
      ['array', []], ['number', 123],
    ];

    for (const [label, badValue] of malformedEntries) {
      // Initial Phase 0: ordering and observeNpmState agree; full reconcile writes 0.
      const phase0 = createCp4RecordingEnv(fixture);
      phase0.state.npmMeta.versions['0.5.0'] = badValue;
      const ord = evaluateChannelOrdering({
        candidate: {version: '0.5.0', prerelease: false, packageName: CP4_PKG},
        releaseTags: ['v0.4.4', 'v0.5.0'],
        npmMeta: phase0.state.npmMeta,
        dockerLatestInfo: null,
        githubLatestTag: 'v0.4.4',
      });
      assert.equal(ord.ok, false, `${label}: ordering rejects`);
      assert.equal(ord.code, ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, `${label}: ordering code`);
      const obs = observeNpmState(cand, phase0.state.npmMeta);
      assert.equal(obs.state, RECONCILE_STATE.CONFLICT, `${label}: observeNpmState rejects`);
      assert.equal(obs.code, ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, `${label}: observe code`);
      await assert.rejects(
        () => reconcileReleasePublication({...phase0.baseArgs, adapters: phase0.adapters}),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `${label}: Phase 0 rejects`,
      );
      assert.equal(phase0.totalWrites(), 0, `${label}: Phase 0 zero writes`);

      // Absent initially, mutated right before BEFORE_NPM_PUBLISH -> 0 writes (full & direct).
      const raceEnv = createCp4RecordingEnv(fixture);
      await assert.rejects(
        () => reconcileReleasePublication({
          ...raceEnv.baseArgs,
          adapters: {
            ...raceEnv.adapters,
            onBoundary(name) {
              if (name === BOUNDARY.BEFORE_NPM_PUBLISH) {
                raceEnv.state.npmMeta.versions['0.5.0'] = badValue;
              }
            },
          },
        }),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `${label}: BEFORE_NPM_PUBLISH race rejects`,
      );
      assert.equal(raceEnv.totalWrites(), 0, `${label}: BEFORE_NPM_PUBLISH zero writes`);

      let directPublishes = 0;
      const directMeta = {
        'name': CP4_PKG, 'repository': CP4_REPO_URL,
        'dist-tags': {latest: '0.4.4'}, 'versions': {'0.4.4': {}},
      };
      await assert.rejects(
        () => reconcileNpmChannel({
          candidate: cand, authorizedVersion: '0.5.0',
          actionAuthority: {authorizeAction: () => true, isAuthorized: () => true},
          npm: {
            readMetadata: async () => structuredClone(directMeta),
            publish: async () => {
              directPublishes += 1;
            },
          },
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_NPM_PUBLISH) directMeta.versions['0.5.0'] = badValue;
          },
        }),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_STATE_UNKNOWN,
      );
      assert.equal(directPublishes, 0, `${label}: direct reconcileNpmChannel zero writes`);
    }

    // Malformed non-candidate version entry also makes observeNpmState and ordering agree.
    const badNonCandEnv = createCp4RecordingEnv(fixture);
    badNonCandEnv.state.npmMeta.versions['0.4.4'] = null;
    const badNonCandObs = observeNpmState(cand, badNonCandEnv.state.npmMeta);
    assert.equal(badNonCandObs.state, RECONCILE_STATE.CONFLICT);
    assert.equal(badNonCandObs.code, ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN);

    // Positive controls: omitted candidate key, confirmed 404 (null), and matching resume.
    const omittedEnv = createCp4RecordingEnv(fixture);
    assert.equal(observeNpmState(cand, omittedEnv.state.npmMeta).state, RECONCILE_STATE.ABSENT);
    assert.equal(observeNpmState(cand, null).state, RECONCILE_STATE.ABSENT);
    const omittedRes = await reconcileReleasePublication({
      ...omittedEnv.baseArgs, adapters: omittedEnv.adapters,
    });
    assert.equal(omittedRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(omittedEnv.state.writes.npmPublish, 1);

    const resumeEnv = createCp4RecordingEnv(fixture);
    resumeEnv.commitNpm();
    assert.equal(
      observeNpmState(cand, resumeEnv.state.npmMeta).state, RECONCILE_STATE.MATCHES_CANDIDATE,
    );
    const resumeRes = await reconcileReleasePublication({
      ...resumeEnv.baseArgs, adapters: resumeEnv.adapters,
    });
    assert.equal(resumeRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(resumeEnv.state.writes.npmPublish, 0);
  });

  it('rejects malformed Docker :latest digests initially and before promotion while preserving valid advancement', async (t) => {
    assert.equal(isValidSha256Digest, receiptIsValidSha256Digest, 'single shared digest validator');
    const fixture = await createCp4Fixture(t, {version: '0.5.0'});
    const badLatestCases = [
      ['bad-older', '0.4.4', 'sha256:bad'],
      ['empty-older', '0.4.4', ''],
      ['null-older', '0.4.4', null],
      ['missing-older', '0.4.4', undefined],
      ['bad-same', '0.5.0', 'sha256:bad'],
    ];

    for (const [label, tagVer, digestVal] of badLatestCases) {
      const latestTag = makeDockerTag(tagVer, '8'.repeat(40), {manifestDigest: digestVal});
      if (digestVal === undefined) delete latestTag.manifestDigest;

      // Ordering rejects malformed :latest regardless of older or same version label.
      const ord = evaluateChannelOrdering({
        candidate: {version: '0.5.0', prerelease: false, packageName: CP4_PKG},
        releaseTags: ['v0.4.4', 'v0.5.0'],
        npmMeta: {'name': CP4_PKG, 'dist-tags': {latest: '0.4.4'}, 'versions': {'0.4.4': {}}},
        dockerLatestInfo: latestTag,
        githubLatestTag: 'v0.4.4',
      });
      assert.equal(ord.ok, false, `${label}: ordering rejects`);
      assert.equal(ord.code, ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, `${label}: ordering code`);

      // Phase 0 initial refusal -> 0 writes across every channel!
      const phase0 = createCp4RecordingEnv(fixture);
      phase0.state.dockerTags.set('latest', structuredClone(latestTag));
      await assert.rejects(
        () => reconcileReleasePublication({...phase0.baseArgs, adapters: phase0.adapters}),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `${label}: Phase 0 refuses`,
      );
      assert.equal(phase0.totalWrites(), 0, `${label}: Phase 0 zero writes`);

      // Direct reconcileDockerChannel (no recheckOrdering) refuses before pushLatest/overview!
      const directWrites = [];
      const versionTag = makeDockerTag('0.5.0', CP4_SHA);
      const cand = {
        sha: CP4_SHA, version: '0.5.0', tag: 'v0.5.0', distTag: 'latest', prerelease: false,
        packageName: CP4_PKG, dockerRepo: CP4_REPO, paths: {},
        verifiedCandidate: {dockerImageId: CP4_IMG_ID, dockerRootFsDigest: CP4_ROOTFS},
      };
      await assert.rejects(
        () => reconcileDockerChannel({
          candidate: cand, authorizedTag: 'v0.5.0',
          actionAuthority: {authorizeAction: () => true, isAuthorized: () => true},
          docker: {
            inspectRemoteTag: async (_r, name) => (
              name === 'latest' ? structuredClone(latestTag) : structuredClone(versionTag)
            ),
            pushLatest: async () => directWrites.push('pushLatest'),
            updateDescription: async () => directWrites.push('updateDescription'),
          },
        }),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
        `${label}: direct reconcileDockerChannel refuses`,
      );
      assert.deepEqual(directWrites, [], `${label}: direct zero writes`);
    }

    // Valid older :latest mutating right before BEFORE_DOCKER_LATEST_PUSH -> 0 downstream writes!
    for (const [label, badDigest] of [
      ['bad-hex', 'sha256:bad'], ['empty', ''], ['null', null], ['missing', undefined],
    ]) {
      const driftEnv = createCp4RecordingEnv(fixture);
      await assert.rejects(
        () => reconcileReleasePublication({
          ...driftEnv.baseArgs,
          adapters: {
            ...driftEnv.adapters,
            onBoundary(name) {
              if (name === BOUNDARY.BEFORE_DOCKER_LATEST_PUSH) {
                const corrupted = makeDockerTag('0.4.4', '8'.repeat(40), {
                  manifestDigest: badDigest,
                });
                if (badDigest === undefined) delete corrupted.manifestDigest;
                driftEnv.state.dockerTags.set('latest', corrupted);
              }
            },
          },
        }),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `${label}: drift before promotion refuses`,
      );
      assert.equal(driftEnv.state.writes.dockerPushLatest, 0, `${label}: 0 pushLatest`);
      assert.equal(driftEnv.state.writes.dockerOverview, 0, `${label}: 0 overview`);
      assert.equal(driftEnv.state.writes.ghCreateDraft, 0, `${label}: 0 GitHub draft`);
      assert.equal(driftEnv.state.writes.ghUploads.length, 0, `${label}: 0 GitHub uploads`);
      assert.equal(driftEnv.state.writes.ghFinalize, 0, `${label}: 0 GitHub finalize`);
      assert.equal(driftEnv.state.writes.remoteReceiptUploads, 0, `${label}: 0 receipt uploads`);
      assert.equal(driftEnv.state.writes.localReceiptWrites, 0, `${label}: 0 local receipts`);
    }

    // Valid older :latest with valid 64-hex sha256 advances cleanly.
    const validEnv = createCp4RecordingEnv(fixture);
    const validRes = await reconcileReleasePublication({
      ...validEnv.baseArgs, adapters: validEnv.adapters,
    });
    assert.equal(validRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(validEnv.state.writes.dockerPushLatest, 1);
    assert.equal(validEnv.state.writes.dockerOverview, 1);
  });
});

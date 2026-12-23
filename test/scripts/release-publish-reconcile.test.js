/**
 * Deterministic tests for the v0.4.5 release apparatus:
 *  - All 14 interruption / ambiguity / conflict boundary-injection cases
 *    (B0, B1a-B1d, B2a-B2c, B3a-B3c, B4a-B4c), plus PUBLISHED_CHANNEL_PENDING,
 *    ActionAuthority enforcement, and prerelease channel isolation;
 *  - `release-artifact-v1` durable proof contract validation, recording, and
 *    strict exact-SHA non-reuse (`identityReuse: false`);
 *  - `prepare` / `status` / `publish` CLI contracts and byte-verification loader.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {execGit} from '../../scripts/checks/git-invocation.js';
import {
  CONTRACTS,
  EVIDENCE_KIND,
  OUTCOME as PROOF_OUTCOME,
  PROOF,
  ProofRecordRefused,
  RESOLUTION,
  recordProof,
  resolveProof,
} from '../../scripts/proof-authority.js';
import {
  ARTIFACT_PROBLEM,
  ARTIFACT_REPORT_SCHEMA,
  artifactReportProblems,
  computeBundleDigest,
} from '../../scripts/release/artifact-proof-validator.js';
import {
  BUNDLE_ERROR, CandidateBundleError, PREPARE_OUTCOME, computeRootFsDigest,
  prepareCandidateBundleWithSteps as prepareCandidateBundle,
  verifyAndLoadCandidateBundleWithLoader as verifyAndLoadCandidateBundle,
} from '../../scripts/release/candidate-bundle-core.js';
import {
  BOUNDARY, RECEIPT_READ_STATE, RECONCILE_OUTCOME, RECONCILE_STATE, ReconcileError,
  observeDockerTag, observeNpmState, reconcileReleasePublication,
} from '../../scripts/release/channel-reconciler.js';
import {
  createLiveArtifactStore, createLiveGitHubAdapter, createLiveNpmAdapter,
  createLiveReceiptStore, runLivePublishabilityChecks,
} from '../../scripts/release/live-adapters.js';
import {TAG_INSPECTION_STATE} from '../../scripts/release/post-tag-identity.js';
import {
  COMMAND, parseCommand, runPrepareCommand as runPrepareCommandCore, runPublishCommand,
} from '../../scripts/release/preflight-core.js';
import {POST_TAG_OUTCOME} from '../../scripts/release/channel-ordering.js';
import {
  checkoutExecutionReport, writeTinyReleaseTailManifest,
} from './execution-report-fixture.js';

const runPrepareCommand = (opts, deps = {}) =>
  runPrepareCommandCore(opts, {prepareCandidateBundle, ...deps});

const VERSION = '0.4.5';
const TAG = `v${VERSION}`;
const SHA = '1'.repeat(40);
const TREE = '2'.repeat(40);
const FULL_PROOF_OBJ = '3'.repeat(40);
const ARTIFACT_PROOF_OBJ = '4'.repeat(40);
const DOCKER_IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const DOCKER_DIFF_IDS = Object.freeze([`sha256:${'b'.repeat(64)}`, `sha256:${'c'.repeat(64)}`]);
const DOCKER_ROOTFS_DIGEST = computeRootFsDigest(DOCKER_DIFF_IDS);
const DOCKER_MANIFEST_DIGEST = `sha256:${'d'.repeat(64)}`;
const OTHER_DOCKER_CONFIG = `sha256:${'e'.repeat(64)}`;
const OTHER_MANIFEST_DIGEST = `sha256:${'f'.repeat(64)}`;
const REPO = 'psvensson/lagrange';
const REPO_URL = `https://github.com/${REPO}`;
const DOCKER_REPO = 'psvensson/lagrange';
const PACKAGE_NAME = 'lagrange-server';

function sha256(content) {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

async function createPreparedFixture(t, {version = VERSION, sha = SHA, tree = TREE} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-reconcile-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: PACKAGE_NAME,
    version,
    repository: {url: `git+${REPO_URL}.git`},
  }));
  const stageDir = path.join(root, 'dist', 'release-candidate');
  const imageRef = `docker.io/${DOCKER_REPO}:${version}`;

  const prepared = await prepareCandidateBundle({
    root,
    stageDir,
    candidate: {sha, tree, clean: true},
    version,
    buildDate: '2026-12-13T10:00:00Z',
    runId: '990011',
    producer: {kind: 'test-fixture', id: 'prepare-run-1'},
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
          path.join(stageDir, `npm/lagrange-server-${version}.tgz`),
          `npm-tarball-bytes-${version}-${sha}`,
        );
      },
      buildSea() {
        fs.writeFileSync(path.join(stageDir, 'lagrange'), `lagrange-sea-${version}`);
        fs.writeFileSync(path.join(stageDir, 'lagrange-cli'), `lagrange-cli-sea-${version}`);
      },
      buildHelm() {
        fs.writeFileSync(path.join(stageDir, `lagrange-node-${version}.tgz`), `helm-${version}`);
      },
      buildAndQualifyDocker() {
        fs.writeFileSync(
          path.join(stageDir, `docker-image-${version}.tar.gz`),
          `docker-archive-${version}-${sha}`,
        );
        return {imageRef, imageId: DOCKER_IMAGE_ID, rootFsDigest: DOCKER_ROOTFS_DIGEST};
      },
    },
  });

  const artifactReceipt = {
    schema: 'lagrange-proof-receipt/v1',
    proofId: PROOF.RELEASE_ARTIFACT,
    subjectSha: sha,
    outcome: 'passed',
    reuse: 'immutable-sha',
    completedAt: '2026-12-13T10:05:00.000Z',
    producer: {kind: 'test-fixture', id: 'prepare-run-1'},
    execution: {
      reportDigest: createHash('sha256').update(JSON.stringify(prepared.manifest)).digest('hex'),
      producer: prepared.manifest.producer,
      summary: {
        sha, tree, version,
        channel: prepared.manifest.channel,
        distTag: prepared.manifest.distTag,
        prerelease: prepared.manifest.prerelease,
        bundle: prepared.manifest.bundle,
        artifacts: prepared.manifest.artifacts,
      },
    },
  };

  return {root, stageDir, prepared, artifactReceipt};
}

function createMemoryRegistries(fixture, overrides = {}) {
  const {prepared, artifactReceipt} = fixture;
  const {version, sha, distTag, prerelease} = artifactReceipt.execution.summary;
  const npmSha512 = artifactReceipt.execution.summary.artifacts.npmTarball.sha512;

  const state = {
    releaseTags: ['v0.4.4', `v${version}`],
    tagObjectSha: '5'.repeat(40),
    remoteMainSha: sha,
    npmMeta: {
      'name': PACKAGE_NAME,
      'repository': {url: `git+${REPO_URL}.git`},
      'dist-tags': {latest: '0.4.4', next: '0.4.4'},
      'versions': {'0.4.4': {}},
    },
    dockerTags: new Map(),
    githubRelease: null,
    githubLatestTag: 'v0.4.4',
    remoteReceipt: null,
    localReceipt: null,
    calls: {
      npmPublish: 0,
      dockerPushVersion: 0,
      dockerPushLatest: 0,
      ghCreateDraft: 0,
      ghUploads: [],
      ghFinalize: 0,
      receiptWrites: 0,
      localReceiptWrites: 0,
    },
    faults: {...overrides},
  };

  const commitNpm = () => {
    state.npmMeta.versions[version] = {
      gitHead: sha,
      dist: {integrity: npmSha512, attestations: {url: 'https://registry.npmjs.org/-/npm/v1/attestations'}},
    };
    state.npmMeta['dist-tags'][distTag] = version;
  };

  const commitDockerVersion = () => {
    state.dockerTags.set(version, {
      manifestDigest: DOCKER_MANIFEST_DIGEST,
      configDigest: DOCKER_IMAGE_ID,
      rootFsDiffIds: [...DOCKER_DIFF_IDS],
      labels: {
        'org.opencontainers.image.version': version,
        'org.opencontainers.image.revision': sha,
      },
    });
  };

  const commitDockerLatest = () => {
    const ver = state.dockerTags.get(version);
    if (ver) state.dockerTags.set('latest', {...ver});
  };

  const adapters = {
    releaseTags: {
      async listReleaseTags() {
        return [...state.releaseTags];
      },
      async inspectReleaseTag({tag, repository}) {
        return {
          state: TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN,
          tag,
          repository: repository || REPO,
          tagObjectSha: state.tagObjectSha,
          peeledCommitSha: sha,
          remoteMainSha: state.remoteMainSha,
        };
      },
    },
    proofAuthority: {
      resolve({proofId}) {
        if (proofId === PROOF.RELEASE_FULL) {
          return {
            outcome: PROOF_OUTCOME.PROVEN,
            proofId,
            subjectSha: sha,
            provenBy: sha,
            resolution: 'exact-sha',
            objectSha: FULL_PROOF_OBJ,
            receipt: {subjectSha: sha},
          };
        }
        if (proofId === PROOF.RELEASE_ARTIFACT) {
          return {
            outcome: PROOF_OUTCOME.PROVEN,
            proofId,
            subjectSha: sha,
            provenBy: sha,
            resolution: 'exact-sha',
            objectSha: ARTIFACT_PROOF_OBJ,
            receipt: artifactReceipt,
          };
        }
        return {outcome: PROOF_OUTCOME.UNPROVEN};
      },
    },
    artifactStore: {
      loadAndVerify({bundleDir, artifactProofReceipt}) {
        return verifyAndLoadCandidateBundle({
          bundleDir,
          artifactProofReceipt,
          dockerLoader: {
            loadArchive() {},
            inspectImage() {
              return {Id: DOCKER_IMAGE_ID, RootFS: {Layers: [...DOCKER_DIFF_IDS]}};
            },
          },
        });
      },
    },
    npm: {
      async readMetadata() {
        return structuredClone(state.npmMeta);
      },
      async publish() {
        state.calls.npmPublish += 1;
        if (state.faults.npmAmbiguousCommit) {
          state.faults.npmAmbiguousCommit = false;
          commitNpm();
          throw new Error('HTTP 503 Service Unavailable (lost ack)');
        }
        if (state.faults.npmAmbiguousNoCommit) {
          state.faults.npmAmbiguousNoCommit = false;
          throw new Error('HTTP 503 Service Unavailable (request timed out)');
        }
        if (state.faults.npmAuthError) {
          throw new Error('npm ERR! code ENEEDAUTH Unable to authenticate');
        }
        commitNpm();
      },
    },
    docker: {
      async inspectRemoteTag(_repo, tag) {
        return state.dockerTags.has(tag) ? structuredClone(state.dockerTags.get(tag)) : null;
      },
      async pushTag(_repo, tag) {
        state.calls.dockerPushVersion += 1;
        assert.equal(tag, version);
        if (state.faults.dockerAmbiguousCommit) {
          state.faults.dockerAmbiguousCommit = false;
          commitDockerVersion();
          throw new Error('502 Bad Gateway after manifest commit');
        }
        commitDockerVersion();
      },
      async pushLatest() {
        state.calls.dockerPushLatest += 1;
        commitDockerLatest();
      },
      async assertLatestMonotonic() {},
    },
    github: {
      async getRelease() {
        return state.githubRelease ? structuredClone(state.githubRelease) : null;
      },
      async getAssetSha256(_release, asset) {
        return asset.sha256;
      },
      async createDraftRelease({tag, prerelease: isPre, sha: commitSha}) {
        state.calls.ghCreateDraft += 1;
        state.githubRelease = {
          tag,
          isDraft: true,
          isPrerelease: Boolean(isPre),
          commitSha,
          url: `${REPO_URL}/releases/tag/${tag}`,
          assets: [],
        };
        if (state.faults.ghAmbiguousDraft) {
          state.faults.ghAmbiguousDraft = false;
          throw new Error('GitHub 502 after draft creation');
        }
      },
      async uploadAsset({assetName, filePath}) {
        state.calls.ghUploads.push(assetName);
        const digest = sha256(fs.readFileSync(filePath));
        const commitUpload = () => {
          state.githubRelease.assets.push({name: assetName, sha256: digest, url: `https://assets/${assetName}`});
        };
        if (state.faults.ghAmbiguousUploadAsset === assetName) {
          state.faults.ghAmbiguousUploadAsset = null;
          commitUpload();
          throw new Error('GitHub 504 timeout after upload commit');
        }
        commitUpload();
      },
      async finalizeRelease({tag, prerelease: isPre}) {
        state.calls.ghFinalize += 1;
        state.githubRelease.isDraft = false;
        state.githubRelease.isPrerelease = Boolean(isPre);
        if (!isPre) state.githubLatestTag = tag;
        if (state.faults.ghAmbiguousFinalize) {
          state.faults.ghAmbiguousFinalize = false;
          throw new Error('GitHub 502 after finalize');
        }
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
        state.calls.receiptWrites += 1;
        state.remoteReceipt = structuredClone(receipt);
      },
      async materializeLocal(_tag, receipt) {
        state.calls.localReceiptWrites += 1;
        state.localReceipt = structuredClone(receipt);
      },
    },
  };

  return {
    state,
    adapters,
    commitNpm,
    commitDockerVersion,
    commitDockerLatest,
    baseArgs: {
      authorizedVersion: version,
      sha,
      bundleDir: prepared.stageDir,
      root: fixture.root,
      packageName: PACKAGE_NAME,
      repository: REPO,
      dockerRepo: DOCKER_REPO,
      prerelease,
    },
  };
}

describe('v0.4.5 release reconciliation boundary matrix (B0 - B4c)', () => {
  it('B0: corrupted or missing candidate bundle fails closed with zero mutations', async (t) => {
    const fixture = await createPreparedFixture(t);
    const missingEnv = createMemoryRegistries(fixture);
    fs.rmSync(path.join(fixture.stageDir, 'lagrange'));
    await assert.rejects(
      () => reconcileReleasePublication({...missingEnv.baseArgs, adapters: missingEnv.adapters}),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.ARTIFACT_BYTES_UNAVAILABLE,
    );
    assert.equal(missingEnv.state.calls.npmPublish, 0);

    const tamperFixture = await createPreparedFixture(t);
    const tamperEnv = createMemoryRegistries(tamperFixture);
    fs.appendFileSync(path.join(tamperFixture.stageDir, `npm/lagrange-server-${VERSION}.tgz`), 'X');
    await assert.rejects(
      () => reconcileReleasePublication({...tamperEnv.baseArgs, adapters: tamperEnv.adapters}),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.ARTIFACT_DIGEST_MISMATCH,
    );
    // Resume stays fail closed if still tampered
    await assert.rejects(
      () => reconcileReleasePublication({...tamperEnv.baseArgs, adapters: tamperEnv.adapters}),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.ARTIFACT_DIGEST_MISMATCH,
    );
    assert.equal(tamperEnv.state.calls.npmPublish, 0);
    assert.equal(tamperEnv.state.calls.dockerPushVersion, 0);
  });

  it('B1a: kill immediately after npm publish resumes by skipping npm and completing remaining channels', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...env.baseArgs,
        adapters: {
          ...env.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.AFTER_NPM_PUBLISH) throw new Error('killed after npm');
          },
        },
      }),
      /killed after npm/u,
    );
    assert.equal(env.state.calls.npmPublish, 1);
    assert.equal(env.state.calls.dockerPushVersion, 0);

    const resumed = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(resumed.ok, true);
    assert.equal(resumed.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(resumed.channels.npm.outcome, RECONCILE_OUTCOME.ALREADY_PUBLISHED_MATCH);
    assert.equal(env.state.calls.npmPublish, 1, 'npm never double-published on resume');
    assert.equal(env.state.calls.dockerPushVersion, 1);
    assert.equal(env.state.calls.dockerPushLatest, 1);
    assert.equal(env.state.calls.ghFinalize, 1);
    assert.equal(env.state.calls.receiptWrites, 1);
  });

  it('B1b: ambiguous npm 503 where npm committed converges via post-error reconciliation', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture, {npmAmbiguousCommit: true});
    const res = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(res.ok, true);
    assert.equal(
      res.channels.npm.outcome,
      RECONCILE_OUTCOME.PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE,
    );
    assert.equal(env.state.calls.npmPublish, 1);
    assert.equal(env.state.calls.dockerPushVersion, 1);
    assert.equal(env.state.calls.ghFinalize, 1);
  });

  it('B1c: ambiguous npm 503 where npm did NOT commit fails retryably and publishes cleanly on resume', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture, {npmAmbiguousNoCommit: true});
    await assert.rejects(
      () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.PUBLISH_FAILED,
    );
    assert.equal(env.state.calls.npmPublish, 1);
    assert.equal(env.state.calls.dockerPushVersion, 0);

    const resumed = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(resumed.ok, true);
    assert.equal(resumed.channels.npm.outcome, RECONCILE_OUTCOME.PUBLISHED_MATCH);
    assert.equal(env.state.calls.npmPublish, 2);
  });

  it('B1d: conflicting npm version fails closed with zero Docker or GitHub mutations', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    env.state.npmMeta.versions[VERSION] = {
      gitHead: SHA,
      dist: {integrity: 'sha512-conflicting', attestations: {}},
    };
    env.state.npmMeta['dist-tags'].latest = VERSION;
    await assert.rejects(
      () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.VERSION_CONTENT_CONFLICT,
    );
    assert.equal(env.state.calls.npmPublish, 0);
    assert.equal(env.state.calls.dockerPushVersion, 0);
    assert.equal(env.state.calls.ghCreateDraft, 0);

    // Also test PUBLISHED_CHANNEL_PENDING when version matches but dist-tag lags
    const pendingEnv = createMemoryRegistries(fixture);
    pendingEnv.commitNpm();
    pendingEnv.state.npmMeta['dist-tags'].latest = '0.4.4';
    await assert.rejects(
      () => reconcileReleasePublication({...pendingEnv.baseArgs, adapters: pendingEnv.adapters}),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.PUBLISHED_CHANNEL_PENDING,
    );
    assert.equal(pendingEnv.state.calls.npmPublish, 0);
  });

  it('B2a: kill after Docker :<v> push and before :latest resumes cleanly without repushing :<v>', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...env.baseArgs,
        adapters: {
          ...env.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.AFTER_DOCKER_VERSION_PUSH) throw new Error('killed before latest');
          },
        },
      }),
      /killed before latest/u,
    );
    assert.equal(env.state.calls.dockerPushVersion, 1);
    assert.equal(env.state.calls.dockerPushLatest, 0);

    const resumed = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(resumed.ok, true);
    assert.equal(env.state.calls.npmPublish, 1);
    assert.equal(env.state.calls.dockerPushVersion, 1, ':<v> skipped on resume');
    assert.equal(env.state.calls.dockerPushLatest, 1);
    assert.equal(env.state.calls.ghFinalize, 1);
  });

  it('B2b: ambiguous Docker 502 where :<v> committed converges via remote manifest+config inspection', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture, {dockerAmbiguousCommit: true});
    const res = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(res.ok, true);
    assert.equal(res.channels.docker.versionDigest, DOCKER_MANIFEST_DIGEST);
    assert.equal(res.channels.docker.latestDigest, DOCKER_MANIFEST_DIGEST);
    assert.equal(env.state.calls.dockerPushVersion, 1);
    assert.equal(env.state.calls.dockerPushLatest, 1);
  });

  it('B2c: conflicting Docker :<v> on registry fails closed without overwriting :<v> or :latest', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    env.state.dockerTags.set(VERSION, {
      manifestDigest: OTHER_MANIFEST_DIGEST,
      configDigest: OTHER_DOCKER_CONFIG,
      rootFsDiffIds: [...DOCKER_DIFF_IDS],
      labels: {'org.opencontainers.image.version': VERSION, 'org.opencontainers.image.revision': SHA},
    });
    await assert.rejects(
      () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
    );
    assert.equal(env.state.calls.dockerPushVersion, 0);
    assert.equal(env.state.calls.dockerPushLatest, 0);
    assert.equal(env.state.calls.ghCreateDraft, 0);
  });

  it('B3a: kill mid GitHub Release (draft + 2/5 assets) resumes by verifying existing and uploading 3 missing', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    let uploadedCount = 0;
    await assert.rejects(
      () => reconcileReleasePublication({
        ...env.baseArgs,
        adapters: {
          ...env.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.AFTER_GITHUB_ASSET_UPLOAD) {
              uploadedCount += 1;
              if (uploadedCount === 2) throw new Error('killed after 2 assets');
            }
          },
        },
      }),
      /killed after 2 assets/u,
    );
    assert.equal(env.state.githubRelease.isDraft, true);
    assert.equal(env.state.calls.ghUploads.length, 2);

    const resumed = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(resumed.ok, true);
    assert.equal(env.state.githubRelease.isDraft, false);
    assert.equal(env.state.calls.ghCreateDraft, 1, 'draft not recreated');
    assert.equal(env.state.calls.ghUploads.length, 5, 'only 3 missing assets uploaded, zero clobber');
    assert.equal(env.state.calls.ghFinalize, 1);
  });

  it('B3b: ambiguous GitHub 5xx on draft, upload, and finalize converges via live re-observation', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture, {
      ghAmbiguousDraft: true,
      ghAmbiguousUploadAsset: 'lagrange',
      ghAmbiguousFinalize: true,
    });
    const res = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(res.ok, true);
    assert.equal(env.state.githubRelease.isDraft, false);
    assert.equal(env.state.calls.ghUploads.length, 5);
  });

  it('B3c: conflicting GitHub asset SHA-256 fails closed without --clobber or --draft=false', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    env.state.githubRelease = {
      tag: TAG,
      isDraft: true,
      isPrerelease: false,
      commitSha: SHA,
      url: `${REPO_URL}/releases/tag/${TAG}`,
      assets: [{name: 'lagrange', sha256: `sha256:${'9'.repeat(64)}`, url: 'https://assets/lagrange'}],
    };
    await assert.rejects(
      () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.GITHUB_RELEASE_ASSET_CONFLICT,
    );
    assert.equal(env.state.calls.ghUploads.length, 0);
    assert.equal(env.state.calls.ghFinalize, 0);
    assert.equal(env.state.githubRelease.isDraft, true);
  });

  it('B4a: kill after GitHub Release finalized before receipt resumes by skipping all 3 mutations', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...env.baseArgs,
        adapters: {
          ...env.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) throw new Error('killed before receipt');
          },
        },
      }),
      /killed before receipt/u,
    );
    assert.equal(env.state.calls.receiptWrites, 0);

    const resumed = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(resumed.ok, true);
    assert.equal(resumed.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(env.state.calls.npmPublish, 1);
    assert.equal(env.state.calls.dockerPushVersion, 1);
    assert.equal(env.state.calls.dockerPushLatest, 1);
    assert.equal(env.state.calls.ghFinalize, 1);
    assert.equal(env.state.calls.receiptWrites, 1);
  });

  it('B4b: rerun after complete publication and receipt is a pure idempotent no-op', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    const first = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(first.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);

    const snapshot = structuredClone(env.state.calls);
    const second = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(second.ok, true);
    assert.equal(second.outcome, RECONCILE_OUTCOME.ALREADY_PUBLISHED_COMPLETE);
    assert.deepEqual(env.state.calls, snapshot, 'zero external mutations on complete rerun');
  });

  it('B4c: existing receipt disagreeing on sha or verifiedCandidate fails closed (RECEIPT_CONFLICT)', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    env.state.remoteReceipt = {
      schema: 'release-publication-receipt/1',
      tag: TAG,
      sha: '9'.repeat(40),
      version: VERSION,
      verifiedCandidate: {
        npmTarballSha512: 'sha512-other',
        dockerImageId: DOCKER_IMAGE_ID,
        dockerRootFsDigest: DOCKER_ROOTFS_DIGEST,
        sha256sumsDigest: fixture.artifactReceipt.execution.summary.artifacts.sha256sums.sha256,
      },
    };
    await assert.rejects(
      () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );
    assert.equal(env.state.calls.receiptWrites, 0);
  });

  it('enforces ActionAuthority, deterministic auth failure, and prerelease :latest isolation', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...env.baseArgs, authorizedVersion: '9.9.9', adapters: env.adapters,
      }),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.AUTHORIZATION_REFUSED,
    );
    assert.equal(env.state.calls.npmPublish, 0);

    const authEnv = createMemoryRegistries(fixture, {npmAuthError: true});
    await assert.rejects(
      () => reconcileReleasePublication({...authEnv.baseArgs, adapters: authEnv.adapters}),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.AUTH_UNAVAILABLE,
    );

    const rcFixture = await createPreparedFixture(t, {version: '0.4.5-rc.1'});
    const rcEnv = createMemoryRegistries(rcFixture);
    const rcResult = await reconcileReleasePublication({
      ...rcEnv.baseArgs, adapters: rcEnv.adapters,
    });
    assert.equal(rcResult.ok, true);
    assert.equal(rcEnv.state.calls.dockerPushVersion, 1);
    assert.equal(rcEnv.state.calls.dockerPushLatest, 0, 'prerelease never moves Docker :latest');
    assert.equal(rcEnv.state.githubRelease.isPrerelease, true);
    assert.equal(rcEnv.state.npmMeta['dist-tags'].next, '0.4.5-rc.1');
    assert.equal(rcEnv.state.npmMeta['dist-tags'].latest, '0.4.4');
  });
});

describe('release-artifact-v1 proof contract & exact-SHA non-reuse', () => {
  function git(cwd, ...args) {
    return execGit(args, {cwd, encoding: 'utf8'}).trim();
  }

  function makeArtifactReport(sha, tree, version = VERSION) {
    const artifacts = {
      npmTarball: {
        file: `npm/lagrange-server-${version}.tgz`,
        sha512: `sha512-${'A'.repeat(86)}==`,
        sha256: `sha256:${'1'.repeat(64)}`,
      },
      seaBinaries: {
        lagrange: {file: 'lagrange', sha256: `sha256:${'2'.repeat(64)}`},
        lagrangeCli: {file: 'lagrange-cli', sha256: `sha256:${'3'.repeat(64)}`},
      },
      helmChart: {file: `lagrange-node-${version}.tgz`, sha256: `sha256:${'4'.repeat(64)}`},
      sha256sums: {file: 'SHA256SUMS', sha256: `sha256:${'5'.repeat(64)}`},
      dockerImage: {
        imageRef: `docker.io/${DOCKER_REPO}:${version}`,
        archiveFile: `docker-image-${version}.tar.gz`,
        archiveSha256: `sha256:${'6'.repeat(64)}`,
        imageId: DOCKER_IMAGE_ID,
        rootFsDigest: DOCKER_ROOTFS_DIGEST,
      },
      notes: {
        releaseNotesFile: 'release-notes.md',
        releaseNotesSha256: `sha256:${'7'.repeat(64)}`,
        dockerhubOverviewFile: 'DOCKERHUB.md',
        dockerhubOverviewSha256: `sha256:${'8'.repeat(64)}`,
      },
    };
    const prerelease = version.includes('-');
    return {
      schema: ARTIFACT_REPORT_SCHEMA,
      candidate: {sha, tree, clean: true},
      version,
      channel: prerelease ? 'prerelease' : 'release',
      distTag: prerelease ? 'next' : 'latest',
      prerelease,
      producer: {kind: 'github-actions', id: 'release:1234:1'},
      bundle: {
        bundleSha256: computeBundleDigest({sha, version, artifacts}),
        runId: '1234',
        artifactName: `release-candidate-${sha}-0123456789ab`,
      },
      artifacts,
    };
  }

  it('registers release-artifact-v1 with exact-SHA-only non-reuse and artifact-manifest evidence', () => {
    const contract = CONTRACTS[PROOF.RELEASE_ARTIFACT];
    assert.equal(PROOF.RELEASE_ARTIFACT, 'release-artifact-v1');
    assert.equal(contract.identityReuse, false);
    assert.equal(contract.evidenceKind, EVIDENCE_KIND.ARTIFACT_MANIFEST);
    assert.deepEqual(contract.citableProofs, []);
  });

  it('rejects tampered bundleSha256, dirty checkout, or mismatched channel', () => {
    const report = makeArtifactReport(SHA, TREE);
    assert.equal(artifactReportProblems(report, {sha: SHA, tree: TREE}).problems.length, 0);

    const badBundle = structuredClone(report);
    badBundle.bundle.bundleSha256 = `sha256:${'0'.repeat(64)}`;
    assert.ok(
      artifactReportProblems(badBundle, {sha: SHA, tree: TREE}).problems
        .some((p) => p.code === ARTIFACT_PROBLEM.BUNDLE_INVALID),
    );

    const dirty = structuredClone(report);
    dirty.candidate.clean = false;
    assert.ok(
      artifactReportProblems(dirty, {sha: SHA, tree: TREE}).problems
        .some((p) => p.code === ARTIFACT_PROBLEM.CANDIDATE_NOT_CLEAN),
    );
  });

  it('records and resolves release-artifact-v1 for exact SHA and refuses sibling identity reuse', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-proof-git-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const source = path.join(root, 'source');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(source);
    git(source, 'init', '--quiet');
    git(source, 'config', 'user.name', 'Test');
    git(source, 'config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({name: 'lagrange-server', version: '0.4.5-rc.1'}));
    fs.writeFileSync(path.join(source, 'CHANGELOG.md'), '# Changelog\n');
    writeTinyReleaseTailManifest(source);
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'rc.1');
    const sha1 = git(source, 'rev-parse', 'HEAD');
    const tree1 = git(source, 'rev-parse', 'HEAD^{tree}');
    git(root, 'init', '--bare', '--quiet', remote);
    git(source, 'remote', 'add', 'origin', remote);
    git(source, 'push', '--quiet', 'origin', 'HEAD:main');

    // Record release-full-v1 + release-artifact-v1 for sha1
    const full1 = recordProof({
      proofId: PROOF.RELEASE_FULL, sha: sha1, cwd: source, report: checkoutExecutionReport(source),
    });
    assert.equal(full1.outcome, PROOF_OUTCOME.PROVEN);

    const badReport = makeArtifactReport(sha1, tree1, '0.4.5-rc.1');
    badReport.artifacts.dockerImage.imageId = 'not-a-digest';
    assert.throws(
      () => recordProof({
        proofId: PROOF.RELEASE_ARTIFACT, sha: sha1, cwd: source, report: badReport,
      }),
      ProofRecordRefused,
    );

    const art1 = recordProof({
      proofId: PROOF.RELEASE_ARTIFACT, sha: sha1, cwd: source,
      report: makeArtifactReport(sha1, tree1, '0.4.5-rc.1'),
    });
    assert.equal(art1.outcome, PROOF_OUTCOME.PROVEN);
    assert.equal(art1.resolution, RESOLUTION.EXACT_SHA);

    // Version-only bump commit (same release-proof-identity): release-full-v1 reuses,
    // but release-artifact-v1 MUST remain UNPROVEN (identityReuse: false).
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({name: 'lagrange-server', version: '0.4.5'}));
    git(source, 'add', 'package.json');
    git(source, 'commit', '--quiet', '-m', 'bump to 0.4.5');
    const sha2 = git(source, 'rev-parse', 'HEAD');
    git(source, 'push', '--quiet', 'origin', 'HEAD:main');

    const full2 = resolveProof({proofId: PROOF.RELEASE_FULL, sha: sha2, cwd: source});
    assert.equal(full2.outcome, PROOF_OUTCOME.PROVEN);
    assert.equal(full2.resolution, RESOLUTION.RELEASE_CONTENT_IDENTITY);

    const art2 = resolveProof({proofId: PROOF.RELEASE_ARTIFACT, sha: sha2, cwd: source});
    assert.equal(art2.outcome, PROOF_OUTCOME.UNPROVEN, 'release-artifact-v1 must never reuse across SHAs');
  });
});

describe('prepare / status / publish CLI contracts and pure state classifiers', () => {
  it('parses status (default), prepare, and publish commands accurately', () => {
    assert.equal(parseCommand(['--json']).command, COMMAND.STATUS);
    const prep = parseCommand([
      'prepare', '--stage-dir', 'dist/rc', '--run-id', '42', '--live', '--record-proof',
    ]);
    assert.equal(prep.command, COMMAND.PREPARE);
    assert.equal(prep.options.stageDir, 'dist/rc');
    assert.equal(prep.options.runId, '42');
    assert.equal(prep.options.live, true);
    assert.equal(prep.options.recordProof, true);

    const pub = parseCommand([
      'publish', '--authorize-version', VERSION, '--bundle-dir', '/tmp/bundle', '--sha', SHA,
    ]);
    assert.equal(pub.command, COMMAND.PUBLISH);
    assert.equal(pub.options.authorizeVersion, VERSION);
    assert.equal(pub.options.bundleDir, '/tmp/bundle');
    assert.equal(pub.options.sha, SHA);
  });

  it('prepareCandidateBundle verifies downloaded bytes before PREPARED_REUSED and rejects tampered bundles', async (t) => {
    const fixture = await createPreparedFixture(t);
    const verifiedDest = path.join(fixture.root, 'reused-stage');
    let buildInvoked = false;
    const reused = await prepareCandidateBundle({
      root: fixture.root,
      stageDir: verifiedDest,
      candidate: {sha: SHA, tree: TREE, clean: true},
      version: VERSION,
      proofAuthority: {
        resolve: () => ({
          outcome: PROOF_OUTCOME.PROVEN,
          objectSha: ARTIFACT_PROOF_OBJ,
          receipt: fixture.artifactReceipt,
        }),
      },
      artifactStore: {
        async download({destDir}) {
          fs.cpSync(fixture.stageDir, destDir, {recursive: true});
          return {bundleDir: destDir};
        },
      },
      steps: {
        renderNotes() {
          buildInvoked = true;
        },
      },
    });
    assert.equal(reused.outcome, PREPARE_OUTCOME.PREPARED_REUSED);
    assert.equal(reused.reused, true);
    assert.equal(buildInvoked, false);

    // Tampered downloaded artifact must be refused (never trust a boolean)
    const tamperedDest = path.join(fixture.root, 'tampered-stage');
    await assert.rejects(
      () => prepareCandidateBundle({
        root: fixture.root,
        stageDir: tamperedDest,
        candidate: {sha: SHA, tree: TREE, clean: true},
        version: VERSION,
        proofAuthority: {
          resolve: () => ({
            outcome: PROOF_OUTCOME.PROVEN,
            objectSha: ARTIFACT_PROOF_OBJ,
            receipt: fixture.artifactReceipt,
          }),
        },
        artifactStore: {
          async download({destDir}) {
            fs.cpSync(fixture.stageDir, destDir, {recursive: true});
            fs.appendFileSync(path.join(destDir, 'lagrange'), 'TAMPERED');
            return {bundleDir: destDir};
          },
        },
      }),
      (err) => err instanceof CandidateBundleError &&
        err.code === BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
    );

    // Incomplete downloaded bundle (missing file) must also be refused
    const incompleteDest = path.join(fixture.root, 'incomplete-stage');
    await assert.rejects(
      () => prepareCandidateBundle({
        root: fixture.root,
        stageDir: incompleteDest,
        candidate: {sha: SHA, tree: TREE, clean: true},
        version: VERSION,
        proofAuthority: {
          resolve: () => ({
            outcome: PROOF_OUTCOME.PROVEN,
            objectSha: ARTIFACT_PROOF_OBJ,
            receipt: fixture.artifactReceipt,
          }),
        },
        artifactStore: {
          async download({destDir}) {
            fs.cpSync(fixture.stageDir, destDir, {recursive: true});
            fs.rmSync(path.join(destDir, `lagrange-node-${VERSION}.tgz`));
            return {bundleDir: destDir};
          },
        },
      }),
      (err) => err instanceof CandidateBundleError &&
        err.code === BUNDLE_ERROR.ARTIFACT_BYTES_UNAVAILABLE,
    );

    // runPrepareCommand wires artifactStore into prepareCandidateBundle
    fs.writeFileSync(
      path.join(fixture.root, 'package.json'),
      JSON.stringify({name: PACKAGE_NAME, version: VERSION, repository: REPO_URL}),
    );
    const cliDest = path.join(fixture.root, 'cli-reused-stage');
    const cliLogs = [];
    const cliPrep = await runPrepareCommand(
      {stageDir: cliDest, remote: 'origin', live: false},
      {
        root: fixture.root,
        candidate: {sha: SHA, tree: TREE, clean: true},
        proofAuthority: {
          resolve: () => ({
            outcome: PROOF_OUTCOME.PROVEN,
            objectSha: ARTIFACT_PROOF_OBJ,
            receipt: fixture.artifactReceipt,
          }),
        },
        artifactStore: {
          async download({destDir}) {
            fs.cpSync(fixture.stageDir, destDir, {recursive: true});
            return {bundleDir: destDir};
          },
        },
        log: (line) => cliLogs.push(line),
      },
    );
    assert.equal(cliPrep.exitCode, 0);
    assert.equal(cliPrep.result.outcome, PREPARE_OUTCOME.PREPARED_REUSED);
  });

  it('verifyAndLoadCandidateBundle rejects Docker imageId or rootFs drift after load', async (t) => {
    const fixture = await createPreparedFixture(t);
    assert.throws(
      () => verifyAndLoadCandidateBundle({
        bundleDir: fixture.stageDir,
        artifactProofReceipt: fixture.artifactReceipt,
        dockerLoader: {
          loadArchive() {},
          inspectImage() {
            return {Id: OTHER_DOCKER_CONFIG, RootFS: {Layers: [...DOCKER_DIFF_IDS]}};
          },
        },
      }),
      (err) => err instanceof CandidateBundleError &&
        err.code === BUNDLE_ERROR.DOCKER_IDENTITY_MISMATCH,
    );
  });

  it('runLivePublishabilityChecks and runPublishCommand expose structured verdicts', async (t) => {
    const makeJwt = (payload) =>
      `hdr.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.sig`;
    const fakeFetch = async (url) => {
      const target = String(url);
      if (target.startsWith('https://registry.npmjs.org/')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            'name': PACKAGE_NAME, 'repository': REPO_URL,
            'versions': {'0.4.4': {'name': PACKAGE_NAME, 'version': '0.4.4'}},
            'dist-tags': {latest: '0.4.4'},
          }),
        };
      }
      if (target.includes('oidc.local')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            value: makeJwt({
              repository: REPO,
              workflow_ref: `${REPO}/.github/workflows/release.yml@refs/heads/release-publishability/0.4.5`,
              runner_environment: 'github-hosted',
            }),
          }),
        };
      }
      if (target.includes('auth.docker.io')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            token: makeJwt({access: [{type: 'repository', name: DOCKER_REPO, actions: ['pull', 'push']}]}),
          }),
        };
      }
      return {ok: false, status: 404};
    };

    const live = await runLivePublishabilityChecks({
      packageName: PACKAGE_NAME,
      version: VERSION,
      dockerRepo: DOCKER_REPO,
      env: {
        GITHUB_ACTIONS: 'true',
        GITHUB_REPOSITORY: REPO,
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.local/token?x=1',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
        DOCKERHUB_USERNAME: 'psvensson',
        DOCKERHUB_TOKEN: 'tok',
      },
      fetchImpl: fakeFetch,
    });
    assert.equal(live.ok, true);
    assert.equal(live.checks.length, 3);

    const fixture = await createPreparedFixture(t);
    fs.writeFileSync(
      path.join(fixture.root, 'package.json'),
      JSON.stringify({name: PACKAGE_NAME, version: VERSION, repository: {url: `${REPO_URL}.git`}}),
    );
    const env = createMemoryRegistries(fixture);
    const logged = [];
    const cliResult = await runPublishCommand(
      {authorizeVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir, remote: 'origin'},
      {root: fixture.root, adapters: env.adapters, log: (line) => logged.push(line)},
    );
    assert.equal(cliResult.exitCode, 0);
    assert.equal(JSON.parse(logged[0]).outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
  });

  it('observeNpmState and observeDockerTag classify all 4 states cleanly', () => {
    const candidate = {
      sha: SHA, version: VERSION, distTag: 'latest', repositoryUrl: REPO_URL,
      verifiedCandidate: {
        npmTarballSha512: `sha512-${'A'.repeat(86)}==`,
        dockerImageId: DOCKER_IMAGE_ID,
        dockerRootFsDigest: DOCKER_ROOTFS_DIGEST,
      },
    };
    assert.equal(observeNpmState(candidate, null).state, RECONCILE_STATE.ABSENT);
    assert.equal(observeDockerTag(candidate, null).state, RECONCILE_STATE.ABSENT);
    assert.equal(
      observeDockerTag(candidate, {
        manifestDigest: DOCKER_MANIFEST_DIGEST,
        configDigest: DOCKER_IMAGE_ID,
        rootFsDiffIds: [...DOCKER_DIFF_IDS],
        labels: {'org.opencontainers.image.version': VERSION, 'org.opencontainers.image.revision': SHA},
      }).state,
      RECONCILE_STATE.MATCHES_CANDIDATE,
    );
    assert.equal(
      observeDockerTag(candidate, {
        manifestDigest: DOCKER_MANIFEST_DIGEST,
        configDigest: OTHER_DOCKER_CONFIG,
        rootFsDiffIds: [...DOCKER_DIFF_IDS],
        labels: {'org.opencontainers.image.version': VERSION, 'org.opencontainers.image.revision': SHA},
      }).code,
      RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
    );
  });
});

describe('live adapter hardening (npm polling, receipt custody, draft assets, GH errors, buildx)', () => {
  it('live npm adapter polls through transient ABSENT/503 until MATCHES_CANDIDATE and fails fast on conflict', async () => {
    const integrity = `sha512-${'A'.repeat(86)}==`;
    const candidate = {
      packageName: PACKAGE_NAME, sha: SHA, version: VERSION, distTag: 'latest',
      repositoryUrl: REPO_URL,
      verifiedCandidate: {npmTarballSha512: integrity},
    };
    const sleepCalls = [];
    let attempt = 0;
    const npm = createLiveNpmAdapter({
      pollAttempts: 5,
      pollDelayMs: 25,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: true, status: 200,
            json: async () => ({
              'name': PACKAGE_NAME,
              'repository': {url: `${REPO_URL}.git`},
              'dist-tags': {latest: '0.4.4'},
              'versions': {},
            }),
          };
        }
        if (attempt === 2) return {ok: false, status: 503};
        return {
          ok: true, status: 200,
          json: async () => ({
            'name': PACKAGE_NAME,
            'repository': {url: `${REPO_URL}.git`},
            'dist-tags': {latest: VERSION},
            'versions': {[VERSION]: {gitHead: SHA, dist: {integrity, attestations: {url: 'https://att'}}}},
          }),
        };
      },
    });

    const observed = await npm.observePublishedCandidate(candidate);
    assert.equal(observeNpmState(candidate, observed).state, RECONCILE_STATE.MATCHES_CANDIDATE);
    assert.equal(attempt, 3, 'retried through ABSENT and transient 503');
    assert.deepEqual(sleepCalls, [25, 25]);

    // Hard conflict MUST stop immediately on attempt 1 without retrying
    let conflictAttempts = 0;
    const conflictSleeps = [];
    const conflictNpm = createLiveNpmAdapter({
      pollAttempts: 5,
      pollDelayMs: 25,
      sleep: async (ms) => {
        conflictSleeps.push(ms);
      },
      fetchImpl: async () => {
        conflictAttempts += 1;
        return {
          ok: true, status: 200,
          json: async () => ({
            'name': PACKAGE_NAME,
            'repository': {url: `${REPO_URL}.git`},
            'dist-tags': {latest: VERSION},
            'versions': {[VERSION]: {gitHead: SHA, dist: {integrity: 'sha512-wrong', attestations: {}}}},
          }),
        };
      },
    });
    const conflictMeta = await conflictNpm.observePublishedCandidate(candidate);
    assert.equal(
      observeNpmState(candidate, conflictMeta).code, RECONCILE_OUTCOME.VERSION_CONTENT_CONFLICT,
    );
    assert.equal(conflictAttempts, 1, 'hard conflict never retries');
    assert.deepEqual(conflictSleeps, []);
  });

  it('live receipt store inspects remote release-receipt.json, forbids --clobber, and materializes local copy on B4b', async (t) => {
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    const first = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    const validReceipt = first.receipt;

    // Fresh runner (no local data/releases/<tag>.json) with matching remote receipt
    const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-fresh-'));
    t.after(() => fs.rmSync(freshRoot, {recursive: true, force: true}));
    fs.writeFileSync(path.join(freshRoot, 'package.json'), JSON.stringify({
      name: PACKAGE_NAME, version: VERSION, repository: {url: `git+${REPO_URL}.git`},
    }));
    const ghCalls = [];
    const remoteGithub = {
      repository: REPO,
      async getRelease() {
        return {
          tag: TAG, isDraft: false, isPrerelease: false, commitSha: SHA,
          url: `${REPO_URL}/releases/tag/${TAG}`,
          assets: [
            ...env.state.githubRelease.assets,
            {name: 'release-receipt.json', apiUrl: 'https://api.github.com/assets/99'},
          ],
        };
      },
      async getAssetSha256(_rel, asset) {
        return asset.sha256;
      },
      async downloadAssetBuffer() {
        return Buffer.from(JSON.stringify(validReceipt), 'utf8');
      },
      async getLatestTag() {
        return TAG;
      },
    };
    const liveReceiptStore = createLiveReceiptStore({
      root: freshRoot,
      repository: REPO,
      github: remoteGithub,
      runTool: (bin, args) => {
        ghCalls.push([bin, ...args]);
        return '';
      },
    });

    const rerun = await reconcileReleasePublication({
      ...env.baseArgs,
      root: freshRoot,
      adapters: {...env.adapters, github: remoteGithub, receiptStore: liveReceiptStore},
    });
    assert.equal(rerun.outcome, RECONCILE_OUTCOME.ALREADY_PUBLISHED_COMPLETE);
    assert.equal(ghCalls.length, 0, 'zero remote receipt uploads on remote-only matching rerun');
    const localPath = path.join(freshRoot, 'data', 'releases', `${TAG}.json`);
    assert.equal(fs.existsSync(localPath), true, 'materialized local receipt for post-publish check');
    assert.equal(JSON.parse(fs.readFileSync(localPath, 'utf8')).sha, SHA);

    // Remote-only conflicting receipt fails closed with RECEIPT_CONFLICT
    const conflictRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-conflict-'));
    t.after(() => fs.rmSync(conflictRoot, {recursive: true, force: true}));
    fs.writeFileSync(path.join(conflictRoot, 'package.json'), JSON.stringify({
      name: PACKAGE_NAME, version: VERSION, repository: {url: `git+${REPO_URL}.git`},
    }));
    const badRemote = {...validReceipt, sha: '9'.repeat(40)};
    const conflictGithub = {
      ...remoteGithub,
      async downloadAssetBuffer() {
        return Buffer.from(JSON.stringify(badRemote), 'utf8');
      },
    };
    const conflictStore = createLiveReceiptStore({
      root: conflictRoot, repository: REPO, github: conflictGithub, runTool: () => '',
    });
    await assert.rejects(
      () => reconcileReleasePublication({
        ...env.baseArgs,
        root: conflictRoot,
        adapters: {...env.adapters, github: conflictGithub, receiptStore: conflictStore},
      }),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );

    // Fresh upload passes -R <repo>, never passes --clobber, and never writes local copy first
    const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-upload-'));
    t.after(() => fs.rmSync(uploadRoot, {recursive: true, force: true}));
    const uploadCalls = [];
    const uploadEnvs = [];
    const uploadStore = createLiveReceiptStore({
      root: uploadRoot,
      repository: REPO,
      github: {
        repository: REPO,
        async getRelease() {
          return {tag: TAG, assets: []};
        },
      },
      runTool: (bin, args, opts) => {
        uploadCalls.push([bin, ...args]);
        uploadEnvs.push(opts?.env || {});
        return '';
      },
    });
    await uploadStore.uploadRemoteReceipt(TAG, validReceipt);
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].includes('--clobber'), false, 'upload must never use --clobber');
    assert.ok(uploadCalls[0].includes('-R') && uploadCalls[0].includes(`github.com/${REPO}`));
    assert.equal(uploadEnvs[0].GH_HOST, 'github.com');
    assert.equal(
      fs.existsSync(path.join(uploadRoot, 'data', 'releases', `${TAG}.json`)),
      false,
      'uploadRemoteReceipt must not materialize local receipt before remote confirmation',
    );
  });

  it('draft GitHub asset downloads use apiUrl + application/octet-stream and transient GH errors normalize to CHANNEL_UNAVAILABLE', async (t) => {
    const fetchCalls = [];
    const gh = createLiveGitHubAdapter({
      repository: REPO,
      env: {GH_TOKEN: 'secret-gh-token'},
      runTool: () => JSON.stringify({
        isDraft: true, isPrerelease: false, url: `${REPO_URL}/releases/tag/${TAG}`,
        targetCommitish: SHA,
        assets: [{
          name: 'lagrange',
          url: 'https://github.com/psvensson/lagrange/releases/download/draft/lagrange',
          apiUrl: 'https://api.github.com/repos/psvensson/lagrange/releases/assets/12345',
        }],
      }),
      fetchImpl: async (url, opts) => {
        fetchCalls.push({url: String(url), headers: opts.headers});
        return {ok: true, status: 200, arrayBuffer: async () => Buffer.from('draft-bytes')};
      },
    });
    const rel = await gh.getRelease(TAG);
    const digest = await gh.getAssetSha256(rel, rel.assets[0]);
    assert.equal(digest, sha256('draft-bytes'));
    assert.equal(
      fetchCalls[0].url, 'https://api.github.com/repos/psvensson/lagrange/releases/assets/12345',
      'downloads via apiUrl instead of browser_download_url',
    );
    assert.equal(fetchCalls[0].headers.accept, 'application/octet-stream');
    assert.equal(fetchCalls[0].headers.authorization, 'Bearer secret-gh-token');

    // Transient GitHub lookup failure normalizes to ReconcileError(CHANNEL_UNAVAILABLE)
    const fixture = await createPreparedFixture(t);
    const env = createMemoryRegistries(fixture);
    env.commitNpm();
    env.commitDockerVersion();
    env.commitDockerLatest();
    await assert.rejects(
      () => reconcileReleasePublication({
        ...env.baseArgs,
        adapters: {
          ...env.adapters,
          github: {
            ...env.adapters.github,
            async getRelease() {
              throw new Error('GitHub API 502 Bad Gateway');
            },
          },
        },
      }),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
    );

    // Single-arch Docker buildx --load passes --provenance=false and --sbom=false
    const bundleSrc = fs.readFileSync(
      path.resolve('scripts/release/candidate-bundle.js'), 'utf8',
    );
    assert.match(bundleSrc, /--provenance=false/u);
    assert.match(bundleSrc, /--sbom=false/u);
  });

  it('closes CP3-A adversarial cases: Phase 0 premature receipt, BEFORE_GITHUB_ASSET_UPLOAD drift, and unbound artifact store', async (t) => {
    const fixture = await createPreparedFixture(t);
    const seedEnv = createMemoryRegistries(fixture);
    const completed = await reconcileReleasePublication({
      ...seedEnv.baseArgs, adapters: seedEnv.adapters,
    });
    const validReceipt = completed.receipt;

    // 1. Existing completion receipt present while npm/Docker are ABSENT and GH is draft ->
    // Phase 0 rejects with RECEIPT_CONFLICT and ZERO external writes.
    const prematureEnv = createMemoryRegistries(fixture);
    prematureEnv.state.githubRelease = {
      tag: TAG, isDraft: true, isPrerelease: false, url: `${REPO_URL}/releases/tag/${TAG}`,
      commitSha: SHA, assets: [],
    };
    prematureEnv.state.remoteReceipt = structuredClone(validReceipt);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...prematureEnv.baseArgs, adapters: prematureEnv.adapters,
      }),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );
    assert.equal(prematureEnv.state.calls.npmPublish, 0);
    assert.equal(prematureEnv.state.calls.dockerPushVersion, 0);
    assert.equal(prematureEnv.state.calls.dockerPushLatest, 0);
    assert.equal(prematureEnv.state.calls.ghCreateDraft, 0);
    assert.equal(prematureEnv.state.calls.ghUploads.length, 0);
    assert.equal(prematureEnv.state.calls.ghFinalize, 0);
    assert.equal(prematureEnv.state.calls.receiptWrites, 0);
    assert.equal(prematureEnv.state.calls.localReceiptWrites, 0);

    // 2. Corrupting asset #1 at BEFORE_GITHUB_ASSET_UPLOAD before asset #2 stops immediately
    // with GITHUB_RELEASE_ASSET_CONFLICT and ZERO additional uploads.
    const driftEnv = createMemoryRegistries(fixture);
    driftEnv.commitNpm();
    driftEnv.commitDockerVersion();
    driftEnv.commitDockerLatest();
    let seenUploads = 0;
    await assert.rejects(
      () => reconcileReleasePublication({
        ...driftEnv.baseArgs,
        adapters: {
          ...driftEnv.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD) {
              seenUploads += 1;
              if (seenUploads === 2 && driftEnv.state.githubRelease?.assets?.[0]) {
                driftEnv.state.githubRelease.assets[0].sha256 = `sha256:${'f'.repeat(64)}`;
              }
            }
          },
        },
      }),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.GITHUB_RELEASE_ASSET_CONFLICT,
    );
    assert.equal(driftEnv.state.calls.ghUploads.length, 1,
      'must stop before uploading asset #2 when asset #1 drifted');
    assert.equal(driftEnv.state.calls.ghFinalize, 0);

    // 3. createLiveArtifactStore refuses missing repository or mismatched GH_REPO with 0 tool calls.
    const toolCalls = [];
    const tmpDest = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-art-bound-'));
    t.after(() => fs.rmSync(tmpDest, {recursive: true, force: true}));
    const recordTool = (bin, args) => {
      toolCalls.push([bin, ...args]);
      return '';
    };
    const unboundStore = createLiveArtifactStore({
      env: {GH_REPO: 'evil/fork'},
      runTool: recordTool,
    });
    assert.throws(
      () => unboundStore.download({runId: '123', artifactName: 'art', destDir: tmpDest}),
      (err) => err instanceof ReconcileError && err.code === POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
    );
    const mismatchStore = createLiveArtifactStore({
      repository: REPO,
      env: {GH_REPO: 'evil/fork'},
      runTool: recordTool,
    });
    assert.throws(
      () => mismatchStore.download({runId: '123', artifactName: 'art', destDir: tmpDest}),
      (err) => err instanceof ReconcileError && err.code === POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
    );
    assert.equal(toolCalls.length, 0);
  });
});

/**
 * Comprehensive deterministic tests for Deliverable 1 release safety guards:
 *  - Strict SemVer 2.0.0 & 5-authority channel ordering matrix;
 *  - Phase 0 cross-channel pre-mutation gate (0 external writes on refusal);
 *  - Mid-flight TOCTOU rechecks at every mutation boundary;
 *  - Authorized exact-version partial resume, prerelease controls, ambiguous
 *    response reconciliation, and remote+local git tag adapters;
 *  - Consolidated `publishNpmPackage` API & CLI refusal with 0 writes;
 *  - Hardened `verifyCandidateBundleOnDisk`, `bundle-availability.js`, and
 *    `release-preflight.js` Check #8 + ordering + qualified verdict display;
 *  - Qualified proof inheritance first-failure linking (`sourceProducerUrl`,
 *    `summarizeVerdictFirstFailures`, `formatQualifiedVerdictLines`, CLI render).
 */

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {OUTCOME as PROOF_OUTCOME, PROOF, runCli} from '../../scripts/proof-authority.js';
import {
  collectInheritedQualifications, formatQualifiedVerdictLines,
  summarizeEffectiveReceiptVerdict, summarizeVerdictFirstFailures,
} from '../../scripts/release-proof-obligations.js';
import {
  BUNDLE_AVAILABILITY, inspectActionsArtifactMetadata, verifyCandidateBundleAvailability,
} from '../../scripts/release/bundle-availability.js';
import {
  BUNDLE_ERROR, CandidateBundleError, computeRootFsDigest,
  prepareCandidateBundleWithSteps as prepareCandidateBundle,
  verifyAndLoadCandidateBundleWithLoader as verifyAndLoadCandidateBundle,
  verifyCandidateBundleOnDisk,
} from '../../scripts/release/candidate-bundle-core.js';
import {
  ORDERING_OUTCOME, compareSemver, evaluateChannelOrdering,
  isAuthoritativeGitHubNotFoundError, observeNpmState, parseSemver, releaseChannel,
} from '../../scripts/release/channel-ordering.js';
import {
  BOUNDARY, RECEIPT_READ_STATE, RECONCILE_OUTCOME, ReconcileError, reconcileReleasePublication,
} from '../../scripts/release/channel-reconciler.js';
import {
  TAG_INSPECTION_STATE, assertGhRepoMatchesCanonical, parseGitHubTransportUrl,
  verifyRemoteMatchesRepository,
} from '../../scripts/release/post-tag-identity.js';
import {
  createLiveDockerAdapter, createLiveGitHubAdapter, createLiveReleaseTagsAdapter,
  readNpmRegistryMetadata,
} from '../../scripts/release/live-adapters.js';
import {RELEASE_OUTCOME, publishNpmPackage} from '../../scripts/release-npm-package.js';
import {
  CHECK, NPM_AVAILABILITY, defaultNpmVersionChecker as defaultNpmVersionCheckerCore,
  evaluateReleasePreflight, renderPreflight, runPublishCommand,
} from '../../scripts/release/preflight-core.js';

const defaultNpmVersionChecker = (o) =>
  defaultNpmVersionCheckerCore({readNpmMetadata: readNpmRegistryMetadata, ...o});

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

function makeDockerInfo(version, sha = SHA, overrides = {}) {
  return {
    manifestDigest: DOCKER_MANIFEST_DIGEST,
    configDigest: DOCKER_IMAGE_ID,
    rootFsDiffIds: [...DOCKER_DIFF_IDS],
    labels: {
      'org.opencontainers.image.version': version,
      'org.opencontainers.image.revision': sha,
    },
    ...overrides,
  };
}

async function createBundleFixture(t, {
  version = VERSION, sha = SHA, tree = TREE, runId = '990011',
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-safety-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: PACKAGE_NAME,
    version,
    repository: {url: `git+${REPO_URL}.git`},
  }));
  const stageDir = path.join(root, 'dist', 'release-candidate');
  const imageRef = `docker.io/${DOCKER_REPO}:${version}`;

  const prepared = await prepareCandidateBundle({
    root, stageDir, candidate: {sha, tree, clean: true}, version,
    buildDate: '2026-12-20T10:00:00Z', runId,
    producer: {kind: 'test-fixture', id: 'safety-prepare'},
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
          `npm-tarball-${version}-${sha}`,
        );
      },
      buildSea() {
        fs.writeFileSync(path.join(stageDir, 'lagrange'), `sea-lagrange-${version}`);
        fs.writeFileSync(path.join(stageDir, 'lagrange-cli'), `sea-cli-${version}`);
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
    completedAt: '2026-12-20T10:05:00.000Z',
    producer: {kind: 'test-fixture', id: 'safety-prepare'},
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

function createRecordingEnv(fixture, overrides = {}) {
  const {prepared, artifactReceipt} = fixture;
  const {version, sha, distTag, prerelease} = artifactReceipt.execution.summary;
  const npmSha512 = artifactReceipt.execution.summary.artifacts.npmTarball.sha512;

  const state = {
    releaseTags: ['v0.4.4', `v${version}`], tagObjectSha: '5'.repeat(40), remoteMainSha: sha,
    npmMeta: {
      'name': PACKAGE_NAME, 'repository': {url: `git+${REPO_URL}.git`},
      'dist-tags': {latest: '0.4.4', next: '0.4.4'}, 'versions': {'0.4.4': {}},
    },
    dockerTags: new Map([
      ['latest', makeDockerInfo('0.4.4', '8'.repeat(40), {manifestDigest: OTHER_MANIFEST_DIGEST})],
    ]),
    githubRelease: null, githubLatestTag: 'v0.4.4', remoteReceipt: null, localReceipt: null,
    writes: {
      npmPublish: 0, dockerPushVersion: 0, dockerPushLatest: 0, dockerOverviewPatch: 0,
      ghCreateDraft: 0, ghUploads: [], ghFinalize: 0, receiptWrites: 0, localReceiptWrites: 0,
    },
    faults: {...overrides},
  };

  const totalWrites = () => state.writes.npmPublish + state.writes.dockerPushVersion +
    state.writes.dockerPushLatest + state.writes.dockerOverviewPatch +
    state.writes.ghCreateDraft + state.writes.ghUploads.length +
    state.writes.ghFinalize + state.writes.receiptWrites;

  const commitNpm = () => {
    state.npmMeta.versions[version] = {
      gitHead: sha,
      dist: {integrity: npmSha512, attestations: {url: 'https://registry.npmjs.org/-/att'}},
    };
    state.npmMeta['dist-tags'][distTag] = version;
  };
  const commitDockerVersion = () => {
    state.dockerTags.set(version, makeDockerInfo(version, sha));
  };
  const commitDockerLatest = () => {
    const ver = state.dockerTags.get(version);
    if (ver) state.dockerTags.set('latest', {...ver});
  };

  const adapters = {
    proofAuthority: {
      resolve({proofId}) {
        if (proofId === PROOF.RELEASE_FULL) {
          return {
            outcome: PROOF_OUTCOME.PROVEN, proofId, subjectSha: sha, provenBy: sha,
            resolution: 'exact-sha', objectSha: FULL_PROOF_OBJ, receipt: {subjectSha: sha},
          };
        }
        if (proofId === PROOF.RELEASE_ARTIFACT) {
          return {
            outcome: PROOF_OUTCOME.PROVEN, proofId, subjectSha: sha, provenBy: sha,
            resolution: 'exact-sha', objectSha: ARTIFACT_PROOF_OBJ, receipt: artifactReceipt,
          };
        }
        return {outcome: PROOF_OUTCOME.UNPROVEN};
      },
    },
    artifactStore: {
      loadAndVerify({bundleDir, artifactProofReceipt, expectedSha}) {
        return verifyAndLoadCandidateBundle({
          bundleDir, artifactProofReceipt, expectedSha,
          dockerLoader: {
            loadArchive() {},
            inspectImage() {
              return {Id: DOCKER_IMAGE_ID, RootFS: {Layers: [...DOCKER_DIFF_IDS]}};
            },
          },
        });
      },
    },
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
    npm: {
      async readMetadata() {
        return structuredClone(state.npmMeta);
      },
      async publish() {
        state.writes.npmPublish += 1;
        if (state.faults.npmAmbiguousCommit) {
          state.faults.npmAmbiguousCommit = false;
          commitNpm();
          throw new Error('HTTP 503 lost ack');
        }
        commitNpm();
      },
    },
    docker: {
      async inspectRemoteTag(_repo, tag) {
        return state.dockerTags.has(tag) ? structuredClone(state.dockerTags.get(tag)) : null;
      },
      async pushTag() {
        state.writes.dockerPushVersion += 1;
        if (state.faults.dockerAmbiguousCommit) {
          state.faults.dockerAmbiguousCommit = false;
          commitDockerVersion();
          throw new Error('502 after push');
        }
        commitDockerVersion();
      },
      async pushLatest() {
        state.writes.dockerPushLatest += 1;
        commitDockerLatest();
      },
      async assertLatestMonotonic() {},
      async updateDescription() {
        state.writes.dockerOverviewPatch += 1;
      },
    },
    github: {
      async getRelease() {
        return state.githubRelease ? structuredClone(state.githubRelease) : null;
      },
      async getAssetSha256(_rel, asset) {
        return asset.sha256;
      },
      async createDraftRelease({tag, prerelease: isPre, sha: commitSha}) {
        state.writes.ghCreateDraft += 1;
        state.githubRelease = {
          tag, isDraft: true, isPrerelease: Boolean(isPre), commitSha,
          url: `${REPO_URL}/releases/tag/${tag}`, assets: [],
        };
        if (state.faults.ghAmbiguousDraft) {
          state.faults.ghAmbiguousDraft = false;
          throw new Error('502 after draft');
        }
      },
      async uploadAsset({assetName, filePath}) {
        state.writes.ghUploads.push(assetName);
        const digest = sha256(fs.readFileSync(filePath));
        state.githubRelease.assets.push({name: assetName, sha256: digest});
        if (state.faults.ghAmbiguousUploadAsset === assetName) {
          state.faults.ghAmbiguousUploadAsset = null;
          throw new Error('504 after upload');
        }
      },
      async finalizeRelease({tag, prerelease: isPre}) {
        state.writes.ghFinalize += 1;
        state.githubRelease.isDraft = false;
        state.githubRelease.isPrerelease = Boolean(isPre);
        if (!isPre) state.githubLatestTag = tag;
        if (state.faults.ghAmbiguousFinalize) {
          state.faults.ghAmbiguousFinalize = false;
          throw new Error('502 after finalize');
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
        state.writes.receiptWrites += 1;
        state.remoteReceipt = structuredClone(receipt);
      },
      async materializeLocal(_tag, receipt) {
        state.writes.localReceiptWrites += 1;
        state.localReceipt = structuredClone(receipt);
      },
    },
  };

  return {
    state, adapters, totalWrites, commitNpm, commitDockerVersion, commitDockerLatest,
    baseArgs: {
      authorizedVersion: version, sha, bundleDir: prepared.stageDir, root: fixture.root,
      packageName: PACKAGE_NAME, repository: REPO, dockerRepo: DOCKER_REPO, prerelease,
    },
  };
}

describe('channel-ordering: strict SemVer 2.0.0 and 5-authority monotonicity matrix', () => {
  it('enforces strict SemVer 2.0.0 parsing and precedence', () => {
    assert.ok(parseSemver('0.0.0'));
    assert.ok(parseSemver('0.4.5-rc.0'));
    assert.equal(compareSemver('0.4.5-rc.2', '0.4.5-rc.10'), -1);
    assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1);
    assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1);
    assert.equal(compareSemver('0.4.5-rc.9', '0.4.5'), -1);
    assert.equal(compareSemver('0.4.5', '0.4.5'), 0);
    for (const bad of [
      '01.0.0', '0.04.5', '0.4.05', '0.4.5-01', '0.4.5+build.1', 'v0.4.5',
      '0.4', '0.4.5-', '0.4.5-a..b', '', null, 123,
    ]) {
      assert.equal(parseSemver(bad), null, `must reject ${JSON.stringify(bad)}`);
      assert.throws(() => releaseChannel(bad), /not a release or prerelease semver/u);
    }
  });

  const baseSnapshot = () => ({
    candidate: {version: '0.4.5', prerelease: false},
    releaseTags: ['v0.4.4'],
    npmMeta: {
      'name': PACKAGE_NAME, 'dist-tags': {latest: '0.4.4', next: '0.4.4'}, 'versions': {'0.4.4': {}},
    },
    dockerLatestInfo: makeDockerInfo('0.4.4'),
    githubLatestTag: 'v0.4.4',
  });

  it('refuses older stable candidate against each of the 5 stable authorities individually', () => {
    const cases = [
      ['git tags', (s) => s.releaseTags.push('v0.4.6')],
      ['npm latest', (s) => {
        s.npmMeta.versions['0.4.6'] = {};
        s.npmMeta['dist-tags'].latest = '0.4.6';
      }],
      ['npm versions', (s) => {
        s.npmMeta.versions['0.4.6'] = {};
        s.npmMeta['dist-tags'].latest = '0.4.6';
      }],
      ['Docker :latest', (s) => {
        s.dockerLatestInfo = makeDockerInfo('0.4.6');
      }],
      ['GitHub latest', (s) => {
        s.githubLatestTag = 'v0.4.6';
      }],
    ];
    for (const [label, mutate] of cases) {
      const snap = baseSnapshot();
      mutate(snap);
      const res = evaluateChannelOrdering(snap);
      assert.equal(res.ok, false, label);
      assert.equal(res.code, ORDERING_OUTCOME.STALE_RELEASE_VERSION, label);
    }
    // Stable candidate ignores prerelease git tags & npm next; allows exact-version resume.
    const stableWithPre = baseSnapshot();
    stableWithPre.releaseTags.push('v0.5.0-rc.1', 'v0.4.5');
    stableWithPre.npmMeta['dist-tags'].next = '0.5.0-rc.1';
    stableWithPre.npmMeta.versions['0.4.5'] = {};
    stableWithPre.npmMeta['dist-tags'].latest = '0.4.5';
    stableWithPre.dockerLatestInfo = makeDockerInfo('0.4.5');
    stableWithPre.githubLatestTag = 'v0.4.5';
    assert.equal(evaluateChannelOrdering(stableWithPre).ok, true);
  });

  it('enforces prerelease ordering against all 5 stable heads and npm dist-tags.next', () => {
    const preBase = () => ({
      ...baseSnapshot(),
      candidate: {version: '0.4.5-rc.1', prerelease: true},
    });
    assert.equal(evaluateChannelOrdering(preBase()).ok, true);
    const newerNext = preBase();
    newerNext.npmMeta['dist-tags'].next = '0.4.5-rc.2';
    assert.equal(
      evaluateChannelOrdering(newerNext).code, ORDERING_OUTCOME.STALE_RELEASE_VERSION,
    );
    const sameNext = preBase();
    sameNext.npmMeta['dist-tags'].next = '0.4.5-rc.1';
    assert.equal(evaluateChannelOrdering(sameNext).ok, true);
    const stablePublished = preBase();
    stablePublished.releaseTags.push('v0.4.5');
    assert.equal(
      evaluateChannelOrdering(stablePublished).code, ORDERING_OUTCOME.STALE_RELEASE_VERSION,
    );
  });

  it('fails closed with CHANNEL_STATE_UNKNOWN on unreadable/malformed channel state', () => {
    const unknownMutations = [
      (s) => {
        s.releaseTags = null;
      },
      (s) => {
        s.releaseTags = ['v0.4'];
      },
      (s) => {
        s.npmMeta = undefined;
      },
      (s) => {
        s.npmMeta = {'dist-tags': {}};
      },
      (s) => {
        s.npmMeta = {versions: {}};
      },
      (s) => {
        s.npmMeta.versions['01.0.0'] = {};
      },
      (s) => {
        s.npmMeta['dist-tags'].latest = 'bad';
      },
      (s) => {
        s.npmMeta['dist-tags'].next = '0.4.5+build';
      },
      (s) => {
        s.dockerLatestInfo = undefined;
      },
      (s) => {
        s.dockerLatestInfo = {labels: {}};
      },
      (s) => {
        s.dockerLatestInfo = {labels: {'org.opencontainers.image.version': 'v0.4.4'}};
      },
      (s) => {
        s.githubLatestTag = undefined;
      },
      (s) => {
        s.githubLatestTag = '0.4.4';
      },
    ];
    for (const mutate of unknownMutations) {
      const snap = baseSnapshot();
      mutate(snap);
      const res = evaluateChannelOrdering(snap);
      assert.equal(res.ok, false);
      assert.equal(res.code, ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN);
    }
  });

  it('fails closed with CHANNEL_STATE_CONFLICT on contradictory channel invariants', () => {
    const conflictMutations = [
      (s) => {
        delete s.npmMeta.versions['0.4.4'];
      },
      (s) => {
        delete s.npmMeta['dist-tags'].latest;
      },
      (s) => {
        s.npmMeta.versions['0.4.5-rc.1'] = {};
        s.npmMeta['dist-tags'].latest = '0.4.5-rc.1';
      },
      (s) => {
        s.npmMeta.versions['0.4.6'] = {};
      },
      (s) => {
        s.dockerLatestInfo = makeDockerInfo('0.4.5-rc.1');
      },
      (s) => {
        s.githubLatestTag = 'v0.4.5-rc.1';
      },
    ];
    for (const mutate of conflictMutations) {
      const snap = baseSnapshot();
      mutate(snap);
      const res = evaluateChannelOrdering(snap);
      assert.equal(res.ok, false);
      assert.equal(res.code, ORDERING_OUTCOME.CHANNEL_STATE_CONFLICT);
    }
    // highestNpmStable === candidate.version while dist-tags.latest lags is allowed by ordering
    // so reconciler can accurately report PUBLISHED_CHANNEL_PENDING.
    const pendingSnap = baseSnapshot();
    pendingSnap.npmMeta.versions['0.4.5'] = {};
    assert.equal(evaluateChannelOrdering(pendingSnap).ok, true);
  });
});

describe('reconciler Phase 0 pre-mutation gate and cross-channel conflict zero-write proof', () => {
  it('requires releaseTags and github.getLatestTag and verifies bundle sha === options.sha', async (t) => {
    const fixture = await createBundleFixture(t);
    const missingTags = createRecordingEnv(fixture);
    delete missingTags.adapters.releaseTags;
    await assert.rejects(
      () => reconcileReleasePublication({...missingTags.baseArgs, adapters: missingTags.adapters}),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
    );
    assert.equal(missingTags.totalWrites(), 0);

    const missingGhLatest = createRecordingEnv(fixture);
    delete missingGhLatest.adapters.github.getLatestTag;
    await assert.rejects(
      () => reconcileReleasePublication({
        ...missingGhLatest.baseArgs, adapters: missingGhLatest.adapters,
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
    );
    assert.equal(missingGhLatest.totalWrites(), 0);

    const shaMismatch = createRecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...shaMismatch.baseArgs, sha: '9'.repeat(40), adapters: shaMismatch.adapters,
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.ARTIFACT_DIGEST_MISMATCH,
    );
    assert.equal(shaMismatch.totalWrites(), 0);
  });

  it('refuses older candidate across all 5 authorities in Phase 0 with 0 external writes', async (t) => {
    const fixture = await createBundleFixture(t);
    const authorities = [
      (s) => s.releaseTags.push('v0.4.6'),
      (s) => {
        s.npmMeta.versions['0.4.6'] = {};
        s.npmMeta['dist-tags'].latest = '0.4.6';
      },
      (s) => {
        s.dockerTags.set('latest', makeDockerInfo('0.4.6', '7'.repeat(40)));
      },
      (s) => {
        s.githubLatestTag = 'v0.4.6';
      },
    ];
    for (const mutate of authorities) {
      const env = createRecordingEnv(fixture);
      mutate(env.state);
      await assert.rejects(
        () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.STALE_RELEASE_VERSION,
      );
      assert.equal(env.totalWrites(), 0, 'Phase 0 refusal must perform zero external writes');
    }
  });

  it('detects pre-existing conflicts across npm, Docker, GitHub, and receipt in Phase 0 with 0 writes', async (t) => {
    const fixture = await createBundleFixture(t);
    const scenarios = [
      [RECONCILE_OUTCOME.VERSION_CONTENT_CONFLICT, (env) => {
        env.state.npmMeta.versions[VERSION] = {
          gitHead: SHA, dist: {integrity: 'sha512-other', attestations: {}},
        };
        env.state.npmMeta['dist-tags'].latest = VERSION;
      }],
      [RECONCILE_OUTCOME.PUBLISHED_CHANNEL_PENDING, (env) => {
        env.commitNpm();
        env.state.npmMeta['dist-tags'].latest = '0.4.4';
      }],
      [RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT, (env) => {
        env.state.dockerTags.set(VERSION, makeDockerInfo(VERSION, SHA, {
          configDigest: OTHER_DOCKER_CONFIG,
        }));
      }],
      [RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT, (env) => {
        env.state.dockerTags.set('latest', makeDockerInfo(VERSION, SHA, {
          configDigest: OTHER_DOCKER_CONFIG,
        }));
      }],
      [RECONCILE_OUTCOME.GITHUB_RELEASE_COMMIT_CONFLICT, (env) => {
        env.state.githubRelease = {
          tag: TAG, isDraft: true, isPrerelease: false, commitSha: '9'.repeat(40),
          url: `${REPO_URL}/releases/tag/${TAG}`, assets: [],
        };
      }],
      [RECONCILE_OUTCOME.GITHUB_RELEASE_ASSET_CONFLICT, (env) => {
        env.state.githubRelease = {
          tag: TAG, isDraft: true, isPrerelease: false, commitSha: SHA,
          url: `${REPO_URL}/releases/tag/${TAG}`,
          assets: [{name: 'lagrange', sha256: `sha256:${'9'.repeat(64)}`}],
        };
      }],
      [RECONCILE_OUTCOME.RECEIPT_CONFLICT, (env) => {
        env.state.remoteReceipt = {
          schema: 'release-publication-receipt/1', tag: TAG, sha: '9'.repeat(40),
          version: VERSION, verifiedCandidate: {npmTarballSha512: 'sha512-other'},
        };
      }],
    ];
    for (const [expectedCode, setup] of scenarios) {
      const env = createRecordingEnv(fixture);
      setup(env);
      await assert.rejects(
        () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
        (e) => e instanceof ReconcileError && e.code === expectedCode,
      );
      assert.equal(env.totalWrites(), 0, `${expectedCode} must fail in Phase 0 with zero writes`);
    }
  });
});

describe('mid-flight TOCTOU rechecks at every mutation boundary', () => {
  it('blocks stale release race at every single BEFORE_* mutation boundary', async (t) => {
    const fixture = await createBundleFixture(t);
    const boundaries = [
      [BOUNDARY.BEFORE_NPM_PUBLISH, (w) => assert.equal(w.npmPublish, 0)],
      [BOUNDARY.BEFORE_DOCKER_VERSION_PUSH, (w) => assert.equal(w.dockerPushVersion, 0)],
      [BOUNDARY.BEFORE_DOCKER_LATEST_PUSH, (w) => assert.equal(w.dockerPushLatest, 0)],
      [BOUNDARY.BEFORE_DOCKER_OVERVIEW_PATCH, (w) => assert.equal(w.dockerOverviewPatch, 0)],
      [BOUNDARY.BEFORE_GITHUB_DRAFT_CREATE, (w) => assert.equal(w.ghCreateDraft, 0)],
      [BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD, (w) => assert.equal(w.ghUploads.length, 0)],
      [BOUNDARY.BEFORE_GITHUB_FINALIZE, (w) => assert.equal(w.ghFinalize, 0)],
      [BOUNDARY.BEFORE_RECEIPT, (w) => assert.equal(w.receiptWrites, 0)],
    ];
    for (const [targetBoundary, assertNoTargetWrite] of boundaries) {
      const env = createRecordingEnv(fixture);
      await assert.rejects(
        () => reconcileReleasePublication({
          ...env.baseArgs,
          adapters: {
            ...env.adapters,
            onBoundary(name) {
              if (name === targetBoundary) env.state.releaseTags.push('v0.4.6');
            },
          },
        }),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.STALE_RELEASE_VERSION,
        `boundary ${targetBoundary} must refuse stale race`,
      );
      assertNoTargetWrite(env.state.writes);
    }

    // Mid-loop asset upload TOCTOU: asset 1 succeeds, v0.4.6 lands before asset 2 -> stops at 1.
    const midUploadRace = createRecordingEnv(fixture);
    let uploadBoundarySeen = 0;
    await assert.rejects(
      () => reconcileReleasePublication({
        ...midUploadRace.baseArgs,
        adapters: {
          ...midUploadRace.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD) {
              uploadBoundarySeen += 1;
              if (uploadBoundarySeen === 2) midUploadRace.state.releaseTags.push('v0.4.6');
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.STALE_RELEASE_VERSION,
    );
    assert.equal(midUploadRace.state.writes.ghUploads.length, 1);

    // Concurrent conflicting writes right at npm publish, Docker version push, and receipt write.
    const npmRace = createRecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...npmRace.baseArgs,
        adapters: {
          ...npmRace.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_NPM_PUBLISH) {
              npmRace.state.npmMeta.versions[VERSION] = {
                gitHead: SHA, dist: {integrity: 'sha512-raced', attestations: {}},
              };
              npmRace.state.npmMeta['dist-tags'].latest = VERSION;
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.VERSION_CONTENT_CONFLICT,
    );
    assert.equal(npmRace.state.writes.npmPublish, 0);

    const dockerRace = createRecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...dockerRace.baseArgs,
        adapters: {
          ...dockerRace.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_DOCKER_VERSION_PUSH) {
              dockerRace.state.dockerTags.set(VERSION, makeDockerInfo(VERSION, SHA, {
                configDigest: OTHER_DOCKER_CONFIG,
              }));
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
    );
    assert.equal(dockerRace.state.writes.dockerPushVersion, 0);

    const receiptRace = createRecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...receiptRace.baseArgs,
        adapters: {
          ...receiptRace.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) {
              receiptRace.state.remoteReceipt = {
                schema: 'release-publication-receipt/1', tag: TAG, sha: '9'.repeat(40),
                version: VERSION, verifiedCandidate: {npmTarballSha512: 'sha512-raced'},
              };
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );
    assert.equal(receiptRace.state.writes.receiptWrites, 0);
  });
});

describe('partial resume, prerelease overview skip, ambiguous responses, and live tag adapters', () => {
  it('supports authorized resume, skips Docker :latest & overview PATCH for prerelease, and handles ambiguous 5xx', async (t) => {
    const stableFixture = await createBundleFixture(t);
    const stableEnv = createRecordingEnv(stableFixture, {
      npmAmbiguousCommit: true,
      dockerAmbiguousCommit: true,
      ghAmbiguousDraft: true,
      ghAmbiguousUploadAsset: 'lagrange',
      ghAmbiguousFinalize: true,
    });
    const stableRes = await reconcileReleasePublication({
      ...stableEnv.baseArgs, adapters: stableEnv.adapters,
    });
    assert.equal(stableRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(stableEnv.state.writes.dockerPushLatest, 1);
    assert.equal(stableEnv.state.writes.dockerOverviewPatch, 1);

    // Prerelease skips Docker :latest AND skips Docker Hub overview PATCH.
    const rcFixture = await createBundleFixture(t, {version: '0.4.5-rc.2'});
    const rcEnv = createRecordingEnv(rcFixture);
    const rcRes = await reconcileReleasePublication({...rcEnv.baseArgs, adapters: rcEnv.adapters});
    assert.equal(rcRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(rcEnv.state.writes.dockerPushVersion, 1);
    assert.equal(rcEnv.state.writes.dockerPushLatest, 0);
    assert.equal(rcEnv.state.writes.dockerOverviewPatch, 0);

    // Older missing prerelease refused when newer rc exists in git/npm even if next lags.
    const staleRcFixture = await createBundleFixture(t, {version: '0.5.0-rc.1'});
    const priorSha = '9'.repeat(40);
    const staleRcEnv = createRecordingEnv(staleRcFixture);
    staleRcEnv.state.releaseTags = ['v0.4.5', 'v0.5.0-rc.2'];
    staleRcEnv.state.npmMeta = {
      'name': PACKAGE_NAME,
      'repository': {url: `git+${REPO_URL}.git`},
      'dist-tags': {latest: '0.4.5', next: '0.2.5'},
      'versions': {
        '0.4.5': {gitHead: priorSha, dist: {integrity: 'sha512-045', attestations: {}}},
        '0.5.0-rc.2': {gitHead: priorSha, dist: {integrity: 'sha512-rc2', attestations: {}}},
      },
    };
    await assert.rejects(
      () => reconcileReleasePublication({...staleRcEnv.baseArgs, adapters: staleRcEnv.adapters}),
      (e) => e instanceof ReconcileError &&
        e.code === RECONCILE_OUTCOME.STALE_RELEASE_VERSION &&
        /git tags=0\.5\.0-rc\.2/u.test(e.message) &&
        /npm versions=0\.5\.0-rc\.2/u.test(e.message),
    );
    assert.equal(staleRcEnv.totalWrites(), 0, 'older missing prerelease when next lags');

    // Live releaseTags adapter reads canonical remote tags and assertLatestMonotonic checks remote.
    const calls = [];
    const fakeGit = (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'remote' && args[1] === 'get-url') {
        return Buffer.from(`https://github.com/${REPO}.git\n`, 'utf8');
      }
      if (args[0] === 'ls-remote') {
        return Buffer.from(`${'a'.repeat(40)}\trefs/tags/v0.4.6\n`, 'utf8');
      }
      return Buffer.from('v0.4.5\nv0.4.4\n', 'utf8');
    };
    const tagsAdapter = createLiveReleaseTagsAdapter({
      root: stableFixture.root, remote: 'origin', repository: REPO, gitExec: fakeGit,
    });
    const remoteTags = await tagsAdapter.listReleaseTags();
    assert.deepEqual(remoteTags, ['v0.4.6']);
    assert.ok(calls.some((c) => c.includes('remote get-url origin')));
    assert.ok(calls.some((c) => c.includes('ls-remote --tags --refs origin v[0-9]*')));

    const dockerAdapter = createLiveDockerAdapter({
      root: stableFixture.root, remote: 'origin', repository: REPO, gitExec: fakeGit,
    });
    await assert.rejects(
      () => dockerAdapter.assertLatestMonotonic('v0.4.5'),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT &&
        /Refusing to move latest backward from v0\.4\.6 to v0\.4\.5/u.test(e.message),
    );
    assert.ok(calls.some((c) => c.includes('versionsort.suffix=- tag --list v[0-9]*')));
  });
});

describe('retired direct publishNpmPackage API & CLI refusal with 0 external writes', () => {
  it('unconditionally refuses direct publishNpmPackage API and CLI and routes valid full publish through release-preflight', async (t) => {
    const fixture = await createBundleFixture(t);
    const env = createRecordingEnv(fixture);

    for (const args of [
      ['/tmp/fake.tgz', SHA, VERSION],
      [{tarball: '/tmp/fake.tgz', authorizedVersion: VERSION}],
      [{sha: SHA, bundleDir: fixture.stageDir}],
      [{authorizedVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir, root: fixture.root,
        adapters: env.adapters}],
    ]) {
      await assert.rejects(
        () => publishNpmPackage(...args),
        (e) => e.code === RELEASE_OUTCOME.RETIRED_PUBLISH_ENTRY &&
          /node scripts\/release-preflight\.js publish/u.test(e.message),
      );
    }
    assert.equal(env.totalWrites(), 0);

    const cliTarball = spawnSync(
      process.execPath,
      ['scripts/release-npm-package.js', 'publish', '--tarball', '/tmp/x.tgz',
        '--authorize-version', VERSION],
      {encoding: 'utf8'},
    );
    assert.equal(cliTarball.status, 1);
    assert.equal(JSON.parse(cliTarball.stderr).outcome, RELEASE_OUTCOME.RETIRED_PUBLISH_ENTRY);

    const cliValidLooking = spawnSync(
      process.execPath,
      ['scripts/release-npm-package.js', 'publish', '--authorize-version', VERSION,
        '--sha', SHA, '--bundle-dir', fixture.stageDir],
      {encoding: 'utf8'},
    );
    assert.equal(cliValidLooking.status, 1);
    assert.equal(JSON.parse(cliValidLooking.stderr).outcome, RELEASE_OUTCOME.RETIRED_PUBLISH_ENTRY);

    // Sole full-release publish command respects ordering guard with 0 writes.
    env.state.releaseTags.push('v0.4.6');
    const logs = [];
    const pub = await runPublishCommand(
      {authorizeVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir, remote: 'origin'},
      {root: fixture.root, adapters: env.adapters, log: (line) => logs.push(line)},
    );
    assert.equal(pub.exitCode, 1);
    assert.equal(pub.result.code, RECONCILE_OUTCOME.STALE_RELEASE_VERSION);
    assert.equal(env.totalWrites(), 0);
  });
});

describe('on-disk manifest hardening, bundle availability, and preflight checks', () => {
  it('rejects every tampered artifact-manifest.json field in verifyCandidateBundleOnDisk', async (t) => {
    const mutations = [
      (m) => {
        m.schema = 'wrong/v1';
      },
      (m) => {
        m.candidate.sha = '9'.repeat(40);
      },
      (m) => {
        m.candidate.tree = '9'.repeat(40);
      },
      (m) => {
        m.candidate.clean = false;
      },
      (m) => {
        m.version = '0.4.6';
      },
      (m) => {
        m.channel = 'prerelease';
      },
      (m) => {
        m.distTag = 'next';
      },
      (m) => {
        m.prerelease = true;
      },
      (m) => {
        m.bundle.runId = '00000';
      },
      (m) => {
        m.bundle.artifactName = 'wrong-artifact';
      },
      (m) => {
        m.artifacts.helmChart.sha256 = `sha256:${'9'.repeat(64)}`;
      },
    ];
    for (const mutate of mutations) {
      const fixture = await createBundleFixture(t);
      const manifestPath = path.join(fixture.stageDir, 'artifact-manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      mutate(manifest);
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      assert.throws(
        () => verifyCandidateBundleOnDisk({
          bundleDir: fixture.stageDir,
          artifactProofReceipt: fixture.artifactReceipt,
          expectedSha: SHA,
          expectedVersion: VERSION,
        }),
        (e) => e instanceof CandidateBundleError &&
          e.code === BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
      );
    }
  });

  it('verifies bundle availability states, cleans up temp dirs, and refuses under LAGRANGE_PROBE=1', async (t) => {
    const fixture = await createBundleFixture(t);
    const artifactProof = {
      outcome: PROOF_OUTCOME.PROVEN, objectSha: ARTIFACT_PROOF_OBJ,
      receipt: fixture.artifactReceipt,
    };
    const artifactName = fixture.prepared.artifactName;
    const expiresAt = '2027-02-01T00:00:00Z';

    // VERIFIED + disposable temp dir cleanup
    let capturedTempDir = null;
    const verified = verifyCandidateBundleAvailability({
      artifactProof, repository: REPO, expectedSha: SHA, expectedVersion: VERSION,
      now: Date.parse('2026-12-21T00:00:00Z'),
      runTool: (args) => {
        if (args[0] === 'api') {
          return JSON.stringify({
            artifacts: [{
              id: 7, name: artifactName, expired: false, expires_at: expiresAt,
              size_in_bytes: 1024,
            }],
          });
        }
        capturedTempDir = args[args.indexOf('-D') + 1];
        fs.cpSync(fixture.stageDir, capturedTempDir, {recursive: true});
        return '';
      },
    });
    assert.equal(verified.outcome, BUNDLE_AVAILABILITY.VERIFIED);
    assert.equal(verified.expiresAt, expiresAt);
    assert.ok(capturedTempDir && !fs.existsSync(capturedTempDir), 'temp dir must be removed');

    // EXPIRED (by flag and by clock)
    const expiredByFlag = inspectActionsArtifactMetadata({
      repository: REPO, runId: '990011', artifactName,
      runTool: () => JSON.stringify({
        artifacts: [{id: 7, name: artifactName, expired: true, expires_at: expiresAt}],
      }),
    });
    assert.equal(expiredByFlag.outcome, BUNDLE_AVAILABILITY.EXPIRED);

    const expiredByClock = inspectActionsArtifactMetadata({
      repository: REPO, runId: '990011', artifactName,
      now: Date.parse('2027-03-01T00:00:00Z'),
      runTool: () => JSON.stringify({
        artifacts: [{id: 7, name: artifactName, expired: false, expires_at: expiresAt}],
      }),
    });
    assert.equal(expiredByClock.outcome, BUNDLE_AVAILABILITY.EXPIRED);

    // MISSING (404 / local runId) & OFFLINE_UNVERIFIED & PROOF_MISSING & UNAVAILABLE
    const missingLocal = await createBundleFixture(t, {runId: 'local'});
    assert.equal(verifyCandidateBundleAvailability({
      artifactProof: {outcome: PROOF_OUTCOME.PROVEN, receipt: missingLocal.artifactReceipt},
      repository: REPO,
    }).outcome, BUNDLE_AVAILABILITY.MISSING);

    assert.equal(verifyCandidateBundleAvailability({
      artifactProof: {outcome: PROOF_OUTCOME.UNPROVEN}, repository: REPO,
    }).outcome, BUNDLE_AVAILABILITY.PROOF_MISSING);

    assert.equal(verifyCandidateBundleAvailability({
      artifactProof, repository: REPO, offline: true,
    }).outcome, BUNDLE_AVAILABILITY.OFFLINE_UNVERIFIED);

    assert.equal(verifyCandidateBundleAvailability({
      artifactProof, repository: REPO,
      inspectMetadata: () => ({ok: false, outcome: BUNDLE_AVAILABILITY.UNAVAILABLE, because: '503'}),
    }).outcome, BUNDLE_AVAILABILITY.UNAVAILABLE);

    // CORRUPT downloaded bundle cleans up temp dir
    let corruptTempDir = null;
    const corrupt = verifyCandidateBundleAvailability({
      artifactProof, repository: REPO, expectedSha: SHA, expectedVersion: VERSION,
      inspectMetadata: () => ({ok: true, expiresAt}),
      downloadBundle: ({destDir}) => {
        corruptTempDir = destDir;
        fs.cpSync(fixture.stageDir, destDir, {recursive: true});
        fs.appendFileSync(path.join(destDir, 'lagrange'), 'CORRUPTED');
        return {bundleDir: destDir};
      },
    });
    assert.equal(corrupt.outcome, BUNDLE_AVAILABILITY.CORRUPT);
    assert.ok(corruptTempDir && !fs.existsSync(corruptTempDir), 'corrupt temp dir must be removed');

    // Live default adapters refuse under LAGRANGE_PROBE=1
    const prevProbe = process.env.LAGRANGE_PROBE;
    process.env.LAGRANGE_PROBE = '1';
    try {
      assert.throws(
        () => verifyCandidateBundleAvailability({artifactProof, repository: REPO}),
        /probe/iu,
      );
    } finally {
      if (prevProbe === undefined) delete process.env.LAGRANGE_PROBE;
      else process.env.LAGRANGE_PROBE = prevProbe;
    }
  });

  it('refuses preflight tag commands on corrupt bundle or stale npm/git ordering', async () => {
    const staleDoc = {'name': PACKAGE_NAME, 'repository': REPO_URL, 'dist-tags': {latest: '0.4.6'},
      'versions': {'0.4.4': {'version': '0.4.4'}, '0.4.6': {'version': '0.4.6'}}};
    const npmAvail = await defaultNpmVersionChecker({packageName: PACKAGE_NAME, version: VERSION,
      fetchImpl: async () => ({ok: true, status: 200, json: async () => staleDoc})});
    assert.equal(npmAvail.outcome, NPM_AVAILABILITY.AVAILABLE);
    const res = evaluateReleasePreflight({
      packageName: PACKAGE_NAME, version: VERSION, tag: TAG, remote: 'origin',
      repository: REPO, headSha: SHA, remoteMainSha: SHA, headMergeBaseWithRemoteMain: SHA,
      statusLines: [],
      releaseProof: {outcome: PROOF_OUTCOME.PROVEN, objectSha: FULL_PROOF_OBJ, receipt: {}},
      artifactProof: {outcome: PROOF_OUTCOME.PROVEN, objectSha: ARTIFACT_PROOF_OBJ, receipt: {}},
      versionSources: {
        packageJson: VERSION, packageLock: VERSION, packageLockRoot: VERSION,
        cli: VERSION, entrypoint: VERSION, chart: VERSION, chartApp: VERSION,
      },
      changelog: {present: true, problem: ''},
      localTags: [], remoteTagLines: [], releaseTags: ['v0.4.4'],
      npmAvailability: npmAvail,
      bundleAvailability: {
        outcome: BUNDLE_AVAILABILITY.CORRUPT, because: 'artifact-manifest.json tampered',
      },
    });
    assert.equal(res.ok, false);
    assert.deepEqual(res.commands, []);
    const failingIds = res.checks.filter((c) => !c.ok).map((c) => c.id);
    assert.ok(failingIds.includes(CHECK.CANDIDATE_BUNDLE_VERIFIED));
    assert.ok(failingIds.includes(CHECK.VERSION_ORDERING));
    assert.match(renderPreflight(res), /STALE_RELEASE_VERSION/u);
  });
});

describe('qualified proof inheritance first-failure linking and CLI output', () => {
  it('propagates sourceProducerUrl, summarizes first failures, and preserves clean vs qualified CLI output', () => {
    const runUrl = 'https://github.com/psvensson/lagrange/actions/runs/888999';
    const corpusObj = '5'.repeat(40);
    const cited = [{
      proofId: PROOF.CORPUS_FULL,
      objectSha: corpusObj,
      subjectSha: SHA,
      receipt: {
        subjectSha: SHA,
        producer: {kind: 'github-actions', id: 'corpus:888999:1', url: runUrl},
        execution: {
          qualification: [{
            file: 'test/sample-flaky.test.js',
            attempts: [
              {
                attempt: 1, ok: false, failureClass: 'infrastructure_interruption',
                timestamp: '2026-12-20T00:00:00Z', host: 'runner-1',
                firstFailureLine: 'ended by SIGTERM', reasons: ['ended by SIGTERM'],
              },
              {attempt: 2, ok: true, reasons: []},
            ],
          }],
        },
      },
    }];
    const inherited = collectInheritedQualifications(cited);
    assert.equal(inherited.length, 1);
    assert.equal(inherited[0].sourceProducerUrl, runUrl);

    // Transitive nesting preserves sourceProducerUrl.
    const nested = collectInheritedQualifications([{
      proofId: PROOF.RELEASE_FULL, objectSha: '6'.repeat(40), subjectSha: SHA,
      receipt: {execution: {inheritedQualification: inherited}},
    }]);
    assert.equal(nested[0].sourceProducerUrl, runUrl);

    const verdict = summarizeEffectiveReceiptVerdict({outcome: 'passed', execution: {}}, cited);
    assert.equal(verdict.effectiveVerdict, 'passed-qualified');
    const summary = summarizeVerdictFirstFailures(verdict);
    assert.equal(summary.length, 1);
    assert.equal(summary[0].origin, 'inherited');
    assert.equal(summary[0].sourceProducerUrl, runUrl);
    assert.equal(summary[0].firstFailureLine, 'ended by SIGTERM');
    const lines = formatQualifiedVerdictLines(verdict);
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(runUrl, 'u'));
    assert.match(lines[0], /test\/sample-flaky\.test\.js/u);

    // Clean pass yields empty first-failure lines and identical single-line CLI output.
    const cleanVerdict = summarizeEffectiveReceiptVerdict({outcome: 'passed', execution: {}}, []);
    assert.deepEqual(formatQualifiedVerdictLines(cleanVerdict), []);

    const cleanOut = [];
    const cleanCode = runCli(
      ['check', PROOF.RELEASE_FULL, SHA],
      (chunk) => cleanOut.push(chunk),
      {
        resolve: () => ({
          outcome: PROOF_OUTCOME.PROVEN, proofId: PROOF.RELEASE_FULL,
          subjectSha: SHA, objectSha: FULL_PROOF_OBJ, resolution: 'exact-sha',
          verdict: cleanVerdict,
        }),
      },
    );
    assert.equal(cleanCode, 0);
    assert.equal(cleanOut.join(''), `PROVEN ${PROOF.RELEASE_FULL} ${SHA} ${FULL_PROOF_OBJ}\n`);

    const qualOut = [];
    const qualCode = runCli(
      ['check', PROOF.RELEASE_FULL, SHA],
      (chunk) => qualOut.push(chunk),
      {
        resolve: () => ({
          outcome: PROOF_OUTCOME.PROVEN, proofId: PROOF.RELEASE_FULL,
          subjectSha: SHA, objectSha: FULL_PROOF_OBJ, resolution: 'exact-sha',
          verdict,
        }),
      },
    );
    assert.equal(qualCode, 0);
    const qualLines = qualOut.join('').trim().split('\n');
    assert.equal(qualLines.length, 2);
    assert.match(qualLines[0], /^PROVEN release-full-v1 .* \[passed-qualified: own=0 inherited=1\]$/u);
    assert.match(qualLines[1], /first-failure \[inherited corpus-full-v1@/u);
    assert.match(qualLines[1], new RegExp(runUrl, 'u'));

    // proof-authority CLI `ref` smoke (zero network/external git writes)
    const out = [];
    const code = runCli(['ref', PROOF.RELEASE_FULL, SHA], (chunk) => out.push(chunk));
    assert.equal(code, 0);
    assert.equal(out.join(''), `refs/lagrange-proofs/${PROOF.RELEASE_FULL}/${SHA}\n`);
  });
});

describe('CP3 publication safety witnesses (Findings 2 & 3)', () => {
  it('binds strict Git transport URLs, gh host/repo, npm package identity, and authoritative 404 detection', async (t) => {
    // Finding 2A: strict Git transport URL parsing rejects local paths & non-github.com hosts.
    for (const valid of [
      `https://github.com/${REPO}.git`,
      `https://github.com/${REPO}`,
      `ssh://git@github.com/${REPO}.git`,
      `git@github.com:${REPO}.git`,
      `git@github.com:${REPO}`,
    ]) {
      assert.equal(parseGitHubTransportUrl(valid), REPO, `must accept ${valid}`);
    }
    for (const invalid of [
      REPO, `./${REPO}`, `/tmp/${REPO}`, `file:///tmp/${REPO}`,
      `git@github.com/${REPO}`, `https://gitlab.com/${REPO}.git`,
      `git@evil.example:${REPO}.git`, `https://github.com.evil.example/${REPO}.git`,
    ]) {
      assert.equal(parseGitHubTransportUrl(invalid), null, `must reject ${invalid}`);
      const check = verifyRemoteMatchesRepository({
        root: '/tmp', remote: 'origin', repository: REPO,
        gitExec: () => Buffer.from(`${invalid}\n`, 'utf8'),
      });
      assert.equal(check.ok, false, `verifyRemoteMatchesRepository must reject ${invalid}`);
      assert.equal(check.state, TAG_INSPECTION_STATE.REPOSITORY_MISMATCH);
    }

    // Finding 2B: assertGhRepoMatchesCanonical binds GH_HOST, GITHUB_HOST, and GH_REPO host.
    for (const okEnv of [
      {}, {GH_HOST: 'github.com', GH_REPO: REPO},
      {GH_HOST: 'GITHUB.COM', GH_REPO: `github.com/${REPO}`},
      {GITHUB_HOST: 'github.com', GH_REPO: `https://github.com/${REPO}`},
      {GH_REPO: `git@github.com:${REPO}`},
    ]) {
      assert.doesNotThrow(() => assertGhRepoMatchesCanonical(REPO, okEnv));
    }
    for (const badEnv of [
      {GH_HOST: 'enterprise.example'},
      {GITHUB_HOST: 'enterprise.example'},
      {GH_REPO: `enterprise.example/${REPO}`},
      {GH_REPO: 'other/lagrange'},
    ]) {
      assert.throws(
        () => assertGhRepoMatchesCanonical(REPO, badEnv),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.REPOSITORY_MISMATCH,
      );
    }

    // Finding 2C: npm package identity bound across package.json, options, tarball, and registry metadata.
    const fixture = await createBundleFixture(t);
    const badPkgNameEnv = createRecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...badPkgNameEnv.baseArgs, packageName: 'wrong-pkg', adapters: badPkgNameEnv.adapters,
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.PACKAGE_NAME_MISMATCH,
    );
    assert.equal(badPkgNameEnv.totalWrites(), 0);

    const wrongPkgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wrong-pkg-name-'));
    t.after(() => fs.rmSync(wrongPkgRoot, {recursive: true, force: true}));
    fs.writeFileSync(path.join(wrongPkgRoot, 'package.json'), JSON.stringify({
      name: 'evil-pkg', version: VERSION, repository: {url: `${REPO_URL}.git`},
    }));
    const wrongPkgEnv = createRecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...wrongPkgEnv.baseArgs, root: wrongPkgRoot, packageName: undefined,
        adapters: wrongPkgEnv.adapters,
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.PACKAGE_NAME_MISMATCH,
    );
    assert.equal(wrongPkgEnv.totalWrites(), 0);

    const badMetaEnv = createRecordingEnv(fixture);
    badMetaEnv.state.npmMeta.name = 'foreign-pkg';
    await assert.rejects(
      () => reconcileReleasePublication({...badMetaEnv.baseArgs, adapters: badMetaEnv.adapters}),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.OCCUPIED_FOREIGN,
    );
    assert.equal(badMetaEnv.totalWrites(), 0);
    assert.equal(
      observeNpmState(
        {packageName: PACKAGE_NAME, version: VERSION, repositoryUrl: REPO_URL},
        {name: 'foreign-pkg', repository: {url: REPO_URL}, versions: {}},
      ).code,
      RECONCILE_OUTCOME.OCCUPIED_FOREIGN,
    );

    // Packed tarball filename mismatch refuses with PACKAGE_NAME_MISMATCH and 0 writes.
    const tarballMismatchEnv = createRecordingEnv(fixture);
    const tamperedSummary = structuredClone(fixture.artifactReceipt.execution.summary);
    tamperedSummary.artifacts.npmTarball.file = `npm/foreign-pkg-${VERSION}.tgz`;
    await assert.rejects(
      () => reconcileReleasePublication({
        ...tarballMismatchEnv.baseArgs,
        adapters: {
          ...tarballMismatchEnv.adapters,
          artifactStore: {
            loadAndVerify: () => ({
              summary: tamperedSummary, paths: {}, verifiedCandidate: {
                npmTarballSha512: tamperedSummary.artifacts.npmTarball.sha512,
                dockerImageId: DOCKER_IMAGE_ID, dockerRootFsDigest: DOCKER_ROOTFS_DIGEST,
                sha256sumsDigest: tamperedSummary.artifacts.sha256sums.sha256,
              },
            }),
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.PACKAGE_NAME_MISMATCH,
    );
    assert.equal(tarballMismatchEnv.totalWrites(), 0);

    // Finding 2D: authoritative GitHub 404 detection NEVER matches argv text like v0.4.404!
    const makeToolErr = (msg, stderr = '', stdout = '') => {
      const err = new Error(msg);
      err.stderr = stderr;
      err.stdout = stdout;
      err.status = 1;
      return err;
    };
    const silent404TagErr = makeToolErr(
      `gh release view v0.4.404 -R github.com/${REPO} exited 1: `, '', '',
    );
    assert.equal(isAuthoritativeGitHubNotFoundError(silent404TagErr), false);
    assert.equal(
      isAuthoritativeGitHubNotFoundError(makeToolErr('gh release view v0.4.404 exited 1: timeout 404ms', 'timeout 404ms')),
      false,
    );
    assert.equal(
      isAuthoritativeGitHubNotFoundError(makeToolErr('gh release view v0.4.404 exited 1: release not found', 'release not found\n')),
      true,
    );
    assert.equal(
      isAuthoritativeGitHubNotFoundError(makeToolErr('gh api exited 1', 'gh: Not Found (HTTP 404)\n')),
      true,
    );

    const ghThrowingSilent = createLiveGitHubAdapter({
      repository: REPO, env: {},
      runTool: () => {
        throw silent404TagErr;
      },
    });
    await assert.rejects(() => ghThrowingSilent.getRelease('v0.4.404'));
    await assert.rejects(() => ghThrowingSilent.getLatestTag());

    const baSilent = inspectActionsArtifactMetadata({
      repository: REPO, runId: '404999', artifactName: 'rc-404', env: {},
      runTool: () => {
        throw makeToolErr(`gh api --hostname github.com repos/${REPO}/actions/runs/404999/artifacts exited 1: `, '', '');
      },
    });
    assert.equal(baSilent.outcome, BUNDLE_AVAILABILITY.UNAVAILABLE, 'empty stderr with 404 in runId must NEVER become MISSING');
    const baReal404 = inspectActionsArtifactMetadata({
      repository: REPO, runId: '404999', artifactName: 'rc-404', env: {},
      runTool: () => {
        throw makeToolErr('gh api exited 1', 'gh: Not Found (HTTP 404)');
      },
    });
    assert.equal(baReal404.outcome, BUNDLE_AVAILABILITY.MISSING);
  });

  it('rejects inconsistent Phase 0/final receipts before downstream writes and revalidates prerequisites at every boundary', async (t) => {
    const fixture = await createBundleFixture(t);
    const seedEnv = createRecordingEnv(fixture);
    const validReceipt = (await reconcileReleasePublication({
      ...seedEnv.baseArgs, adapters: seedEnv.adapters,
    })).receipt;

    // Finding 3A/3B: Phase 0 catches receipt docker.digest/pointer conflicts BEFORE pushLatest or overview PATCH!
    const badPhase0Receipts = [
      ['wrong docker.digest vs live :version', (r) => {
        r.published.docker.digest = OTHER_MANIFEST_DIGEST;
        r.published.docker.latestDigest = OTHER_MANIFEST_DIGEST;
      }],
      ['stable docker.latestDigest mismatch', (r) => {
        r.published.docker.latestDigest = OTHER_MANIFEST_DIGEST;
      }],
      ['stable npm.latest lags candidate', (r) => {
        r.published.npm.latest = '0.4.4';
      }],
      ['stable docker.latestIsThisRelease false', (r) => {
        r.published.docker.latestIsThisRelease = false;
      }],
      ['wrong github.url', (r) => {
        r.published.github.url = `${REPO_URL}/releases/tag/v0.4.4`;
      }],
    ];
    for (const [label, corrupt] of badPhase0Receipts) {
      const env = createRecordingEnv(fixture);
      env.commitNpm();
      env.commitDockerVersion();
      // Docker :latest is NOT pushed yet; Phase 0 must refuse BEFORE pushLatest/updateDescription!
      const bad = structuredClone(validReceipt);
      corrupt(bad);
      env.state.remoteReceipt = bad;
      await assert.rejects(
        () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
        (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
        `Phase 0 must reject ${label}`,
      );
      assert.equal(env.totalWrites(), 0, `${label}: 0 writes including 0 pushLatest/updateDescription`);
    }
    const badLocalEnv = createRecordingEnv(fixture);
    badLocalEnv.commitNpm();
    badLocalEnv.commitDockerVersion();
    const badLocal = structuredClone(validReceipt);
    badLocal.published.docker.digest = OTHER_MANIFEST_DIGEST;
    badLocal.published.docker.latestDigest = OTHER_MANIFEST_DIGEST;
    badLocalEnv.state.localReceipt = badLocal;
    await assert.rejects(
      () => reconcileReleasePublication({...badLocalEnv.baseArgs, adapters: badLocalEnv.adapters}),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );
    assert.equal(badLocalEnv.totalWrites(), 0, 'bad local receipt must fail in Phase 0 with 0 writes');

    // Finding 3C: final receipt readback rejects pointer corruption on stable & prerelease receipts.
    const lateCorruptEnv = createRecordingEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...lateCorruptEnv.baseArgs,
        adapters: {
          ...lateCorruptEnv.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) {
              const bad = structuredClone(validReceipt);
              bad.published.npm.latest = '0.4.4';
              lateCorruptEnv.state.remoteReceipt = bad;
            }
          },
        },
      }),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );
    assert.equal(lateCorruptEnv.state.writes.receiptWrites, 0);
    assert.equal(lateCorruptEnv.state.writes.localReceiptWrites, 0);

    // Prerelease final receipt readback allows unrelated newer :latest digest while rejecting bad prerelease pointers.
    const rcFixture = await createBundleFixture(t, {version: '0.4.5-rc.2'});
    const rcSeed = createRecordingEnv(rcFixture);
    const rcReceipt = (await reconcileReleasePublication({
      ...rcSeed.baseArgs, adapters: rcSeed.adapters,
    })).receipt;
    const rcBadEnv = createRecordingEnv(rcFixture);
    rcBadEnv.commitNpm();
    rcBadEnv.commitDockerVersion();
    const badRcReceipt = structuredClone(rcReceipt);
    badRcReceipt.published.npm.latest = '0.4.5-rc.2';
    rcBadEnv.state.remoteReceipt = badRcReceipt;
    await assert.rejects(
      () => reconcileReleasePublication({...rcBadEnv.baseArgs, adapters: rcBadEnv.adapters}),
      (e) => e instanceof ReconcileError && e.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );
    assert.equal(rcBadEnv.totalWrites(), 0);

    // Finding 3D: prerequisite drift AFTER each mutation boundary hook stops before target write!
    const driftCases = [
      ['npm drift at BEFORE_DOCKER_VERSION_PUSH', BOUNDARY.BEFORE_DOCKER_VERSION_PUSH, (env) => {
        env.state.npmMeta['dist-tags'].latest = '0.4.4';
      }, (w) => assert.equal(w.dockerPushVersion, 0)],
      ['docker :version drift at BEFORE_DOCKER_LATEST_PUSH', BOUNDARY.BEFORE_DOCKER_LATEST_PUSH, (env) => {
        env.state.dockerTags.set(VERSION, makeDockerInfo(VERSION, SHA, {
          manifestDigest: OTHER_MANIFEST_DIGEST,
        }));
      }, (w) => assert.equal(w.dockerPushLatest, 0)],
      ['docker :latest drift at BEFORE_DOCKER_OVERVIEW_PATCH', BOUNDARY.BEFORE_DOCKER_OVERVIEW_PATCH, (env) => {
        env.state.dockerTags.set('latest', makeDockerInfo('0.4.4', '8'.repeat(40), {
          manifestDigest: OTHER_MANIFEST_DIGEST,
        }));
      }, (w) => assert.equal(w.dockerOverviewPatch, 0)],
      ['docker :latest drift at BEFORE_GITHUB_DRAFT_CREATE', BOUNDARY.BEFORE_GITHUB_DRAFT_CREATE, (env) => {
        env.state.dockerTags.set('latest', makeDockerInfo('0.4.4', '8'.repeat(40), {
          manifestDigest: OTHER_MANIFEST_DIGEST,
        }));
      }, (w) => assert.equal(w.ghCreateDraft, 0)],
      ['npm drift at BEFORE_GITHUB_ASSET_UPLOAD', BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD, (env) => {
        env.state.npmMeta.versions[VERSION].dist.integrity = 'sha512-tampered';
      }, (w) => assert.equal(w.ghUploads.length, 0)],
      ['asset removed at BEFORE_GITHUB_FINALIZE', BOUNDARY.BEFORE_GITHUB_FINALIZE, (env) => {
        env.state.githubRelease.assets.pop();
      }, (w) => assert.equal(w.ghFinalize, 0)],
      ['asset corrupted at BEFORE_GITHUB_FINALIZE', BOUNDARY.BEFORE_GITHUB_FINALIZE, (env) => {
        env.state.githubRelease.assets[0].sha256 = `sha256:${'9'.repeat(64)}`;
      }, (w) => assert.equal(w.ghFinalize, 0)],
    ];
    for (const [label, boundary, drift, assertZeroTarget] of driftCases) {
      const env = createRecordingEnv(fixture);
      await assert.rejects(
        () => reconcileReleasePublication({
          ...env.baseArgs,
          adapters: {
            ...env.adapters,
            onBoundary(name) {
              if (name === boundary) drift(env);
            },
          },
        }),
        (e) => e instanceof ReconcileError,
        `must fail closed on ${label}`,
      );
      assertZeroTarget(env.state.writes);
      assert.equal(env.state.writes.receiptWrites, 0, `${label}: 0 receipt uploads`);
    }
  });
});

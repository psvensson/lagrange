/**
 * Comprehensive release publication hardening tests closing all three
 * Checkpoint 1 publication blockers:
 *  1. Sole explicit full-release entry + strict pre-work CLI/programmatic
 *     argument validation + retired direct npm publisher + workflow argv
 *     execution with valid proofs & staged bundle present in refusal controls;
 *  2. Shared post-tag identity binding (canonical repo, annotated remote tag,
 *     peeled commit, remote main ancestry, checked-out package version, both
 *     proof subjects, explicit `-R <repo>` and ambient `GH_REPO` refusal) in
 *     Phase 0 and at every mutation boundary;
 *  3. Separated remote confirmation vs local receipt materialization, live
 *     final channel validation, zero unnecessary channel/overview replays,
 *     failed-upload retry, ambiguous lost-response recovery, remote
 *     disagreement/unreadability, and late channel drift.
 */

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {execGit} from '../../scripts/checks/git-invocation.js';
import {OUTCOME as PROOF_OUTCOME, PROOF} from '../../scripts/proof-authority.js';
import {
  RELEASE_OUTCOME, parseArguments as parseNpmArgs, publishNpmPackage, runCli as runNpmCli,
} from '../../scripts/release-npm-package.js';
import {
  BUNDLE_AVAILABILITY, verifyCandidateBundleAvailability,
} from '../../scripts/release/bundle-availability.js';
import {
  computeRootFsDigest,
  prepareCandidateBundleWithSteps as prepareCandidateBundle,
  verifyAndLoadCandidateBundleWithLoader as verifyAndLoadCandidateBundle,
} from '../../scripts/release/candidate-bundle-core.js';
import {
  BOUNDARY, RECEIPT_READ_STATE, RECONCILE_OUTCOME, ReconcileError, reconcileReleasePublication,
} from '../../scripts/release/channel-reconciler.js';
import {
  createLiveArtifactStore, createLiveGitHubAdapter, createLiveReceiptStore,
  createLiveReleaseTagsAdapter,
} from '../../scripts/release/live-adapters.js';
import {
  TAG_INSPECTION_STATE, parseGitHubRepositorySlug,
} from '../../scripts/release/post-tag-identity.js';
import {
  CHECK, CLI_ERROR_CODE, COMMAND, PRE_TAG_ORDERING_SCOPE, ReleaseCliError,
  defaultNpmVersionChecker, evaluateReleasePreflight, main as preflightMain,
  parseArguments as parsePreflightStatusArgs, parseCommand, renderPreflight,
  runCli as runPreflightCliCore, runPublishCommand,
} from '../../scripts/release/preflight-core.js';

const runPreflightCli = (argv, deps = {}) =>
  runPreflightCliCore(argv, {prepareCandidateBundle, ...deps});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = '0.4.5';
const TAG = `v${VERSION}`;
const SHA = '1'.repeat(40);
const TREE = '2'.repeat(40);
const FULL_PROOF_OBJ = '3'.repeat(40);
const ARTIFACT_PROOF_OBJ = '4'.repeat(40);
const TAG_OBJ_SHA = '5'.repeat(40);
const MOVED_TAG_OBJ_SHA = '6'.repeat(40);
const OTHER_SHA = '9'.repeat(40);
const DOCKER_IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const DOCKER_DIFF_IDS = Object.freeze([`sha256:${'b'.repeat(64)}`, `sha256:${'c'.repeat(64)}`]);
const DOCKER_ROOTFS_DIGEST = computeRootFsDigest(DOCKER_DIFF_IDS);
const DOCKER_MANIFEST_DIGEST = `sha256:${'d'.repeat(64)}`;
const OTHER_MANIFEST_DIGEST = `sha256:${'f'.repeat(64)}`;
const REPO = 'psvensson/lagrange';
const OTHER_REPO = 'attacker/lagrange';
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

async function createCompleteFixture(t, {
  version = VERSION, sha = SHA, tree = TREE, repository = REPO, pkgVersion = version,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-pub-hardening-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: PACKAGE_NAME,
    version: pkgVersion,
    repository: {url: `git+https://github.com/${repository}.git`},
  }));
  const stageDir = path.join(root, 'dist', 'release-candidate');
  const imageRef = `docker.io/${DOCKER_REPO}:${version}`;

  const prepared = await prepareCandidateBundle({
    root, stageDir, candidate: {sha, tree, clean: true}, version,
    buildDate: '2026-12-21T08:00:00Z', runId: '771122',
    producer: {kind: 'test-fixture', id: 'hardening-prepare'},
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
    completedAt: '2026-12-21T08:05:00.000Z',
    producer: {kind: 'test-fixture', id: 'hardening-prepare'},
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

function createHardeningEnv(fixture, overrides = {}) {
  const {prepared, artifactReceipt} = fixture;
  const {version, sha, distTag, prerelease} = artifactReceipt.execution.summary;
  const tag = `v${version}`;
  const npmSha512 = artifactReceipt.execution.summary.artifacts.npmTarball.sha512;

  const state = {
    releaseTags: ['v0.4.4', tag],
    tagInspection: {
      state: TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN,
      tag,
      repository: REPO,
      tagObjectSha: TAG_OBJ_SHA,
      peeledCommitSha: sha,
      remoteMainSha: sha,
    },
    fullProof: {
      outcome: PROOF_OUTCOME.PROVEN,
      proofId: PROOF.RELEASE_FULL,
      subjectSha: sha,
      provenBy: sha,
      resolution: 'exact-sha',
      objectSha: FULL_PROOF_OBJ,
      receipt: {subjectSha: sha},
    },
    artifactProof: {
      outcome: PROOF_OUTCOME.PROVEN,
      proofId: PROOF.RELEASE_ARTIFACT,
      subjectSha: sha,
      provenBy: sha,
      resolution: 'exact-sha',
      objectSha: ARTIFACT_PROOF_OBJ,
      receipt: artifactReceipt,
    },
    npmMeta: {
      'name': PACKAGE_NAME,
      'repository': {url: `git+${REPO_URL}.git`},
      'dist-tags': {latest: '0.4.4', next: '0.4.4'},
      'versions': {'0.4.4': {}},
    },
    dockerTags: new Map([
      ['latest', makeDockerInfo('0.4.4', '8'.repeat(40), {manifestDigest: OTHER_MANIFEST_DIGEST})],
    ]),
    githubRelease: null,
    githubLatestTag: 'v0.4.4',
    remoteReceipt: null,
    localReceipt: null,
    reads: 0,
    writes: {
      npmPublish: 0,
      dockerPushVersion: 0,
      dockerPushLatest: 0,
      dockerOverviewPatch: 0,
      ghCreateDraft: 0,
      ghUploads: [],
      ghFinalize: 0,
      remoteReceiptUploads: 0,
      localReceiptWrites: 0,
    },
    faults: {...overrides},
  };

  const totalExternalWrites = () => state.writes.npmPublish + state.writes.dockerPushVersion +
    state.writes.dockerPushLatest + state.writes.dockerOverviewPatch +
    state.writes.ghCreateDraft + state.writes.ghUploads.length +
    state.writes.ghFinalize + state.writes.remoteReceiptUploads;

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
  const commitGitHubRelease = () => {
    const a = artifactReceipt.execution.summary.artifacts;
    state.githubRelease = {
      tag,
      isDraft: false,
      isPrerelease: Boolean(prerelease),
      commitSha: sha,
      url: `${REPO_URL}/releases/tag/${tag}`,
      assets: [
        {name: path.basename(a.seaBinaries.lagrange.file), sha256: a.seaBinaries.lagrange.sha256},
        {
          name: path.basename(a.seaBinaries.lagrangeCli.file),
          sha256: a.seaBinaries.lagrangeCli.sha256,
        },
        {name: path.basename(a.helmChart.file), sha256: a.helmChart.sha256},
        {name: path.basename(a.npmTarball.file), sha256: a.npmTarball.sha256},
        {name: path.basename(a.sha256sums.file), sha256: a.sha256sums.sha256},
      ],
    };
    if (!prerelease) state.githubLatestTag = tag;
  };

  const adapters = {
    proofAuthority: {
      resolve({proofId}) {
        state.reads += 1;
        if (proofId === PROOF.RELEASE_FULL) return structuredClone(state.fullProof);
        if (proofId === PROOF.RELEASE_ARTIFACT) return structuredClone(state.artifactProof);
        return {outcome: PROOF_OUTCOME.UNPROVEN};
      },
    },
    artifactStore: {
      loadAndVerify({bundleDir, artifactProofReceipt, expectedSha}) {
        state.reads += 1;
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
        state.reads += 1;
        return [...state.releaseTags];
      },
      async inspectReleaseTag() {
        state.reads += 1;
        if (state.faults.tagInspectError) throw new Error(state.faults.tagInspectError);
        return structuredClone(state.tagInspection);
      },
    },
    npm: {
      async readMetadata() {
        state.reads += 1;
        return structuredClone(state.npmMeta);
      },
      async publish() {
        state.writes.npmPublish += 1;
        commitNpm();
      },
    },
    docker: {
      async inspectRemoteTag(_repo, tagName) {
        state.reads += 1;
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
        state.writes.dockerOverviewPatch += 1;
      },
    },
    github: {
      async getRelease() {
        state.reads += 1;
        return state.githubRelease ? structuredClone(state.githubRelease) : null;
      },
      async getAssetSha256(_rel, asset) {
        state.reads += 1;
        return asset.sha256;
      },
      async createDraftRelease({tag: relTag, prerelease: isPre, sha: commitSha}) {
        state.writes.ghCreateDraft += 1;
        state.githubRelease = {
          tag: relTag, isDraft: true, isPrerelease: Boolean(isPre), commitSha,
          url: `${REPO_URL}/releases/tag/${relTag}`, assets: [],
        };
      },
      async uploadAsset({assetName, filePath}) {
        state.writes.ghUploads.push(assetName);
        state.githubRelease.assets.push({
          name: assetName, sha256: sha256(fs.readFileSync(filePath)),
        });
      },
      async finalizeRelease({tag: relTag, prerelease: isPre}) {
        state.writes.ghFinalize += 1;
        state.githubRelease.isDraft = false;
        state.githubRelease.isPrerelease = Boolean(isPre);
        if (!isPre) state.githubLatestTag = relTag;
      },
      async getLatestTag() {
        state.reads += 1;
        return state.githubLatestTag;
      },
    },
    receiptStore: {
      async readRemoteReceipt() {
        state.reads += 1;
        if (state.faults.remoteReceiptReadError) {
          throw new Error(state.faults.remoteReceiptReadError);
        }
        return state.remoteReceipt ?
          {state: RECEIPT_READ_STATE.PRESENT, receipt: structuredClone(state.remoteReceipt)} :
          {state: RECEIPT_READ_STATE.ABSENT};
      },
      async readLocalReceipt() {
        state.reads += 1;
        return state.localReceipt ?
          {state: RECEIPT_READ_STATE.PRESENT, receipt: structuredClone(state.localReceipt)} :
          {state: RECEIPT_READ_STATE.ABSENT};
      },
      async uploadRemoteReceipt(_tagName, receipt) {
        state.writes.remoteReceiptUploads += 1;
        if (state.faults.receiptUploadFailBeforeAccept) {
          state.faults.receiptUploadFailBeforeAccept = false;
          throw new Error('ECONNRESET upload dropped before acceptance');
        }
        if (state.faults.receiptUploadLostResponse) {
          state.faults.receiptUploadLostResponse = false;
          state.remoteReceipt = structuredClone(receipt);
          throw new Error('HTTP 502 lost response after acceptance');
        }
        state.remoteReceipt = structuredClone(receipt);
      },
      async materializeLocal(_tagName, receipt) {
        state.writes.localReceiptWrites += 1;
        state.localReceipt = structuredClone(receipt);
      },
    },
  };

  return {
    state, adapters, totalExternalWrites,
    commitNpm, commitDockerVersion, commitDockerLatest, commitGitHubRelease,
    baseArgs: {
      authorizedVersion: version, sha, bundleDir: prepared.stageDir, root: fixture.root,
      packageName: PACKAGE_NAME, repository: REPO, dockerRepo: DOCKER_REPO, env: {},
    },
  };
}

function extractWorkflowCommandArgv(workflowText, scriptNeedle, vars) {
  const lines = workflowText.split('\n');
  const start = lines.findIndex((line) => line.includes(scriptNeedle));
  assert.ok(start >= 0, `workflow must contain ${scriptNeedle}`);
  const parts = [];
  for (let i = start; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    parts.push(trimmed.replace(/\\$/u, '').trim());
    if (!trimmed.endsWith('\\')) break;
  }
  const commandLine = parts.join(' ').replace(/\s+/gu, ' ');
  const tokens = commandLine.split(' ').slice(2);
  return tokens.map((token) => {
    const stripped = token.replace(/^"|"$/gu, '');
    if (stripped.startsWith('$') && Object.hasOwn(vars, stripped.slice(1))) {
      return vars[stripped.slice(1)];
    }
    return stripped;
  });
}

describe('Blocker 1: one explicit full-release entry + strict pre-work CLI validation', () => {
  it('refuses direct npm publish CLI/API unconditionally and validates verify/channel args strictly', async (t) => {
    const fixture = await createCompleteFixture(t);
    const env = createHardeningEnv(fixture);

    // Programmatic publishNpmPackage always refuses with RETIRED_PUBLISH_ENTRY and 0 writes.
    await assert.rejects(
      () => publishNpmPackage({
        authorizedVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir,
        root: fixture.root, adapters: env.adapters,
      }),
      (err) => err.code === RELEASE_OUTCOME.RETIRED_PUBLISH_ENTRY &&
        /node scripts\/release-preflight\.js publish/u.test(err.message),
    );
    assert.equal(env.state.reads, 0);
    assert.equal(env.totalExternalWrites(), 0);

    // Direct CLI publish refuses via runCli and subprocess even with complete valid flags.
    await assert.rejects(
      () => runNpmCli([
        'publish', '--authorize-version', VERSION, '--sha', SHA, '--bundle-dir', fixture.stageDir,
      ]),
      (err) => err.code === RELEASE_OUTCOME.RETIRED_PUBLISH_ENTRY,
    );
    const sub = spawnSync(
      process.execPath,
      ['scripts/release-npm-package.js', 'publish', '--authorize-version', VERSION,
        '--sha', SHA, '--bundle-dir', fixture.stageDir],
      {cwd: REPO_ROOT, encoding: 'utf8'},
    );
    assert.equal(sub.status, 1);
    assert.equal(JSON.parse(sub.stderr).outcome, RELEASE_OUTCOME.RETIRED_PUBLISH_ENTRY);

    // Non-mutating helpers (`channel`, `verify --help`) still work cleanly.
    const channelOut = [];
    const chan = await runNpmCli(
      ['channel', '--version', '0.4.5-rc.1'],
      {writeOut: (chunk) => channelOut.push(chunk)},
    );
    assert.equal(chan.distTag, 'next');
    assert.equal(JSON.parse(channelOut.join('')).channel, 'prerelease');

    const helpOut = [];
    const helpRes = await runNpmCli(['verify', '--help'], {writeOut: (c) => helpOut.push(c)});
    assert.equal(helpRes.outcome, 'HELP');

    // Invalid CLI arguments on verify & channel fail immediately before any work.
    const badNpmArgvs = [
      ['verify', '--dry-run'],
      ['verify', '--offline'],
      ['verify', '--tarball', '/tmp/a.tgz'],
      ['verify', '--integrity', 'sha512-abc'],
      ['verify', '--unknown'],
      ['verify', '--output', 'a', '--output', 'b'],
      ['verify', 'positional-junk'],
      ['verify', '--'],
      ['verify', '--output'],
      ['verify', '--output', '--git-head'],
      ['verify', '--git-head', 'shortsha'],
      ['verify', '--help=true'],
      ['channel'],
      ['channel', '--version'],
      ['channel', '--version', '--help'],
      ['channel', '--version', '0.4.5', 'extra'],
      ['channel', '--version', '0.4.5', '--version', '0.4.6'],
      ['unknown-subcommand'],
    ];
    for (const argv of badNpmArgvs) {
      assert.throws(
        () => parseNpmArgs(argv),
        (err) => err.code === RELEASE_OUTCOME.INVALID_CLI_ARGUMENT,
        `release-npm-package must reject ${JSON.stringify(argv)}`,
      );
    }
  });

  it('refuses invalid/mutating/dry-run/offline publish CLI and API calls WITH valid proofs & staged bundle present', async (t) => {
    const fixture = await createCompleteFixture(t);
    const validArgv = [
      'publish', '--authorize-version', VERSION, '--sha', SHA, '--bundle-dir', fixture.stageDir,
    ];

    // Positive control: the exact same fixture & adapters SUCCEED when argv is clean!
    const positiveEnv = createHardeningEnv(fixture);
    const posLogs = [];
    const pos = await runPreflightCli(validArgv, {
      root: fixture.root,
      adapters: positiveEnv.adapters,
      env: {},
      log: (line) => posLogs.push(line),
      errLog: (line) => posLogs.push(line),
    });
    assert.equal(pos.exitCode, 0);
    assert.equal(pos.result.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.ok(positiveEnv.totalExternalWrites() > 0);

    // Refusal controls: EVERY disallowed flag / malformed arg fails BEFORE any read or write!
    const refusedPublishArgvs = [
      [...validArgv, '--dry-run'],
      [...validArgv, '--offline'],
      [...validArgv, '--preview'],
      [...validArgv, '--plan'],
      [...validArgv, '--explain'],
      [...validArgv, '--tarball', '/tmp/other.tgz'],
      [...validArgv, '--integrity', 'sha512-other'],
      [...validArgv, '--git-head', SHA],
      [...validArgv, '--tag', TAG],
      [...validArgv, '--otp', '123456'],
      [...validArgv, '--live'],
      [...validArgv, '--unknown-flag'],
      [...validArgv, '--authorize-version', VERSION],
      [...validArgv, '--json', '--json'],
      [...validArgv, '--json=true'],
      [...validArgv, '--help', '--dry-run'],
      [...validArgv, 'extra-positional'],
      [...validArgv, '--'],
      ['publish', '--sha', SHA, '--bundle-dir', fixture.stageDir],
      ['publish', '--authorize-version', `v${VERSION}`, '--sha', SHA, '--bundle-dir', fixture.stageDir],
      ['publish', '--authorize-version', VERSION, '--bundle-dir', fixture.stageDir],
      ['publish', '--authorize-version', VERSION, '--sha', '12345', '--bundle-dir', fixture.stageDir],
      ['publish', '--authorize-version', VERSION, '--sha', SHA],
      ['publish', '--authorize-version', VERSION, '--sha', SHA, '--bundle-dir'],
      ['publish', '--authorize-version', VERSION, '--sha', SHA, '--bundle-dir', '--json'],
      ['publish', '--authorize-version', VERSION, '--sha', SHA, '--bundle-dir', '   '],
      ['publish', '--authorize-version', VERSION, '--sha', SHA, '--bundle-dir', fixture.stageDir, '--remote'],
      ['publish', '--authorize-version', VERSION, '--sha', SHA, '--bundle-dir', fixture.stageDir, '--remote', '-bad'],
    ];

    for (const argv of refusedPublishArgvs) {
      const env = createHardeningEnv(fixture);
      const out = [];
      const err = [];
      const res = await runPreflightCli(argv, {
        root: fixture.root,
        adapters: env.adapters,
        env: {},
        log: (line) => out.push(line),
        errLog: (line) => err.push(line),
      });
      assert.equal(res.exitCode, 1, `must refuse ${JSON.stringify(argv)}`);
      assert.ok(
        res.result.code === CLI_ERROR_CODE.INVALID_CLI_ARGUMENT ||
          res.result.code === CLI_ERROR_CODE.AUTHORIZATION_REFUSED,
        `unexpected code ${res.result.code} for ${JSON.stringify(argv)}`,
      );
      assert.equal(env.state.reads, 0, `0 reads on refusal for ${JSON.stringify(argv)}`);
      assert.equal(env.totalExternalWrites(), 0, `0 writes on refusal for ${JSON.stringify(argv)}`);
    }

    // Programmatic runPublishCommand refuses disallowed/missing options before git or adapters.
    const badProgrammatic = [
      {authorizeVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir, offline: true},
      {authorizeVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir, dryRun: true},
      {authorizeVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir, tarball: '/tmp/x.tgz'},
      {authorizeVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir, integrity: 'sha512-x'},
      {authorizeVersion: VERSION, sha: SHA},
      {authorizeVersion: VERSION, bundleDir: fixture.stageDir},
      {sha: SHA, bundleDir: fixture.stageDir},
    ];
    for (const opts of badProgrammatic) {
      const env = createHardeningEnv(fixture);
      const res = await runPublishCommand(opts, {
        root: fixture.root, adapters: env.adapters, env: {}, log: () => {},
      });
      assert.equal(res.exitCode, 1);
      assert.equal(env.state.reads, 0);
      assert.equal(env.totalExternalWrites(), 0);
    }

    // Help works cleanly with 0 reads and 0 writes.
    const helpEnv = createHardeningEnv(fixture);
    const helpLines = [];
    const helpExit = await preflightMain(['publish', '--help'], {
      root: fixture.root, adapters: helpEnv.adapters, log: (l) => helpLines.push(l),
    });
    assert.equal(helpExit, 0);
    assert.match(helpLines.join('\n'), /--authorize-version/u);
    assert.equal(helpEnv.state.reads, 0);
    assert.equal(helpEnv.totalExternalWrites(), 0);
  });

  it('validates status/prepare CLI strictly, rejects unknown subcommands, and exercises actual release.yml workflow argv', async (t) => {
    const badGlobalAndModeArgvs = [
      ['pubish'], ['deploy'], ['--'], ['status', '--live'], ['status', '--dry-run'],
      ['status', '--preview'], ['status', '--tarball', 'x.tgz'], ['status', '--authorize-version', VERSION],
      ['status', '--sha', SHA], ['status', '--bundle-dir', 'dist'], ['status', '--stage-dir', 'dist'],
      ['status', '--json=true'], ['status', '--offline=false'], ['status', '--offline', '--offline'],
      ['status', '--remote'], ['status', '--remote', '--json'], ['status', 'extra'], ['status', '--'],
      ['prepare', '--dry-run'], ['prepare', '--offline'], ['prepare', '--preview'],
      ['prepare', '--tarball', 'x.tgz'], ['prepare', '--integrity', 'sha512-x'],
      ['prepare', '--authorize-version', VERSION], ['prepare', '--sha', SHA],
      ['prepare', '--bundle-dir', 'dist'], ['prepare', '--live=true'], ['prepare', '--live', '--live'],
      ['prepare', '--stage-dir'], ['prepare', '--stage-dir', '--live'], ['prepare', 'extra'], ['prepare', '--'],
    ];
    for (const argv of badGlobalAndModeArgvs) {
      assert.throws(
        () => parseCommand(argv),
        (err) => err instanceof ReleaseCliError &&
          err.code === CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
        `parseCommand must reject ${JSON.stringify(argv)}`,
      );
    }
    assert.throws(
      () => parsePreflightStatusArgs(['--live']),
      (err) => err instanceof ReleaseCliError && err.code === CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
    );

    // Exercise exact workflow argv extracted from `.github/workflows/release.yml`!
    const workflowText = fs.readFileSync(
      path.join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8',
    );
    const fixture = await createCompleteFixture(t);
    const ghOutFile = path.join(fixture.root, 'github-output.txt');

    const prepareArgv = extractWorkflowCommandArgv(
      workflowText,
      'node scripts/release-preflight.js prepare',
      {GITHUB_RUN_ID: '771122', GITHUB_OUTPUT: ghOutFile},
    ).filter((tok) => tok !== '--live');
    assert.equal(parseCommand(prepareArgv).command, COMMAND.PREPARE);
    const prepLogs = [];
    const prepRes = await runPreflightCli(prepareArgv, {
      root: fixture.root,
      candidate: {sha: SHA, tree: TREE, clean: true},
      proofAuthority: {
        resolve: () => ({
          outcome: PROOF_OUTCOME.PROVEN, objectSha: ARTIFACT_PROOF_OBJ,
          receipt: fixture.artifactReceipt,
        }),
      },
      artifactStore: {
        async download({destDir}) {
          if (path.resolve(destDir) !== path.resolve(fixture.stageDir)) {
            fs.cpSync(fixture.stageDir, destDir, {recursive: true});
          }
          return {bundleDir: destDir};
        },
      },
      log: (l) => prepLogs.push(l),
    });
    assert.equal(prepRes.exitCode, 0);
    assert.match(fs.readFileSync(ghOutFile, 'utf8'), /reused=true/u);

    const publishArgv = extractWorkflowCommandArgv(
      workflowText,
      'node scripts/release-preflight.js publish',
      {VERSION, TAGGED_COMMIT: SHA, BUNDLE_DIR: fixture.stageDir},
    );
    assert.equal(parseCommand(publishArgv).command, COMMAND.PUBLISH);
    const wfEnv = createHardeningEnv(fixture);
    const wfLogs = [];
    const wfRes = await runPreflightCli(publishArgv, {
      root: fixture.root, adapters: wfEnv.adapters, env: {}, log: (l) => wfLogs.push(l),
    });
    assert.equal(wfRes.exitCode, 0);
    assert.equal(wfRes.result.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);

    // Appending --dry-run to the exact workflow argv fails BEFORE any read or write.
    const wfRefusedEnv = createHardeningEnv(fixture);
    const wfRefused = await runPreflightCli([...publishArgv, '--dry-run'], {
      root: fixture.root, adapters: wfRefusedEnv.adapters, env: {},
      log: () => {}, errLog: () => {},
    });
    assert.equal(wfRefused.exitCode, 1);
    assert.equal(wfRefused.result.code, CLI_ERROR_CODE.INVALID_CLI_ARGUMENT);
    assert.equal(wfRefusedEnv.state.reads, 0);
    assert.equal(wfRefusedEnv.totalExternalWrites(), 0);

    // Pre-tag status explicitly reports git+npm-only scope and fails ordering closed offline.
    const offlineStatus = evaluateReleasePreflight({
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
      npmAvailability: await defaultNpmVersionChecker({
        packageName: PACKAGE_NAME, version: VERSION, offline: true,
      }),
      bundleAvailability: {outcome: BUNDLE_AVAILABILITY.VERIFIED, runId: '771122', artifactName: 'a'},
    });
    assert.deepEqual(offlineStatus.orderingScope, PRE_TAG_ORDERING_SCOPE);
    const ordCheck = offlineStatus.checks.find((c) => c.id === CHECK.VERSION_ORDERING);
    assert.equal(ordCheck.ok, false);
    assert.match(ordCheck.detail, /CHANNEL_STATE_UNKNOWN/u);
    assert.match(renderPreflight(offlineStatus), /Docker Hub :latest and GitHub Releases latest are verified post-tag during publish/u);
  });
});

describe('Blocker 2: post-tag identity checks in shared publication path and live Git/GH adapters', () => {
  it('enforces real Git remote-authoritative annotated tag, local-only, lightweight, wrong-target, off-main, and wrong-repo checks', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-tag-git-'));
    t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
    const bare = path.join(tmp, 'remote.git');
    const work = path.join(tmp, 'work');
    fs.mkdirSync(work);
    const git = (cwd, ...args) => execGit(args, {cwd, encoding: 'utf8'}).trim();

    git(tmp, 'init', '--bare', '--quiet', bare);
    git(work, 'init', '--quiet', '-b', 'main');
    git(work, 'config', 'user.name', 'Release Test');
    git(work, 'config', 'user.email', 'release@example.invalid');
    fs.writeFileSync(path.join(work, 'file.txt'), 'v1\n');
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', 'base');
    const shaMain1 = git(work, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(work, 'file.txt'), 'v2\n');
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', 'release candidate');
    const shaMain2 = git(work, 'rev-parse', 'HEAD');
    git(work, 'remote', 'add', 'origin', bare);
    git(work, 'push', '--quiet', 'origin', 'main');

    // Create an off-main commit on a side branch and push an annotated tag to it.
    git(work, 'checkout', '--quiet', '-b', 'side', shaMain1);
    fs.writeFileSync(path.join(work, 'side.txt'), 'side\n');
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', 'off-main');
    const shaOffMain = git(work, 'rev-parse', 'HEAD');
    git(work, 'tag', '-a', 'v0.4.5-offmain', '-m', 'off-main', shaOffMain);
    git(work, 'push', '--quiet', 'origin', 'refs/tags/v0.4.5-offmain');
    git(work, 'checkout', '--quiet', 'main');

    // Local-only annotated tag (never pushed to remote!).
    git(work, 'tag', '-a', 'v0.4.5-localonly', '-m', 'local only', shaMain2);
    // Lightweight remote tag.
    git(work, 'tag', 'v0.4.5-light', shaMain2);
    git(work, 'push', '--quiet', 'origin', 'refs/tags/v0.4.5-light');
    // Valid annotated remote tag on main.
    git(work, 'tag', '-a', 'v0.4.5', '-m', 'release 0.4.5', shaMain2);
    git(work, 'push', '--quiet', 'origin', 'refs/tags/v0.4.5');

    let reportedRemoteUrl = `https://github.com/${REPO}.git`;
    const wrappedGitExec = (args, opts) => {
      if (args[0] === 'remote' && args[1] === 'get-url') {
        return Buffer.from(`${reportedRemoteUrl}\n`, 'utf8');
      }
      return execGit(args, opts);
    };

    const adapter = createLiveReleaseTagsAdapter({
      root: work, remote: 'origin', repository: REPO, gitExec: wrappedGitExec,
    });

    // Absent remote tag.
    const absent = await adapter.inspectReleaseTag({tag: 'v0.9.9', repository: REPO});
    assert.equal(absent.state, TAG_INSPECTION_STATE.ABSENT);

    // Local-only tag MUST report ABSENT (never satisfied by local refs!).
    const localOnly = await adapter.inspectReleaseTag({tag: 'v0.4.5-localonly', repository: REPO});
    assert.equal(localOnly.state, TAG_INSPECTION_STATE.ABSENT);

    // Lightweight remote tag MUST report LIGHTWEIGHT.
    const lightweight = await adapter.inspectReleaseTag({tag: 'v0.4.5-light', repository: REPO});
    assert.equal(lightweight.state, TAG_INSPECTION_STATE.LIGHTWEIGHT);

    // Off-main annotated remote tag MUST report OFF_MAIN.
    const offMain = await adapter.inspectReleaseTag({tag: 'v0.4.5-offmain', repository: REPO});
    assert.equal(offMain.state, TAG_INSPECTION_STATE.OFF_MAIN);

    // Valid remote annotated tag on main succeeds with exact tagObjectSha + peeledCommitSha.
    const valid = await adapter.inspectReleaseTag({tag: 'v0.4.5', repository: REPO});
    assert.equal(valid.state, TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN);
    assert.equal(valid.peeledCommitSha, shaMain2);
    assert.equal(valid.remoteMainSha, shaMain2);
    assert.notEqual(valid.tagObjectSha, valid.peeledCommitSha);

    // listReleaseTags is remote-authoritative (excludes v0.4.5-localonly!).
    const listed = await adapter.listReleaseTags();
    assert.ok(listed.includes('v0.4.5'));
    assert.equal(listed.includes('v0.4.5-localonly'), false);

    // Wrong repository URL fails with REPOSITORY_MISMATCH on both inspectReleaseTag & listReleaseTags.
    reportedRemoteUrl = `https://github.com/${OTHER_REPO}.git`;
    const wrongRepo = await adapter.inspectReleaseTag({tag: 'v0.4.5', repository: REPO});
    assert.equal(wrongRepo.state, TAG_INSPECTION_STATE.REPOSITORY_MISMATCH);
    await assert.rejects(
      () => adapter.listReleaseTags(),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.REPOSITORY_MISMATCH,
    );

    // parseGitHubRepositorySlug rejects non-GitHub URLs and local paths.
    assert.equal(parseGitHubRepositorySlug('git@github.com:psvensson/lagrange.git'), REPO);
    assert.equal(parseGitHubRepositorySlug('https://evil.example/psvensson/lagrange.git'), null);
    assert.equal(parseGitHubRepositorySlug('/tmp/local-remote.git'), null);
  });

  it('refuses every Phase 0 post-tag identity violation with 0 writes and stops mid-flight on moved tags with 0 further writes', async (t) => {
    const fixture = await createCompleteFixture(t);

    const phase0Cases = [
      ['absent remote tag', RECONCILE_OUTCOME.TAG_IDENTITY_ABSENT, (env) => {
        env.state.tagInspection = {state: TAG_INSPECTION_STATE.ABSENT, tag: TAG, repository: REPO};
      }],
      ['lightweight remote tag', RECONCILE_OUTCOME.TAG_IDENTITY_NOT_ANNOTATED, (env) => {
        env.state.tagInspection = {
          state: TAG_INSPECTION_STATE.LIGHTWEIGHT, tag: TAG, repository: REPO,
        };
      }],
      ['wrong-target remote tag', RECONCILE_OUTCOME.TAG_IDENTITY_MISMATCH, (env) => {
        env.state.tagInspection.peeledCommitSha = OTHER_SHA;
      }],
      ['off-main commit', RECONCILE_OUTCOME.TAG_IDENTITY_OFF_MAIN, (env) => {
        env.state.tagInspection.state = TAG_INSPECTION_STATE.OFF_MAIN;
      }],
      ['wrong remote repository', RECONCILE_OUTCOME.REPOSITORY_MISMATCH, (env) => {
        env.state.tagInspection = {
          state: TAG_INSPECTION_STATE.REPOSITORY_MISMATCH, tag: TAG, repository: OTHER_REPO,
        };
      }],
      ['unreadable remote tag', RECONCILE_OUTCOME.TAG_IDENTITY_UNAVAILABLE, (env) => {
        env.state.faults.tagInspectError = 'fatal: unable to access remote';
      }],
      ['release-full proof subject mismatch', RECONCILE_OUTCOME.PROOF_SUBJECT_MISMATCH, (env) => {
        env.state.fullProof.subjectSha = OTHER_SHA;
      }],
      ['release-artifact proof subject mismatch', RECONCILE_OUTCOME.PROOF_SUBJECT_MISMATCH, (env) => {
        env.state.artifactProof.subjectSha = OTHER_SHA;
      }],
      ['ambient GH_REPO mismatch', RECONCILE_OUTCOME.REPOSITORY_MISMATCH, (env) => {
        env.baseArgs.env = {GH_REPO: OTHER_REPO};
      }],
      ['options.repository mismatch', RECONCILE_OUTCOME.REPOSITORY_MISMATCH, (env) => {
        env.baseArgs.repository = OTHER_REPO;
      }],
    ];

    for (const [label, expectedCode, mutate] of phase0Cases) {
      const env = createHardeningEnv(fixture);
      mutate(env);
      await assert.rejects(
        () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
        (err) => err instanceof ReconcileError && err.code === expectedCode,
        label,
      );
      assert.equal(env.totalExternalWrites(), 0, `${label} must perform 0 external writes`);
    }

    // Wrong checked-out package.json version fails with PACKAGE_VERSION_MISMATCH and 0 writes.
    const wrongPkgFixture = await createCompleteFixture(t, {pkgVersion: '0.4.4'});
    const wrongPkgEnv = createHardeningEnv(wrongPkgFixture);
    await assert.rejects(
      () => reconcileReleasePublication({...wrongPkgEnv.baseArgs, adapters: wrongPkgEnv.adapters}),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.PACKAGE_VERSION_MISMATCH,
    );
    assert.equal(wrongPkgEnv.totalExternalWrites(), 0);

    // Moved tag between npm publish and Docker push: stops immediately with 0 Docker/GH/receipt writes!
    const movedEnv = createHardeningEnv(fixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...movedEnv.baseArgs,
        adapters: {
          ...movedEnv.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_DOCKER_VERSION_PUSH) {
              movedEnv.state.tagInspection.tagObjectSha = MOVED_TAG_OBJ_SHA;
            }
          },
        },
      }),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.TAG_IDENTITY_MOVED,
    );
    assert.equal(movedEnv.state.writes.npmPublish, 1);
    assert.equal(movedEnv.state.writes.dockerPushVersion, 0);
    assert.equal(movedEnv.state.writes.dockerPushLatest, 0);
    assert.equal(movedEnv.state.writes.dockerOverviewPatch, 0);
    assert.equal(movedEnv.state.writes.ghCreateDraft, 0);
    assert.equal(movedEnv.state.writes.remoteReceiptUploads, 0);

    // Live GitHub adapter, ArtifactStore, and bundle-availability ALWAYS pass host-qualified
    // `-R github.com/<repo>` / `--hostname github.com`, pin GH_HOST, and refuse mismatched host/repo.
    const qualifiedRepo = `github.com/${REPO}`;
    const ghCalls = [];
    const ghEnvs = [];
    const gh = createLiveGitHubAdapter({
      repository: REPO,
      env: {},
      runTool: (_bin, args, opts) => {
        ghCalls.push(args);
        ghEnvs.push(opts?.env || {});
        if (args[0] === 'release' && args[1] === 'view') {
          return JSON.stringify({isDraft: true, isPrerelease: false, url: `${REPO_URL}/releases/tag/${TAG}`, assets: []});
        }
        return TAG;
      },
    });
    await gh.getRelease(TAG);
    await gh.createDraftRelease({tag: TAG, title: TAG, notesPath: '/tmp/n.md', prerelease: false});
    await gh.uploadAsset({tag: TAG, filePath: '/tmp/a.bin'});
    await gh.finalizeRelease({tag: TAG, title: TAG, notesPath: '/tmp/n.md', prerelease: false});
    await gh.getLatestTag();
    for (let idx = 0; idx < ghCalls.length; idx += 1) {
      const args = ghCalls[idx];
      assert.equal(ghEnvs[idx].GH_HOST, 'github.com');
      if (args[0] === 'api') {
        const hIdx = args.indexOf('--hostname');
        assert.ok(hIdx > 0 && args[hIdx + 1] === 'github.com', `missing --hostname github.com in ${args.join(' ')}`);
      } else {
        const rIdx = args.indexOf('-R');
        assert.ok(rIdx > 0 && args[rIdx + 1] === qualifiedRepo, `missing -R ${qualifiedRepo} in ${args.join(' ')}`);
      }
    }

    for (const badEnv of [
      {GH_REPO: OTHER_REPO}, {GH_REPO: `enterprise.example/${REPO}`},
      {GH_HOST: 'enterprise.example'}, {GITHUB_HOST: 'enterprise.example'},
    ]) {
      const badEnvGh = createLiveGitHubAdapter({
        repository: REPO, env: badEnv,
        runTool: () => assert.fail('must never run gh when GH_HOST/GH_REPO mismatches'),
      });
      await assert.rejects(
        () => badEnvGh.getRelease(TAG),
        (err) => err instanceof ReconcileError &&
          err.code === RECONCILE_OUTCOME.REPOSITORY_MISMATCH,
      );
    }

    const artCalls = [];
    const artStore = createLiveArtifactStore({
      repository: REPO, env: {}, runTool: (_bin, args, opts) => {
        artCalls.push({args, env: opts?.env});
        return '';
      },
    });
    artStore.download({runId: '771122', artifactName: 'rc', destDir: path.join(fixture.root, 'dl')});
    assert.ok(artCalls[0].args.includes('-R') && artCalls[0].args.includes(qualifiedRepo));
    assert.equal(artCalls[0].env.GH_HOST, 'github.com');

    // bundle-availability passes --hostname github.com + -R github.com/<repo> and pins GH_HOST.
    const baCalls = [];
    const baResult = verifyCandidateBundleAvailability({
      artifactProof: {outcome: PROOF_OUTCOME.PROVEN, receipt: fixture.artifactReceipt},
      repository: REPO,
      expectedSha: SHA,
      expectedVersion: VERSION,
      env: {},
      runTool: (args, opts) => {
        baCalls.push({args, env: opts?.env});
        if (args[0] === 'api') {
          return JSON.stringify({
            artifacts: [{
              id: 1, name: fixture.prepared.artifactName, expired: false,
              expires_at: '2027-01-01T00:00:00Z',
            }],
          });
        }
        fs.cpSync(fixture.stageDir, args[args.indexOf('-D') + 1], {recursive: true});
        return '';
      },
    });
    assert.equal(baResult.outcome, BUNDLE_AVAILABILITY.VERIFIED);
    const apiCall = baCalls.find((c) => c.args[0] === 'api');
    assert.ok(apiCall && apiCall.args.includes('--hostname') && apiCall.args.includes('github.com'));
    assert.equal(apiCall.env.GH_HOST, 'github.com');
    const dlCall = baCalls.find((c) => c.args[0] === 'run' && c.args[1] === 'download');
    assert.ok(dlCall && dlCall.args.includes('-R') && dlCall.args.includes(qualifiedRepo));
    assert.equal(dlCall.env.GH_HOST, 'github.com');

    const baWrongEnv = verifyCandidateBundleAvailability({
      artifactProof: {outcome: PROOF_OUTCOME.PROVEN, receipt: fixture.artifactReceipt},
      repository: REPO,
      expectedSha: SHA,
      expectedVersion: VERSION,
      env: {GH_REPO: OTHER_REPO},
      runTool: () => {
        throw new Error('must not invoke gh when GH_REPO disagrees');
      },
    });
    assert.equal(baWrongEnv.outcome, BUNDLE_AVAILABILITY.UNAVAILABLE);
    assert.match(baWrongEnv.because, /GH_REPO/u);
  });
});

describe('Blocker 3: separated receipt confirmation, live final channel validation, and zero replays', () => {
  it('repairs ONLY a missing remote receipt when a complete local copy exists (0 channel replays, 0 overview PATCH)', async (t) => {
    const fixture = await createCompleteFixture(t);
    const seedEnv = createHardeningEnv(fixture);
    const seeded = await reconcileReleasePublication({
      ...seedEnv.baseArgs, adapters: seedEnv.adapters,
    });
    const completeReceipt = seeded.receipt;

    // Now set up a directory that ALREADY has local data/releases/v0.4.5.json AND all 3 live channels
    // published, while remote GitHub release is missing release-receipt.json!
    const env = createHardeningEnv(fixture);
    env.commitNpm();
    env.commitDockerVersion();
    env.commitDockerLatest();
    env.commitGitHubRelease();

    const localDir = path.join(fixture.root, 'data', 'releases');
    fs.mkdirSync(localDir, {recursive: true});
    fs.writeFileSync(
      path.join(localDir, `${TAG}.json`),
      `${JSON.stringify(completeReceipt, null, 2)}\n`,
    );

    let remoteReceiptAssetBody = null;
    const uploadCalls = [];
    const mockGithubForReceipt = {
      ...env.adapters.github,
      repository: REPO,
      async getRelease(tagName) {
        const base = await env.adapters.github.getRelease(tagName);
        if (!base) return null;
        if (remoteReceiptAssetBody !== null) {
          base.assets.push({name: 'release-receipt.json', apiUrl: 'https://api.github.com/r/1'});
        }
        return base;
      },
      async downloadAssetBuffer() {
        return Buffer.from(remoteReceiptAssetBody, 'utf8');
      },
    };
    const liveStore = createLiveReceiptStore({
      root: fixture.root,
      repository: REPO,
      github: mockGithubForReceipt,
      env: {},
      runTool: (bin, args) => {
        uploadCalls.push([bin, ...args]);
        const filePath = args[args.length - 1];
        remoteReceiptAssetBody = fs.readFileSync(filePath, 'utf8');
        return '';
      },
    });

    const repaired = await reconcileReleasePublication({
      ...env.baseArgs,
      adapters: {...env.adapters, github: mockGithubForReceipt, receiptStore: liveStore},
    });
    assert.equal(repaired.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(uploadCalls.length, 1, 'repaired ONLY the missing remote receipt');
    assert.equal(uploadCalls[0].includes('--clobber'), false);
    assert.ok(uploadCalls[0].includes('-R') && uploadCalls[0].includes(`github.com/${REPO}`));
    assert.equal(env.state.writes.npmPublish, 0, '0 npm replays');
    assert.equal(env.state.writes.dockerPushVersion, 0, '0 docker version replays');
    assert.equal(env.state.writes.dockerPushLatest, 0, '0 docker latest replays');
    assert.equal(env.state.writes.dockerOverviewPatch, 0, '0 unnecessary Docker overview PATCHes');
    assert.equal(env.state.writes.ghCreateDraft, 0, '0 GitHub draft replays');
    assert.equal(env.state.writes.ghUploads.length, 0, '0 GitHub asset replays');
    assert.equal(env.state.writes.ghFinalize, 0, '0 GitHub finalize replays');
  });

  it('retains first upload failure without materializing local receipt, then succeeds cleanly on same-directory retry with 0 replays', async (t) => {
    const fixture = await createCompleteFixture(t);
    const env = createHardeningEnv(fixture);
    const localPath = path.join(fixture.root, 'data', 'releases', `${TAG}.json`);

    let failFirstUpload = true;
    let remoteReceiptBody = null;
    let uploadAttempts = 0;
    const mockGithub = {
      ...env.adapters.github,
      repository: REPO,
      async getRelease(tagName) {
        const base = await env.adapters.github.getRelease(tagName);
        if (!base) return null;
        if (remoteReceiptBody !== null) {
          base.assets.push({name: 'release-receipt.json', apiUrl: 'https://api.github.com/r/2'});
        }
        return base;
      },
      async downloadAssetBuffer() {
        return Buffer.from(remoteReceiptBody, 'utf8');
      },
    };
    const liveStore = createLiveReceiptStore({
      root: fixture.root,
      repository: REPO,
      github: mockGithub,
      env: {},
      runTool: (_bin, args) => {
        uploadAttempts += 1;
        if (failFirstUpload) {
          failFirstUpload = false;
          throw new Error('ECONNRESET remote receipt upload failed');
        }
        remoteReceiptBody = fs.readFileSync(args[args.length - 1], 'utf8');
        return '';
      },
    });

    // Attempt 1: channels publish, remote receipt upload fails -> retains first error, NO local receipt!
    await assert.rejects(
      () => reconcileReleasePublication({
        ...env.baseArgs,
        adapters: {...env.adapters, github: mockGithub, receiptStore: liveStore},
      }),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.RECEIPT_UPLOAD_FAILED &&
        /ECONNRESET/u.test(err.message) &&
        /ECONNRESET/u.test(err.cause?.message || ''),
    );
    assert.equal(uploadAttempts, 1);
    assert.equal(fs.existsSync(localPath), false, 'failed upload must NEVER materialize local receipt');

    // Attempt 2 (same directory!): 0 channel replays, 0 overview PATCH, uploads & confirms remote, THEN materializes local!
    const beforeWrites = structuredClone(env.state.writes);
    const retry = await reconcileReleasePublication({
      ...env.baseArgs,
      adapters: {...env.adapters, github: mockGithub, receiptStore: liveStore},
    });
    assert.equal(retry.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(uploadAttempts, 2);
    assert.deepEqual(env.state.writes, beforeWrites, '0 channel replays and 0 overview PATCH on retry');
    assert.equal(fs.existsSync(localPath), true, 'local receipt materialized AFTER remote confirmation');
    assert.equal(JSON.parse(fs.readFileSync(localPath, 'utf8')).sha, SHA);
  });

  it('recovers cleanly from an accepted upload with lost response without duplicate upload', async (t) => {
    const fixture = await createCompleteFixture(t);
    const env = createHardeningEnv(fixture, {receiptUploadLostResponse: true});
    const res = await reconcileReleasePublication({...env.baseArgs, adapters: env.adapters});
    assert.equal(res.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(res.channels.receipt.recoveredAfterAmbiguousUpload, true);
    assert.equal(env.state.writes.remoteReceiptUploads, 1, 'no duplicate remote upload');
    assert.equal(env.state.writes.localReceiptWrites, 1, 'materialized local after remote verify');
  });

  it('fails closed on remote receipt disagreement, malformed JSON, and remote unreadability with 0 upload writes', async (t) => {
    const fixture = await createCompleteFixture(t);
    const baseSeed = createHardeningEnv(fixture);
    const validReceipt = (await reconcileReleasePublication({
      ...baseSeed.baseArgs, adapters: baseSeed.adapters,
    })).receipt;

    // 1. Remote disagreement on proofs / sha / published docker digest -> RECEIPT_CONFLICT, 0 writes.
    const badReceipts = [
      {...validReceipt, sha: OTHER_SHA},
      {...validReceipt, proofs: {...validReceipt.proofs, releaseFullObject: OTHER_SHA}},
      {...validReceipt, proofs: {...validReceipt.proofs, releaseArtifactObject: OTHER_SHA}},
      {
        ...validReceipt,
        published: {
          ...validReceipt.published,
          docker: {...validReceipt.published.docker, digest: OTHER_MANIFEST_DIGEST},
        },
      },
    ];
    for (const bad of badReceipts) {
      const env = createHardeningEnv(fixture);
      env.commitNpm();
      env.commitDockerVersion();
      env.commitDockerLatest();
      env.commitGitHubRelease();
      env.state.remoteReceipt = bad;
      await assert.rejects(
        () => reconcileReleasePublication({...env.baseArgs, adapters: env.adapters}),
        (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
      );
      assert.equal(env.totalExternalWrites(), 0);
      assert.equal(env.state.writes.localReceiptWrites, 0);
    }

    // 2. Remote receipt unreadability (HTTP 503 on readRemoteReceipt) -> CHANNEL_UNAVAILABLE, NEVER treated as ABSENT!
    const unreadableEnv = createHardeningEnv(fixture, {
      remoteReceiptReadError: 'HTTP 503 GitHub asset API unavailable',
    });
    unreadableEnv.commitNpm();
    unreadableEnv.commitDockerVersion();
    unreadableEnv.commitDockerLatest();
    unreadableEnv.commitGitHubRelease();
    await assert.rejects(
      () => reconcileReleasePublication({
        ...unreadableEnv.baseArgs, adapters: unreadableEnv.adapters,
      }),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
    );
    assert.equal(unreadableEnv.state.writes.remoteReceiptUploads, 0);
    assert.equal(unreadableEnv.state.writes.localReceiptWrites, 0);

    // 3. Live receiptStore distinguishes malformed JSON (RECEIPT_CONFLICT) vs download HTTP 503 (CHANNEL_UNAVAILABLE).
    const malformedStore = createLiveReceiptStore({
      root: fixture.root,
      repository: REPO,
      env: {},
      github: {
        repository: REPO,
        async getRelease() {
          return {tag: TAG, assets: [{name: 'release-receipt.json'}]};
        },
        async downloadAssetBuffer() {
          return Buffer.from('{not-json', 'utf8');
        },
      },
    });
    await assert.rejects(
      () => malformedStore.readRemoteReceipt(TAG),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.RECEIPT_CONFLICT,
    );

    const unavailableStore = createLiveReceiptStore({
      root: fixture.root,
      repository: REPO,
      env: {},
      github: {
        repository: REPO,
        async getRelease() {
          return {tag: TAG, assets: [{name: 'release-receipt.json'}]};
        },
        async downloadAssetBuffer() {
          throw new Error('HTTP 503 transient');
        },
      },
    });
    await assert.rejects(
      () => unavailableStore.readRemoteReceipt(TAG),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
    );
  });

  it('refuses late channel drift before receipt upload or ALREADY_PUBLISHED_COMPLETE', async (t) => {
    const fixture = await createCompleteFixture(t);
    const driftCases = [
      ['npm dist-tag drift', (env) => {
        env.state.npmMeta['dist-tags'].latest = '0.4.4';
      }],
      ['Docker :latest drift', (env) => {
        env.state.dockerTags.set('latest', makeDockerInfo('0.4.4', '8'.repeat(40), {
          manifestDigest: OTHER_MANIFEST_DIGEST,
        }));
      }],
      ['Docker manifestDigest equals configDigest', (env) => {
        env.state.dockerTags.set(VERSION, makeDockerInfo(VERSION, SHA, {
          manifestDigest: DOCKER_IMAGE_ID,
        }));
      }],
      ['GitHub release reverted to draft', (env) => {
        env.state.githubRelease.isDraft = true;
      }],
      ['GitHub Helm chart asset removed', (env) => {
        env.state.githubRelease.assets = env.state.githubRelease.assets
          .filter((a) => !a.name.startsWith('lagrange-node-'));
      }],
      ['GitHub latest tag drifted', (env) => {
        env.state.githubLatestTag = 'v0.4.4';
      }],
    ];

    for (const [label, drift] of driftCases) {
      const env = createHardeningEnv(fixture);
      await assert.rejects(
        () => reconcileReleasePublication({
          ...env.baseArgs,
          adapters: {
            ...env.adapters,
            onBoundary(name) {
              if (name === BOUNDARY.BEFORE_RECEIPT) drift(env);
            },
          },
        }),
        (err) => err instanceof ReconcileError &&
          err.code === RECONCILE_OUTCOME.FINAL_CHANNEL_DRIFT,
        `late drift (${label}) must fail closed before receipt`,
      );
      assert.equal(env.state.writes.remoteReceiptUploads, 0, `${label}: 0 receipt uploads`);
      assert.equal(env.state.writes.localReceiptWrites, 0, `${label}: 0 local receipt writes`);
    }

    // Even when a matching remote receipt ALREADY exists, late drift blocks ALREADY_PUBLISHED_COMPLETE.
    const seedEnv = createHardeningEnv(fixture);
    const validReceipt = (await reconcileReleasePublication({
      ...seedEnv.baseArgs, adapters: seedEnv.adapters,
    })).receipt;
    const staleCompleteEnv = createHardeningEnv(fixture);
    staleCompleteEnv.commitNpm();
    staleCompleteEnv.commitDockerVersion();
    staleCompleteEnv.commitDockerLatest();
    staleCompleteEnv.commitGitHubRelease();
    staleCompleteEnv.state.remoteReceipt = validReceipt;
    await assert.rejects(
      () => reconcileReleasePublication({
        ...staleCompleteEnv.baseArgs,
        adapters: {
          ...staleCompleteEnv.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) {
              staleCompleteEnv.state.githubRelease.assets.pop();
            }
          },
        },
      }),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.FINAL_CHANNEL_DRIFT,
    );
    assert.equal(staleCompleteEnv.totalExternalWrites(), 0);

    // Prerelease succeeds without touching :latest or Docker overview, and rejects if :latest drifts to it.
    const rcFixture = await createCompleteFixture(t, {version: '0.4.5-rc.2'});
    const rcEnv = createHardeningEnv(rcFixture);
    const rcRes = await reconcileReleasePublication({...rcEnv.baseArgs, adapters: rcEnv.adapters});
    assert.equal(rcRes.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
    assert.equal(rcEnv.state.writes.dockerPushLatest, 0);
    assert.equal(rcEnv.state.writes.dockerOverviewPatch, 0);
    assert.equal(rcRes.receipt.published.docker.latestIsThisRelease, false);
    assert.equal(rcRes.receipt.published.github.latest, false);
    assert.equal(rcRes.receipt.published.github.prerelease, true);

    const rcLatestConflictEnv = createHardeningEnv(rcFixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...rcLatestConflictEnv.baseArgs,
        adapters: {
          ...rcLatestConflictEnv.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) {
              rcLatestConflictEnv.state.githubLatestTag = 'v0.4.5-rc.2';
            }
          },
        },
      }),
      (err) => err instanceof ReconcileError &&
        err.code === RECONCILE_OUTCOME.CHANNEL_STATE_CONFLICT,
    );
    assert.equal(rcLatestConflictEnv.state.writes.remoteReceiptUploads, 0);

    const rcFlagDriftEnv = createHardeningEnv(rcFixture);
    await assert.rejects(
      () => reconcileReleasePublication({
        ...rcFlagDriftEnv.baseArgs,
        adapters: {
          ...rcFlagDriftEnv.adapters,
          onBoundary(name) {
            if (name === BOUNDARY.BEFORE_RECEIPT) {
              rcFlagDriftEnv.state.githubRelease.isPrerelease = false;
            }
          },
        },
      }),
      (err) => err instanceof ReconcileError && err.code === RECONCILE_OUTCOME.FINAL_CHANNEL_DRIFT,
    );
    assert.equal(rcFlagDriftEnv.state.writes.remoteReceiptUploads, 0);
  });

  it('retires npm run release:publish, pins release:preflight to status, and blocks pre-separator npm intent loss', async (t) => {
    const fixture = await createCompleteFixture(t);
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['publish:npm'], undefined, 'publish:npm must be retired');
    assert.equal(pkg.scripts['release:publish'], undefined, 'release:publish must be retired');
    assert.equal(pkg.scripts['release:preflight'], 'node scripts/release-preflight.js status');
    assert.equal(pkg.scripts['package:npm'], 'node scripts/release-npm-package.js verify');

    const npmEnv = {...process.env};
    for (const k of Object.keys(npmEnv)) {
      if (k.toLowerCase().startsWith('npm_')) delete npmEnv[k];
    }
    for (const scriptName of ['publish:npm', 'release:publish']) {
      const missing = spawnSync(npmBin, ['run', scriptName], {
        cwd: REPO_ROOT, encoding: 'utf8', env: npmEnv,
      });
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr + missing.stdout, new RegExp(`Missing script: "${scriptName}"`, 'u'));
    }

    const preflightRefusals = [
      ['--', 'publish', '--authorize-version', VERSION, '--sha', SHA, '--bundle-dir', fixture.stageDir],
      ['--', 'prepare', '--record-proof'],
      ['--preview'], ['--dry-run'], ['--offline'], ['--json'], ['--remote=origin'],
      ['--explain'], ['--plan'], ['--plan-summary'], [`--authorize-version=${VERSION}`],
      ['--tarball=/tmp/x.tgz'], [`--tag=${TAG}`],
    ];
    for (const extra of preflightRefusals) {
      const npmArgs = ['run', '-s', 'release:preflight', ...extra];
      const res = spawnSync(npmBin, npmArgs, {cwd: REPO_ROOT, encoding: 'utf8', env: npmEnv});
      assert.equal(res.status, 1, `expected refusal for ${npmArgs.join(' ')}; stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stderr);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, CLI_ERROR_CODE.INVALID_CLI_ARGUMENT);
    }

    // Post-separator `-- --help` and `-- --offline --json` work cleanly; `prepare --help` works directly.
    const runNpm = (args) => spawnSync(npmBin, args, {cwd: REPO_ROOT, encoding: 'utf8', env: npmEnv});
    const statusHelp = runNpm(['run', '-s', 'release:preflight', '--', '--help']);
    assert.equal(statusHelp.status, 0);
    assert.match(statusHelp.stdout, /\[status\]/u);
    const statusOffline = runNpm(['run', '-s', 'release:preflight', '--', '--offline', '--json']);
    const offlineDiag = JSON.stringify({
      status: statusOffline.status, signal: statusOffline.signal,
      error: statusOffline.error?.message,
      stdout: statusOffline.stdout, stderr: statusOffline.stderr,
    });
    assert.equal(statusOffline.status, 1, offlineDiag);
    assert.equal(statusOffline.error, undefined, offlineDiag);
    assert.equal(statusOffline.signal, null, offlineDiag);
    assert.ok(statusOffline.stdout.trim().length > 0, offlineDiag);
    const statusPayload = JSON.parse(statusOffline.stdout);
    assert.equal(statusPayload.ok, false, offlineDiag);
    assert.equal(statusPayload.commands.length, 0, offlineDiag);
    assert.ok(Array.isArray(statusPayload.checks) && statusPayload.orderingScope, offlineDiag);
    const prepHelpOut = [];
    const prepHelp = await runPreflightCli(['prepare', '--help'], {
      env: npmEnv, log: (line) => prepHelpOut.push(line), errLog: () => {},
    });
    assert.equal(prepHelp.exitCode, 0);
    assert.match(prepHelpOut.join('\n'), /prepare/u);

    // Programmatic publish & reconcile refuse every pre-separator npm_config_* flag (0 reads/writes).
    const envWithValidProofs = createHardeningEnv(fixture);
    const refusedEnvs = [
      {npm_config_dry_run: 'true'}, {npm_config_offline: 'true'}, {npm_config_preview: 'true'},
      {npm_config_plan: 'true'}, {npm_config_plan_summary: 'true'}, {npm_config_plan_json: 'true'},
      {npm_config_explain: 'true'}, {npm_config_list: 'true'}, {npm_config_tarball: '/tmp/x.tgz'},
      {npm_config_integrity: 'sha512-x'}, {npm_config_tag: TAG}, {npm_config_otp: '123456'},
      {npm_config_git_head: SHA}, {npm_config_base: 'main'}, {npm_config_head: SHA},
      {npm_config_heading: SHA}, {npm_config_authorize_version: VERSION}, {npm_config_sha: SHA},
      {npm_config_bundle_dir: fixture.stageDir}, {npm_config_remote: 'origin'},
      {npm_config_help: 'true'},
      {npm_config_parseable: 'true', npm_config_long: 'true', npm_config_all: 'true'},
    ];
    for (const badEnv of refusedEnvs) {
      const r = await runPublishCommand(
        {authorizeVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir},
        {root: fixture.root, adapters: envWithValidProofs.adapters, env: badEnv, log: () => {}},
      );
      assert.equal(r.exitCode, 1, `must refuse ${JSON.stringify(badEnv)}`);
      assert.equal(r.result.code, CLI_ERROR_CODE.INVALID_CLI_ARGUMENT);
    }
    for (const badOpt of [
      {dryRun: true}, {offline: true}, {preview: true}, {tarball: '/tmp/other.tgz'},
      {integrity: 'sha512-other'}, {help: true}, {env: {npm_config_preview: 'true'}},
    ]) {
      await assert.rejects(
        () => reconcileReleasePublication({
          ...envWithValidProofs.baseArgs, adapters: envWithValidProofs.adapters, ...badOpt,
        }),
        (err) => err instanceof ReconcileError &&
          err.code === RECONCILE_OUTCOME.INVALID_CLI_ARGUMENT,
      );
    }
    assert.equal(envWithValidProofs.totalExternalWrites(), 0);
    assert.equal(envWithValidProofs.state.reads, 0);

    // Baseline npm run env (including default heading='npm') succeeds cleanly.
    const baselineEnv = createHardeningEnv(fixture);
    const baselinePub = await runPublishCommand(
      {authorizeVersion: VERSION, sha: SHA, bundleDir: fixture.stageDir},
      {root: fixture.root, adapters: baselineEnv.adapters, log: () => {}, env: {
        npm_config_cache: '/tmp/c', npm_config_prefix: '/usr', npm_config_loglevel: 'notice',
        npm_config_heading: 'npm', npm_config_user_agent: 'npm/10.9.8',
      }},
    );
    assert.equal(baselinePub.exitCode, 0);
    assert.equal(baselinePub.result.outcome, RECONCILE_OUTCOME.PUBLISHED_COMPLETE);
  });
});

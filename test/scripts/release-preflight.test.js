/**
 * Release preflight: five facts, pure decisions, exact commands, and no
 * side effects beyond fetch/read operations. A missing durable proof receipt,
 * a dirty tree, a HEAD that is not origin/main, a disagreeing version literal,
 * a missing changelog section or an existing tag each block on their own.
 */

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from '../../src/test-helpers/tap.js';
import {OUTCOME as PROOF_OUTCOME, PROOF} from '../../scripts/proof-authority.js';
import {
  ARTIFACT_REPORT_SCHEMA, computeBundleDigest,
} from '../../scripts/release/artifact-proof-validator.js';
import {
  BUNDLE_FILE, artifactBundleName, buildSha256SumsContent, candidateAssetSpec,
  computeRootFsDigest, prepareCandidateBundleWithSteps, sha256File, sha512IntegrityFile,
} from '../../scripts/release/candidate-bundle-core.js';
import {
  CHANNEL_OUTCOME, CHANNEL_STATE, ORDERING_OUTCOME, evaluateChannelOrdering, observeNpmState,
  releaseChannel,
} from '../../scripts/release/channel-ordering.js';
import {RECONCILE_OUTCOME, reconcileNpmChannel} from '../../scripts/release/channel-reconciler.js';
import {
  createLiveNpmAdapter, readNpmRegistryMetadata, runLivePublishabilityChecks,
} from '../../scripts/release/live-adapters.js';
import {
  BUNDLE_AVAILABILITY,
  CHECK,
  NPM_AVAILABILITY,
  defaultNpmVersionChecker as defaultNpmVersionCheckerCore,
  evaluateReleasePreflight,
  gatherReleaseFacts as gatherReleaseFactsCore,
  parseArguments,
  renderPreflight,
  runCli as runCliCore,
  runReleasePreflight as runReleasePreflightCore,
} from '../../scripts/release/preflight-core.js';

const PREFLIGHT_TEST_DEPS = Object.freeze({
  readNpmMetadata: readNpmRegistryMetadata,
  runLivePublishabilityChecks,
  prepareCandidateBundle: prepareCandidateBundleWithSteps,
});
const defaultNpmVersionChecker = (opts = {}) =>
  defaultNpmVersionCheckerCore({readNpmMetadata: readNpmRegistryMetadata, ...opts});
const gatherReleaseFacts = (opts = {}) =>
  gatherReleaseFactsCore({readNpmMetadata: readNpmRegistryMetadata, ...opts});
const runReleasePreflight = (opts = {}) =>
  runReleasePreflightCore({...PREFLIGHT_TEST_DEPS, ...opts});
const runCli = (argv, deps = {}) => runCliCore(argv, {...PREFLIGHT_TEST_DEPS, ...deps});

const VERSION = '0.2.0';
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const RECEIPT_OBJECT = 'c'.repeat(40);

function provenProof() {
  return {
    outcome: PROOF_OUTCOME.PROVEN,
    proofId: PROOF.RELEASE_FULL,
    subjectSha: HEAD,
    objectSha: RECEIPT_OBJECT,
    receipt: {proofId: PROOF.RELEASE_FULL, subjectSha: HEAD, outcome: 'passed'},
  };
}

function provenArtifactProof() {
  return {
    outcome: PROOF_OUTCOME.PROVEN,
    proofId: PROOF.RELEASE_ARTIFACT,
    subjectSha: HEAD,
    objectSha: RECEIPT_OBJECT,
    receipt: {proofId: PROOF.RELEASE_ARTIFACT, subjectSha: HEAD, outcome: 'passed'},
  };
}

function rawNpmDoc(versions = {'0.1.0': {'name': 'lagrange-server', 'version': '0.1.0'}},
  distTags = {latest: '0.1.0'}, extra = {}) {
  return {
    'name': 'lagrange-server',
    'repository': 'https://github.com/psvensson/lagrange',
    versions,
    'dist-tags': distTags,
    ...extra,
  };
}

function availableNpm(overrides = {}) {
  return {
    outcome: NPM_AVAILABILITY.AVAILABLE,
    packageName: 'lagrange-server',
    version: VERSION,
    existingCount: 1,
    npmMeta: rawNpmDoc(),
    ...overrides,
  };
}

function verifiedBundle(overrides = {}) {
  return {
    outcome: BUNDLE_AVAILABILITY.VERIFIED,
    runId: '42000',
    artifactName: `release-candidate-${HEAD}-0123456789ab`,
    expiresAt: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

function facts(overrides = {}) {
  return {
    packageName: 'lagrange-server',
    version: VERSION,
    tag: `v${VERSION}`,
    remote: 'origin',
    repository: 'psvensson/lagrange',
    headSha: HEAD,
    remoteMainSha: HEAD,
    headMergeBaseWithRemoteMain: HEAD,
    statusLines: [],
    releaseProof: provenProof(),
    artifactProof: provenArtifactProof(),
    versionSources: {
      packageJson: VERSION, packageLock: VERSION, packageLockRoot: VERSION,
      cli: VERSION, entrypoint: VERSION, chart: VERSION, chartApp: VERSION,
    },
    changelog: {present: true, problem: ''},
    localTags: [],
    remoteTagLines: [],
    releaseTags: ['v0.1.0'],
    npmAvailability: availableNpm(),
    bundleAvailability: verifiedBundle(),
    ...overrides,
  };
}

function failing(result) {
  return result.checks.filter((check) => !check.ok).map((check) => check.id);
}

test('all six facts green is READY with the exact tag commands', (t) => {
  const result = evaluateReleasePreflight(facts());
  t.equal(result.ok, true);
  t.same(failing(result), []);
  t.same(result.orderingScope.checked, ['git_tags', 'npm']);
  t.same(result.orderingScope.deferredToPublish, ['docker_latest', 'github_latest']);
  t.same(result.commands, [
    `git tag -a v${VERSION} -m "lagrange-server ${VERSION}" ${HEAD}`,
    `git push origin v${VERSION}`,
  ]);
  const rendered = renderPreflight(result);
  t.match(rendered, /READY/);
  t.match(rendered, /pre-tag status checks Git tags and npm ordering only/);
  t.match(rendered, /release-full-v1 receipt/);
  t.match(rendered, /expiresAt=2027-01-01T00:00:00Z/);
  t.match(rendered, /git push origin v0\.2\.0/);
  t.end();
});

test('qualified release proof stays READY while surfacing verdict and linked first failures', (t) => {
  const result = evaluateReleasePreflight(facts({
    releaseProof: {
      ...provenProof(),
      verdict: {
        ownResult: 'passed',
        ownPassedOnRetry: 0,
        ownQualification: [],
        inheritedPassedOnRetry: 1,
        inheritedFindings: [{
          sourceProofId: PROOF.CORPUS_FULL,
          sourceObjectSha: 'd'.repeat(40),
          sourceSubjectSha: HEAD,
          sourceProducerUrl: 'https://github.com/psvensson/lagrange/actions/runs/777',
          file: 'test/example.test.js',
          attempts: [
            {attempt: 1, ok: false, failureClass: 'infrastructure_interruption',
              firstFailureLine: 'ended by SIGTERM', reasons: ['ended by SIGTERM']},
            {attempt: 2, ok: true, reasons: []},
          ],
        }],
        effectiveVerdict: 'passed-qualified',
        historicalDetailIncomplete: false,
      },
    },
  }));
  t.equal(result.ok, true);
  t.equal(result.checks[2].ok, true);
  t.match(result.checks[2].detail, /passed-qualified: own=0 inherited=1/);
  t.equal(result.checks[2].firstFailures.length, 1);
  const rendered = renderPreflight(result);
  t.match(rendered, /passed-qualified: own=0 inherited=1/);
  t.match(rendered, /first-failure \[inherited corpus-full-v1@d{40} \(https:\/\/github\.com\/psvensson\/lagrange\/actions\/runs\/777\)\] test\/example\.test\.js/);
  t.end();
});

test('durable receipt is the sole proof authority, not workflow history', (t) => {
  const result = evaluateReleasePreflight(facts({
    releaseProof: {
      outcome: PROOF_OUTCOME.UNPROVEN,
      proofId: PROOF.RELEASE_FULL,
      subjectSha: HEAD,
    },
    workflowRuns: [{
      id: 33985719322,
      path: '.github/workflows/full-gate.yml',
      head_sha: HEAD,
      status: 'completed',
      conclusion: 'success',
    }],
  }));
  t.equal(result.ok, false);
  t.same(failing(result), [CHECK.RELEASE_PROOF]);
  t.match(result.checks[2].detail, /no release-full-v1 receipt exists/);
  t.end();
});

test('each fact blocks on its own', async (t) => {
  t.same(failing(evaluateReleasePreflight(facts({
    statusLines: [' M src/x.js'],
  }))), [CHECK.CLEAN_TREE]);
  t.same(failing(evaluateReleasePreflight(facts({
    remoteMainSha: OTHER, headMergeBaseWithRemoteMain: OTHER,
  }))), [CHECK.HEAD_ON_REMOTE_MAIN],
  'a HEAD that is not on remote main history blocks');
  // The proof is over a tree: a remote head that moved PAST the proven SHA
  // (a landing published behind a running proof) does not block the tag.
  t.same(failing(evaluateReleasePreflight(facts({
    remoteMainSha: OTHER, headMergeBaseWithRemoteMain: HEAD,
  }))), [], 'a proven SHA the remote has moved past is still taggable');
  t.same(failing(evaluateReleasePreflight(facts({
    releaseProof: {outcome: PROOF_OUTCOME.UNPROVEN},
  }))), [CHECK.RELEASE_PROOF]);
  const unavailable = evaluateReleasePreflight(facts({
    releaseProof: {outcome: PROOF_OUTCOME.UNAVAILABLE, because: 'remote down'},
  }));
  t.same(failing(unavailable), [CHECK.RELEASE_PROOF]);
  t.match(unavailable.checks[2].detail, /authority unavailable: remote down/);
  const versions = evaluateReleasePreflight(facts({
    versionSources: {
      packageJson: VERSION, packageLock: '0.1.1', packageLockRoot: '0.1.0',
      cli: VERSION, entrypoint: VERSION, chart: VERSION, chartApp: '',
    },
  }));
  t.same(failing(versions), [CHECK.VERSIONS_AGREE]);
  t.match(versions.checks[3].detail, /packageLock=0\.1\.1, packageLockRoot=0\.1\.0, chartApp=absent/);
  const wrongName = evaluateReleasePreflight(facts({packageName: 'foreign-pkg'}));
  t.same(failing(wrongName), [CHECK.VERSIONS_AGREE]);
  t.match(wrongName.checks[3].detail, /package\.json name must be lagrange-server/);
  const missingName = evaluateReleasePreflight(facts({packageName: ''}));
  t.same(failing(missingName), [CHECK.VERSIONS_AGREE]);
  t.match(missingName.checks[3].detail, /package\.json name must be lagrange-server/);
  const changelog = evaluateReleasePreflight(facts({
    changelog: {present: false, problem: 'CHANGELOG.md has no section'},
  }));
  t.same(failing(changelog), [CHECK.VERSIONS_AGREE]);
  t.match(changelog.checks[3].detail, /has no section/);
  t.same(failing(evaluateReleasePreflight(facts({localTags: ['v0.2.0']}))),
    [CHECK.TAG_ABSENT]);
  t.same(failing(evaluateReleasePreflight(facts({
    remoteTagLines: [`${OTHER}\trefs/tags/v0.2.0`],
  }))), [CHECK.TAG_ABSENT]);
  t.same(failing(evaluateReleasePreflight(facts({
    npmAvailability: availableNpm({outcome: NPM_AVAILABILITY.ALREADY_PUBLISHED}),
  }))), [CHECK.NPM_VERSION_AVAILABLE]);
  const npmUnavailableRes = evaluateReleasePreflight(facts({
    npmAvailability: availableNpm({outcome: NPM_AVAILABILITY.UNAVAILABLE, because: 'network down'}),
  }));
  t.same(failing(npmUnavailableRes), [CHECK.NPM_VERSION_AVAILABLE, CHECK.VERSION_ORDERING],
    'unavailable npm fails both availability and version ordering closed');
  t.match(
    npmUnavailableRes.checks.find((c) => c.id === CHECK.VERSION_ORDERING).detail,
    /CHANNEL_STATE_UNKNOWN/u,
  );
  const npmOfflineRes = evaluateReleasePreflight(facts({
    npmAvailability: await defaultNpmVersionChecker({
      packageName: 'lagrange-server', version: VERSION, offline: true,
    }),
  }));
  t.same(failing(npmOfflineRes), [CHECK.NPM_VERSION_AVAILABLE, CHECK.VERSION_ORDERING],
    'offline mode never fabricates npm availability or npm version ordering');
  t.match(
    npmOfflineRes.checks.find((c) => c.id === CHECK.VERSION_ORDERING).detail,
    /CHANNEL_STATE_UNKNOWN.*offline_unverified/u,
  );
  t.same(failing(evaluateReleasePreflight(facts({
    npmAvailability: undefined,
  }))), [CHECK.NPM_VERSION_AVAILABLE, CHECK.VERSION_ORDERING],
  'absent npm availability fails closed on both availability and ordering');
  t.same(failing(evaluateReleasePreflight(facts({
    artifactProof: {outcome: PROOF_OUTCOME.UNPROVEN},
  }))), [CHECK.ARTIFACT_PROOF],
  'missing durable artifact proof blocks tagging');
  t.same(failing(evaluateReleasePreflight(facts({
    artifactProof: {outcome: PROOF_OUTCOME.UNAVAILABLE, because: 'remote down'},
  }))), [CHECK.ARTIFACT_PROOF],
  'unavailable durable artifact proof fails closed');
  t.same(failing(evaluateReleasePreflight(facts({
    bundleAvailability: {outcome: BUNDLE_AVAILABILITY.EXPIRED, because: 'artifact expired'},
  }))), [CHECK.CANDIDATE_BUNDLE_VERIFIED],
  'expired candidate bundle blocks tagging');
  t.same(failing(evaluateReleasePreflight(facts({
    bundleAvailability: {outcome: BUNDLE_AVAILABILITY.CORRUPT, because: 'digest mismatch'},
  }))), [CHECK.CANDIDATE_BUNDLE_VERIFIED],
  'corrupt candidate bundle blocks tagging');
  t.same(failing(evaluateReleasePreflight(facts({
    bundleAvailability: undefined,
  }))), [CHECK.CANDIDATE_BUNDLE_VERIFIED],
  'absent bundle availability fails closed');
  t.same(failing(evaluateReleasePreflight(facts({
    releaseTags: ['v0.3.0'],
  }))), [CHECK.VERSION_ORDERING],
  'older candidate than git release tags blocks tagging');
  t.same(failing(evaluateReleasePreflight(facts({
    npmAvailability: availableNpm({
      npmMeta: rawNpmDoc(
        {'0.3.0': {'name': 'lagrange-server', 'version': '0.3.0'}}, {latest: '0.3.0'},
      ),
    }),
  }))), [CHECK.VERSION_ORDERING],
  'older candidate than npm latest blocks tagging');
  const blocked = renderPreflight(evaluateReleasePreflight(facts({
    localTags: ['v0.2.0'],
  })));
  t.match(blocked, /BLOCKED/);
  t.match(blocked, /nothing was tagged/);
  t.notMatch(blocked, /git push/);
  t.same(
    evaluateReleasePreflight(facts({localTags: ['v0.2.0']})).commands, [],
    'a blocked result carries no commands, in JSON either',
  );
  t.end();
});

test('gatherReleaseFacts reads git and asks the proof authority once', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-preflight-'));
  fs.mkdirSync(path.join(root, 'charts/lagrange-node'), {recursive: true});
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'lagrange-server',
    version: VERSION,
    repository: {url: 'git+https://github.com/psvensson/lagrange.git'},
  }));
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({
    name: 'lagrange-server',
    version: VERSION,
    packages: {'': {name: 'lagrange-server', version: VERSION}},
  }));
  fs.writeFileSync(path.join(root, 'charts/lagrange-node/Chart.yaml'),
    `version: ${VERSION}\nappVersion: "${VERSION}"\n`);
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n## [${VERSION}] — 2026-09-05\n\n` +
    '### Added\n- something\n\n[Unreleased]: https://x/compare/v0.2.0...HEAD\n');
  const gitCalls = [];
  const git = (args) => {
    gitCalls.push(args.join(' '));
    const [verb] = args;
    if (verb === 'rev-parse') return args[1] === 'HEAD' ? HEAD : HEAD;
    if (verb === 'merge-base') return HEAD;
    if (verb === 'status') return ' M solve/x.json\n';
    if (verb === 'tag') return '';
    if (verb === 'ls-remote') return '';
    return '';
  };
  const proofCalls = [];
  const proofResolver = (request) => {
    proofCalls.push(request);
    return request.proofId === PROOF.RELEASE_ARTIFACT ?
      provenArtifactProof() :
      provenProof();
  };
  const npmCalls = [];
  const npmVersionChecker = (request) => {
    npmCalls.push(request);
    return availableNpm();
  };
  const bundleCalls = [];
  const bundleAvailabilityChecker = (request) => {
    bundleCalls.push(request);
    return verifiedBundle();
  };
  const gathered = await gatherReleaseFacts({
    root, git, proofResolver, npmVersionChecker, bundleAvailabilityChecker,
    sourceVersions: {cli: VERSION, entrypoint: VERSION},
  });
  t.equal(gathered.repository, 'psvensson/lagrange');
  t.equal(gathered.headSha, HEAD);
  t.equal(gathered.releaseProof.outcome, PROOF_OUTCOME.PROVEN);
  t.equal(gathered.npmAvailability.outcome, NPM_AVAILABILITY.AVAILABLE);
  t.equal(gathered.bundleAvailability.outcome, BUNDLE_AVAILABILITY.VERIFIED);
  t.same(gathered.statusLines, ['M solve/x.json'],
    'status output is reported verbatim; git itself applies the solve/ exclusion');
  t.equal(gathered.changelog.present, true);
  t.same(gathered.versionSources, {
    packageJson: VERSION, packageLock: VERSION, packageLockRoot: VERSION,
    cli: VERSION, entrypoint: VERSION, chart: VERSION, chartApp: VERSION,
  });
  t.same(gitCalls, [
    'fetch --quiet origin',
    'rev-parse HEAD',
    'rev-parse origin/main',
    'tag --list v0.2.0',
    'ls-remote --tags origin refs/tags/v0.2.0',
    'tag --list v[0-9]*',
    'ls-remote --tags --refs origin v[0-9]*',
    `merge-base ${HEAD} ${HEAD}`,
    'status --porcelain -- . :!solve',
  ], 'reads only; no tag, no push');
  t.same(proofCalls, [
    {
      proofId: PROOF.RELEASE_FULL,
      sha: HEAD,
      remote: 'origin',
      root,
    },
    {
      proofId: PROOF.RELEASE_ARTIFACT,
      sha: HEAD,
      remote: 'origin',
      root,
    },
  ]);
  t.same(npmCalls, [{
    packageName: 'lagrange-server',
    version: VERSION,
    repositoryUrl: 'https://github.com/psvensson/lagrange',
    offline: false,
  }]);
  t.equal(bundleCalls.length, 1);
  t.equal(bundleCalls[0].expectedSha, HEAD);
  t.equal(bundleCalls[0].expectedVersion, VERSION);
  const lines = [];
  const run = await runReleasePreflight({
    root, git, proofResolver, npmVersionChecker, bundleAvailabilityChecker,
    sourceVersions: {cli: VERSION, entrypoint: VERSION},
    log: (line) => lines.push(line),
  });
  t.equal(run.exitCode, 1, 'the dirty status line blocks');
  t.match(lines.join('\n'), /FAIL clean_release_content/);
  const asJson = [];
  await runReleasePreflight({
    root,
    git: (args) => (args[0] === 'status' ? '' : git(args)),
    proofResolver,
    npmVersionChecker,
    bundleAvailabilityChecker,
    sourceVersions: {cli: VERSION, entrypoint: VERSION},
    json: true,
    log: (line) => asJson.push(line),
  });
  t.equal(JSON.parse(asJson[0]).ok, true);
  t.same(parseArguments(['--json', '--remote', 'upstream', '--offline']),
    {json: true, remote: 'upstream', offline: true});

  // Offline mode executes zero remote git calls or remote proof lookups and fails remote checks closed.
  const offlineGitCalls = [];
  let offlineProofCalls = 0;
  const offlineFacts = await gatherReleaseFacts({
    root,
    offline: true,
    git: (args) => {
      offlineGitCalls.push(args.join(' '));
      if (args[0] === 'fetch' || args[0] === 'ls-remote' || args[0] === 'merge-base' ||
          (args[0] === 'rev-parse' && args[1] !== 'HEAD')) {
        throw new Error(`unexpected remote git call offline: ${args.join(' ')}`);
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return HEAD;
      return '';
    },
    proofResolver: () => {
      offlineProofCalls += 1;
      throw new Error('unexpected remote proof lookup offline');
    },
    sourceVersions: {cli: VERSION, entrypoint: VERSION},
  });
  t.equal(offlineFacts.offline, true);
  t.equal(offlineFacts.remoteTagsVerified, false);
  t.equal(offlineProofCalls, 0, 'offline mode performs zero remote proof lookups');
  t.same(offlineGitCalls, [
    'rev-parse HEAD',
    'tag --list v0.2.0',
    'tag --list v[0-9]*',
    'status --porcelain -- . :!solve',
  ], 'offline mode performs only local git reads');
  const offlineEval = evaluateReleasePreflight(offlineFacts);
  t.equal(offlineEval.ok, false);
  t.same(offlineEval.commands, []);
  const headCheck = offlineEval.checks.find((c) => c.id === CHECK.HEAD_ON_REMOTE_MAIN);
  t.equal(headCheck.ok, false);
  t.match(headCheck.detail, /offline mode/u);
  t.notMatch(headCheck.detail, /remote head null/u);
  const tagCheck = offlineEval.checks.find((c) => c.id === CHECK.TAG_ABSENT);
  t.equal(tagCheck.ok, false);
  t.match(tagCheck.detail, /offline mode/u);
  t.notMatch(tagCheck.detail, /not yet tagged/u);
  t.same(failing(offlineEval), [
    CHECK.HEAD_ON_REMOTE_MAIN,
    CHECK.RELEASE_PROOF,
    CHECK.TAG_ABSENT,
    CHECK.NPM_VERSION_AVAILABLE,
    CHECK.ARTIFACT_PROOF,
    CHECK.CANDIDATE_BUNDLE_VERIFIED,
    CHECK.VERSION_ORDERING,
  ], 'offline mode fails every remote-dependent check closed while keeping clean local checks green');
  fs.rmSync(root, {recursive: true, force: true});
  t.end();
});

function createCp6FixtureRoot(t, pkgName, candVer, repoUrl) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-preflight-cp6-'));
  t.teardown(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'charts/lagrange-node'), {recursive: true});
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: pkgName, version: candVer, repository: {url: `git+${repoUrl}.git`},
  }));
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({
    name: pkgName, version: candVer, packages: {'': {name: pkgName, version: candVer}},
  }));
  fs.writeFileSync(
    path.join(root, 'charts/lagrange-node/Chart.yaml'),
    `version: ${candVer}\nappVersion: "${candVer}"\n`,
  );
  fs.writeFileSync(
    path.join(root, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n## [${candVer}] — 2026-12-21\n\n### Added\n- test\n`,
  );
  return root;
}

test('CP6 status, prepare, and post-tag share one raw npm registry record', async (t) => {
  const pkgName = 'lagrange-server';
  const candVer = '0.4.5';
  const prevVer = '0.4.4';
  const repo = 'psvensson/lagrange';
  const repoUrl = `https://github.com/${repo}`;
  const root = createCp6FixtureRoot(t, pkgName, candVer, repoUrl);

  const makeJwt = (payload) =>
    `hdr.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.sig`;
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: repo,
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid/tok?x=1',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-tok',
    DOCKERHUB_USERNAME: 'fixture',
    DOCKERHUB_TOKEN: 'fixture',
  };
  const oldManifest = {'name': pkgName, 'version': prevVer};
  const candManifest = {
    'name': pkgName, 'version': candVer, 'gitHead': HEAD,
    'dist': {'integrity': 'sha512-fixture', 'attestations': {}},
  };
  const baseDoc = {
    'name': pkgName, 'repository': repoUrl,
    'versions': {[prevVer]: oldManifest}, 'dist-tags': {latest: prevVer},
  };
  const listed = (entry) => ({
    ...baseDoc, versions: {[prevVer]: oldManifest, [candVer]: entry},
  });
  const missingRootDoc = {
    'repository': repoUrl,
    'versions': {[prevVer]: oldManifest}, 'dist-tags': {latest: prevVer},
  };

  const cases = [
    {
      mode: 'valid-older', doc: baseDoc,
      expectReady: true, expectCmds: 2, expectPrepare: 'entered-bundle',
      expectRawOrder: 'ok', expectRawObs: CHANNEL_STATE.ABSENT,
    },
    {
      mode: 'missing-name-nested-canonical', doc: missingRootDoc,
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      expectRawObs: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      mode: 'null-name-nested-canonical', doc: {...baseDoc, name: null},
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      expectRawObs: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      mode: 'foreign-name-nested-canonical', doc: {...baseDoc, name: 'different-package'},
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: CHANNEL_OUTCOME.OCCUPIED_FOREIGN,
      expectRawObs: CHANNEL_OUTCOME.OCCUPIED_FOREIGN,
    },
    {
      mode: 'candidate-listed', doc: listed(candManifest),
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: 'ok', expectRawObs: CHANNEL_OUTCOME.PUBLISHED_CHANNEL_PENDING,
    },
    {
      mode: 'candidate-hidden-by-nested-versions',
      doc: {
        ...baseDoc,
        versions: {
          [prevVer]: {...oldManifest, versions: [prevVer]},
          [candVer]: candManifest,
        },
      },
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: 'ok', expectRawObs: CHANNEL_OUTCOME.PUBLISHED_CHANNEL_PENDING,
    },
    {
      mode: 'bad-older-entry-null',
      doc: {...baseDoc, versions: {'0.4.3': null, [prevVer]: oldManifest}},
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      expectRawObs: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      mode: 'bad-candidate-null', doc: listed(null),
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      expectRawObs: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      mode: 'bad-candidate-false', doc: listed(false),
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      expectRawObs: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      mode: 'bad-candidate-empty-string', doc: listed(''),
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      expectRawObs: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      mode: 'missing-versions-map', doc: {'name': pkgName, 'repository': repoUrl},
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      expectRawObs: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      mode: 'array-versions-map', doc: {...baseDoc, versions: []},
      expectReady: false, expectCmds: 0, expectPrepare: 'refused',
      expectRawOrder: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      expectRawObs: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
  ];

  const controls = {
    root,
    log: () => {},
    errLog: () => {},
    sourceVersions: {cli: candVer, entrypoint: candVer},
    git: ([verb]) => (['rev-parse', 'merge-base'].includes(verb) ? HEAD : ''),
    proofResolver: () => ({outcome: PROOF_OUTCOME.PROVEN, objectSha: RECEIPT_OBJECT}),
    bundleAvailabilityChecker: () => verifiedBundle(),
  };
  const postTagCand = {
    version: candVer, packageName: pkgName, repositoryUrl: repoUrl, sha: HEAD, distTag: 'latest',
    verifiedCandidate: {npmTarballSha512: 'sha512-fixture'},
  };

  for (const row of cases) {
    let statusNpmReads = 0;
    let prepareNpmReads = 0;
    let currentPhase = 'status';
    const seenHeaders = [];
    const fetchImpl = async (target, init = {}) => {
      const uri = new URL(target);
      if (uri.href === `https://registry.npmjs.org/${pkgName}`) {
        seenHeaders.push({cache: init.cache, headers: init.headers});
        if (currentPhase === 'status') statusNpmReads += 1;
        else if (currentPhase === 'prepare') prepareNpmReads += 1;
        else throw new Error('unexpected npm read');
        return {ok: true, status: 200, json: async () => structuredClone(row.doc)};
      }
      if (uri.host === 'oidc.invalid') {
        return {
          ok: true, status: 200,
          json: async () => ({
            value: makeJwt({
              repository: repo,
              workflow_ref: `${repo}/.github/workflows/release.yml@refs/heads/rel/${candVer}`,
              runner_environment: 'github-hosted',
            }),
          }),
        };
      }
      if (uri.host === 'auth.docker.io') {
        return {
          ok: true, status: 200,
          json: async () => ({
            token: makeJwt({
              access: [{name: repo, type: 'repository', actions: ['pull', 'push']}],
            }),
          }),
        };
      }
      throw new Error(`unexpected URL ${uri.href}`);
    };

    currentPhase = 'status';
    const status = await runCli(['status', '--json'], {...controls, env: {}, fetchImpl});
    t.equal(statusNpmReads, 1, `${row.mode}: one fresh npm read in status`);
    t.equal(status.result.ok, row.expectReady, `${row.mode}: status ready`);
    t.equal(status.result.commands.length, row.expectCmds, `${row.mode}: tag suggestions`);
    t.equal(status.exitCode, row.expectReady ? 0 : 1, `${row.mode}: status exit code`);

    currentPhase = 'prepare';
    let bundleLookups = 0;
    const sentinel = new Error('stop at first bundle proof lookup');
    let prepareOutcome = 'refused';
    try {
      const prep = await runCli(['prepare', '--live'], {
        ...controls, env, fetchImpl,
        candidate: {sha: HEAD, clean: true},
        artifactStore: {},
        proofAuthority: {
          resolve() {
            bundleLookups += 1;
            throw sentinel;
          },
        },
      });
      t.equal(prep.exitCode, 1, `${row.mode}: prepare blocked exitCode`);
      const npmCheck = prep.result.live?.checks.find((c) => c.id === 'live_npm_registry');
      t.equal(npmCheck?.ok, false, `${row.mode}: live_npm_registry failed`);
    } catch (error) {
      if (error !== sentinel) throw error;
      prepareOutcome = 'entered-bundle';
    }
    t.equal(prepareNpmReads, 1, `${row.mode}: one fresh npm read in prepare`);
    t.equal(prepareOutcome, row.expectPrepare, `${row.mode}: prepare outcome`);
    t.equal(bundleLookups, row.expectPrepare === 'entered-bundle' ? 1 : 0,
      `${row.mode}: bundle lookup count`);
    t.equal(seenHeaders[0].cache, 'no-store', `${row.mode}: status cache no-store`);
    t.equal(seenHeaders[0].headers['cache-control'], 'no-cache', `${row.mode}: status no-cache`);

    const order = evaluateChannelOrdering({
      candidate: postTagCand, releaseTags: [], npmMeta: row.doc,
      dockerLatestInfo: null, githubLatestTag: null,
    });
    const obs = observeNpmState(postTagCand, row.doc);
    t.equal(order.ok ? 'ok' : order.code, row.expectRawOrder, `${row.mode}: raw order`);
    t.equal(obs.code ?? obs.state, row.expectRawObs, `${row.mode}: raw observed`);
  }

  // Verified candidate match (listed + dist-tags.latest) blocks pre-tag prepare, resumes post-tag.
  const publishedMatchDoc = {
    ...listed(candManifest), 'dist-tags': {latest: candVer},
  };
  const resumePrepLive = await runLivePublishabilityChecks({
    packageName: pkgName, version: candVer, dockerRepo: repo, allowExisting: false, env: {},
    fetchImpl: async (target) => {
      if (String(target).startsWith('https://registry.npmjs.org/')) {
        return {ok: true, status: 200, json: async () => structuredClone(publishedMatchDoc)};
      }
      return {ok: false, status: 404};
    },
  });
  t.equal(resumePrepLive.checks[0].ok, false, 'listed verified match still blocks prepare');
  let resumePublishes = 0;
  const resumeResult = await reconcileNpmChannel({
    candidate: postTagCand, authorizedVersion: candVer,
    actionAuthority: {authorizeAction: () => true, isAuthorized: () => true},
    npm: {
      readMetadata: async () => structuredClone(publishedMatchDoc),
      publish: async () => {
        resumePublishes += 1;
      },
    },
  });
  t.equal(resumeResult.outcome, RECONCILE_OUTCOME.ALREADY_PUBLISHED_MATCH);
  t.equal(resumePublishes, 0, 'verified post-tag match resumes with zero npm publishes');
  t.end();
});

test('CP6 preserves HTTP errors, timeout, probe guard, offline zero reads, and zero projected fallback', async (t) => {
  const pkgName = 'lagrange-server';
  const candVer = '0.4.5';
  const prevVer = '0.4.4';
  const repo = 'psvensson/lagrange';
  const repoUrl = `https://github.com/${repo}`;
  const root = createCp6FixtureRoot(t, pkgName, candVer, repoUrl);
  const baseDoc = {
    'name': pkgName, 'repository': repoUrl,
    'versions': {[prevVer]: {'name': pkgName, 'version': prevVer}},
    'dist-tags': {latest: prevVer},
  };
  const controls = {
    root,
    log: () => {},
    errLog: () => {},
    sourceVersions: {cli: candVer, entrypoint: candVer},
    git: ([verb]) => (['rev-parse', 'merge-base'].includes(verb) ? HEAD : ''),
    proofResolver: () => ({outcome: PROOF_OUTCOME.PROVEN, objectSha: RECEIPT_OBJECT}),
    bundleAvailabilityChecker: () => verifiedBundle(),
  };

  for (const statusCode of [404, 500, 503]) {
    const httpFetch = async () => ({ok: false, status: statusCode, json: async () => ({})});
    const statusErr = await defaultNpmVersionChecker({
      packageName: pkgName, version: candVer, fetchImpl: httpFetch,
    });
    t.equal(statusErr.outcome, NPM_AVAILABILITY.UNAVAILABLE);
    t.match(statusErr.because, new RegExp(`npm HTTP ${statusCode}`, 'u'));
    const prepErr = await runLivePublishabilityChecks({
      packageName: pkgName, version: candVer, dockerRepo: repo, env: {}, fetchImpl: httpFetch,
    });
    t.equal(prepErr.checks[0].ok, false);
    t.match(prepErr.checks[0].detail, new RegExp(`npm HTTP ${statusCode}`, 'u'));
  }
  const pub404 = createLiveNpmAdapter({
    fetchImpl: async () => ({ok: false, status: 404, json: async () => ({})}),
  });
  t.equal(await pub404.readMetadata(pkgName), null, 'publish phase preserves HTTP 404 -> null');

  for (const badBody of [null, [], 'lagrange-server', 123]) {
    const badFetch = async () => ({ok: true, status: 200, json: async () => badBody});
    await t.rejects(
      () => readNpmRegistryMetadata(pkgName, {fetchImpl: badFetch, allowNotFound: false}),
      /malformed non-object metadata/u,
    );
    const badStatus = await defaultNpmVersionChecker({
      packageName: pkgName, version: candVer, fetchImpl: badFetch,
    });
    t.equal(badStatus.outcome, NPM_AVAILABILITY.UNAVAILABLE);
    const badEval = evaluateReleasePreflight(facts({npmAvailability: badStatus}));
    t.equal(badEval.ok, false);
    t.equal(badEval.commands.length, 0);
  }

  let aborted = false;
  const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      aborted = true;
      reject(new Error('aborted'));
    });
  });
  const timedOut = await defaultNpmVersionChecker({
    packageName: pkgName, version: candVer, fetchImpl: hangingFetch, timeoutMs: 25,
  });
  t.equal(timedOut.outcome, NPM_AVAILABILITY.UNAVAILABLE);
  t.match(timedOut.because, /timed out after 25ms/u);
  t.equal(aborted, true, 'bounded timeout aborts AbortController');

  const prevProbe = process.env.LAGRANGE_PROBE;
  process.env.LAGRANGE_PROBE = '1';
  try {
    await t.rejects(
      () => defaultNpmVersionChecker({packageName: pkgName, version: candVer}),
      /probe/iu,
      'default live registry read refuses under LAGRANGE_PROBE=1',
    );
  } finally {
    if (prevProbe === undefined) delete process.env.LAGRANGE_PROBE;
    else process.env.LAGRANGE_PROBE = prevProbe;
  }

  let offlineReads = 0;
  const offlineRes = await runCli(['status', '--offline', '--json'], {
    ...controls, env: {},
    fetchImpl: async () => {
      offlineReads += 1;
      return {ok: true, status: 200, json: async () => baseDoc};
    },
  });
  t.equal(offlineReads, 0, 'offline mode performs zero npm reads');
  t.equal(offlineRes.exitCode, 1);
  t.equal(offlineRes.result.commands.length, 0);

  // Obsolete projected-output shape (versions/distTags without raw npmMeta) has zero fallback.
  const projectedOnly = evaluateReleasePreflight(facts({
    npmAvailability: {
      outcome: NPM_AVAILABILITY.AVAILABLE,
      packageName: pkgName,
      observedName: pkgName,
      version: VERSION,
      versions: ['0.1.0'],
      distTags: {latest: '0.1.0'},
    },
  }));
  t.equal(projectedOnly.ok, false);
  t.equal(projectedOnly.commands.length, 0);
  t.same(failing(projectedOnly), [CHECK.NPM_VERSION_AVAILABLE, CHECK.VERSION_ORDERING]);
  t.end();
});

const REPO_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function buildCp7ProbeChildScript(repoRoot) {
  return `
import assert from 'node:assert/strict';
import child from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
assert.equal(process.permission?.has('child'), false);
assert.equal(process.permission?.has('fs.write'), false);
let calls = [];
const stop = (...args) => { calls.push(args); throw new Error('offline recorder'); };
for (const op of ['execFileSync', 'spawnSync', 'execFile', 'spawn']) {
  child[op] = (bin, args) => stop(op, bin, args?.[0]);
}
syncBuiltinESMExports();
globalThis.fetch = async (target) => stop('fetch', new URL(target).host);
const root = ${JSON.stringify(repoRoot)};
const pre = await import(root + '/scripts/release-preflight.js');
const bundle = await import(root + '/scripts/release/candidate-bundle.js');
const rec = await import(root + '/scripts/release/channel-reconciler.js');
const sha = 'a'.repeat(40);
const ver = '0.4.5';
const pkg = 'lagrange-server';
const pubArgs = ['publish', '--authorize-version', ver, '--sha', sha, '--bundle-dir', 'missing'];
const liveEnv = (probe) => ({
  LAGRANGE_PROBE: probe, DOCKERHUB_USERNAME: 'fixture', DOCKERHUB_TOKEN: 'fixture',
});
const rows = [];
for (const probe of ['1', '0']) {
  process.env.LAGRANGE_PROBE = probe;
  const env = liveEnv(probe);
  const quiet = {root, log: () => {}, errLog: () => {}, env};
  const entries = [
    ['cli:status', () => pre.runCli(['status'], quiet)],
    ['cli:status-offline', () => pre.runCli(['status', '--offline'], quiet)],
    ['cli:prepare-live', () => pre.runCli(['prepare', '--live'], quiet)],
    ['cli:prepare', () => pre.runCli(['prepare'], quiet)],
    ['cli:publish', () => pre.runCli(pubArgs, quiet)],
    ['cli:status-help', () => pre.runCli(['status', '--help'], quiet)],
    ['cli:publish-help', () => pre.runCli(['publish', '--help'], quiet)],
    ['cli:publish-missing-args', () => pre.runCli(['publish'], quiet)],
    ['direct:npm-checker', () => pre.defaultNpmVersionChecker({packageName: pkg, version: ver, env})],
    ['direct:npm-checker-offline',
      () => pre.defaultNpmVersionChecker({packageName: pkg, version: ver, offline: true, env})],
    ['direct:read-npm', () => pre.readNpmRegistryMetadata(pkg, {env})],
    ['direct:live-npm-read', () => pre.createLiveNpmAdapter().readMetadata(pkg)],
    ['direct:live-npm-poll', () => pre.createLiveNpmAdapter({
      pollAttempts: 3, pollDelayMs: 1, sleep: async () => { calls.push(['sleep']); },
    }).observePublishedCandidate({packageName: pkg, version: ver, sha, distTag: 'latest'})],
    ['direct:live-publishability',
      () => pre.runLivePublishabilityChecks({packageName: pkg, version: ver, env})],
    ['direct:gather-facts', () => pre.gatherReleaseFacts({root, env})],
    ['direct:run-preflight', () => pre.runReleasePreflight(quiet)],
    ['direct:run-prepare', () => pre.runPrepareCommand({live: true}, quiet)],
    ['direct:run-publish',
      () => pre.runPublishCommand({authorizeVersion: ver, sha, bundleDir: 'missing'}, quiet)],
    ['direct:prepare-bundle', () => bundle.prepareCandidateBundle({root, env})],
    ['direct:reconcile-pub',
      () => rec.reconcileReleasePublication({
        authorizedVersion: ver, sha, bundleDir: 'missing', root, env,
        adapters: pre.createLivePublishAdapters({root, env}),
      })],
    ['direct:release-tags', () => pre.createLiveReleaseTagsAdapter({root}).listReleaseTags()],
    ['direct:gh-release', () => pre.createLiveGitHubAdapter({env}).getRelease('v' + ver)],
    ['direct:receipt-read', () => pre.createLiveReceiptStore({
      root, github: pre.createLiveGitHubAdapter({env}), env,
    }).readRemoteReceipt('v' + ver)],
    ['direct:receipt-upload', () => pre.createLiveReceiptStore({
      root, github: pre.createLiveGitHubAdapter({env}), env,
    }).uploadRemoteReceipt('v' + ver, {ok: true})],
    ['direct:artifact-download', () => pre.createLiveArtifactStore({
      repository: 'psvensson/lagrange', env,
    }).download({runId: '123', artifactName: 'a', destDir: '/tmp/never-created'})],
  ];
  for (const [mode, fn] of entries) {
    calls = [];
    let outcome;
    try {
      const res = await fn();
      outcome = {exitCode: res?.exitCode, outcome: res?.outcome, code: res?.result?.code};
    } catch (error) {
      outcome = {error: error.message};
    }
    rows.push({probe, mode, calls, outcome});
  }
}
process.stdout.write(JSON.stringify(rows));
`;
}

test('CP7 R27 probe guards refuse before first live action across CLI and direct exports', (t) => {
  const child = spawnSync(
    process.execPath,
    ['--permission', '--allow-fs-read=*', '--input-type=module', '-e',
      buildCp7ProbeChildScript(REPO_ROOT_DIR)],
    {encoding: 'utf8', env: {...process.env, LAGRANGE_PROBE: '0'}},
  );
  t.equal(child.status, 0, child.stderr || 'disposable probe process exited cleanly');
  const rows = JSON.parse(child.stdout);
  const byKey = new Map(rows.map((r) => [`${r.probe}:${r.mode}`, r]));
  const liveModes = [
    'cli:status', 'cli:status-offline', 'cli:prepare-live', 'cli:prepare', 'cli:publish',
    'direct:npm-checker', 'direct:read-npm', 'direct:live-npm-read', 'direct:live-npm-poll',
    'direct:live-publishability', 'direct:gather-facts', 'direct:run-preflight',
    'direct:run-prepare', 'direct:run-publish', 'direct:prepare-bundle',
    'direct:reconcile-pub', 'direct:release-tags', 'direct:gh-release', 'direct:receipt-read',
  ];
  for (const mode of liveModes) {
    const marked = byKey.get(`1:${mode}`);
    const unmarked = byKey.get(`0:${mode}`);
    t.same(marked.calls, [], `${mode} (probe=1): zero live actions`);
    t.match(marked.outcome.error || '', /refused under LAGRANGE_PROBE=1/u,
      `${mode} (probe=1): refuses loudly`);
    t.ok(unmarked.calls.length > 0, `${mode} (probe=0): unmarked control reaches live action`);
  }
  for (const mode of ['direct:receipt-upload', 'direct:artifact-download']) {
    const marked = byKey.get(`1:${mode}`);
    const unmarked = byKey.get(`0:${mode}`);
    t.same(marked.calls, [], `${mode} (probe=1): zero live actions or disk writes`);
    t.match(marked.outcome.error || '', /refused under LAGRANGE_PROBE=1/u,
      `${mode} (probe=1): refuses before temp dir or mkdir`);
    t.match(unmarked.outcome.error || '', /Access to this API has been restricted/u,
      `${mode} (probe=0): unmarked control reaches filesystem staging`);
  }
  t.equal(byKey.get('1:cli:status-help').outcome.exitCode, 0);
  t.same(byKey.get('1:cli:status-help').calls, []);
  t.equal(byKey.get('1:cli:publish-help').outcome.exitCode, 0);
  t.same(byKey.get('1:cli:publish-help').calls, []);
  t.equal(byKey.get('1:cli:publish-missing-args').outcome.code, 'AUTHORIZATION_REFUSED');
  t.same(byKey.get('1:cli:publish-missing-args').calls, []);
  t.equal(byKey.get('1:direct:npm-checker-offline').outcome.outcome,
    NPM_AVAILABILITY.OFFLINE_UNVERIFIED);
  t.same(byKey.get('1:direct:npm-checker-offline').calls, []);
  // Pure evaluation remains usable under LAGRANGE_PROBE=1.
  const prevProbe = process.env.LAGRANGE_PROBE;
  process.env.LAGRANGE_PROBE = '1';
  try {
    t.equal(evaluateReleasePreflight(facts()).ok, true);
  } finally {
    if (prevProbe === undefined) delete process.env.LAGRANGE_PROBE;
    else process.env.LAGRANGE_PROBE = prevProbe;
  }
  t.end();
});

test('CP7 npm repository ownership aligns across status, live prepare, and post-tag', async (t) => {
  const pkgName = 'lagrange-server';
  const candVer = '0.4.5';
  const prevVer = '0.4.4';
  const repo = 'psvensson/lagrange';
  const repoUrl = `https://github.com/${repo}`;
  const root = createCp6FixtureRoot(t, pkgName, candVer, repoUrl);
  const makeJwt = (payload) =>
    `hdr.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.sig`;
  const baseDoc = {
    'name': pkgName, 'repository': repoUrl,
    'versions': {[prevVer]: {'name': pkgName, 'version': prevVer}},
    'dist-tags': {latest: prevVer},
  };
  const missingRepoDoc = {
    'name': pkgName,
    'versions': baseDoc.versions,
    'dist-tags': baseDoc['dist-tags'],
  };
  const rows = [
    {mode: 'canonical', doc: baseDoc, expectOk: true, expectPost: RECONCILE_OUTCOME.PUBLISHED_MATCH},
    {
      mode: 'git-format',
      doc: {...baseDoc, repository: {url: `git+${repoUrl}.git`}},
      expectOk: true, expectPost: RECONCILE_OUTCOME.PUBLISHED_MATCH,
    },
    {
      mode: 'foreign',
      doc: {...baseDoc, repository: 'https://github.com/unrelated/project'},
      expectOk: false, expectPost: CHANNEL_OUTCOME.OCCUPIED_FOREIGN,
    },
    {
      mode: 'missing', doc: missingRepoDoc,
      expectOk: false, expectPost: CHANNEL_OUTCOME.OCCUPIED_FOREIGN,
    },
    {
      mode: 'null-repo', doc: {...baseDoc, repository: null},
      expectOk: false, expectPost: CHANNEL_OUTCOME.OCCUPIED_FOREIGN,
    },
  ];
  const env = {DOCKERHUB_USERNAME: 'fixture', DOCKERHUB_TOKEN: 'fixture'};
  const controls = {
    root, log: () => {}, errLog: () => {},
    sourceVersions: {cli: candVer, entrypoint: candVer},
    git: ([verb]) => (['rev-parse', 'merge-base'].includes(verb) ? HEAD : ''),
    proofResolver: () => ({outcome: PROOF_OUTCOME.PROVEN, objectSha: RECEIPT_OBJECT}),
  };
  const postCand = {
    packageName: pkgName, repositoryUrl: repoUrl, sha: HEAD, version: candVer, distTag: 'latest',
    paths: {}, verifiedCandidate: {npmTarballSha512: 'sha512-fixture'},
  };

  for (const row of rows) {
    let statusReads = 0;
    let prepareReads = 0;
    let statusBundle = 0;
    let prepareBundle = 0;
    let publishes = 0;
    let phase = 'status';
    const fetchImpl = async (target) => {
      const uri = new URL(target);
      if (uri.href === `https://registry.npmjs.org/${pkgName}`) {
        if (phase === 'status') statusReads += 1;
        else if (phase === 'prepare') prepareReads += 1;
        return {ok: true, status: 200, json: async () => structuredClone(row.doc)};
      }
      if (uri.host === 'auth.docker.io') {
        return {
          ok: true, status: 200,
          json: async () => ({
            token: makeJwt({
              access: [{name: repo, type: 'repository', actions: ['pull', 'push']}],
            }),
          }),
        };
      }
      throw new Error(`unexpected URL ${uri.href}`);
    };

    phase = 'status';
    const s = await runCli(['status', '--json'], {
      ...controls, env: {}, fetchImpl,
      bundleAvailabilityChecker: () => {
        statusBundle += 1;
        return verifiedBundle();
      },
    });
    t.equal(statusReads, 1, `${row.mode}: one npm read in status`);
    t.equal(statusBundle, 1, `${row.mode}: status bundle check stays separate`);
    t.equal(s.result.ok, row.expectOk, `${row.mode}: status ok`);
    t.equal(s.result.commands.length, row.expectOk ? 2 : 0, `${row.mode}: status commands`);

    phase = 'prepare';
    const sentinel = new Error('stop at first bundle proof lookup');
    try {
      const p = await runCli(['prepare', '--live'], {
        ...controls, env, fetchImpl,
        candidate: {sha: HEAD, clean: true},
        artifactStore: {},
        proofAuthority: {
          resolve() {
            prepareBundle += 1;
            throw sentinel;
          },
        },
      });
      t.equal(p.exitCode, 1, `${row.mode}: prepare blocked`);
      t.equal(p.result.live.checks[0].ok, false, `${row.mode}: live_npm_registry failed`);
      t.equal(p.result.live.checks[0].code, CHANNEL_OUTCOME.OCCUPIED_FOREIGN);
    } catch (error) {
      if (error !== sentinel) throw error;
    }
    t.equal(prepareReads, 1, `${row.mode}: one npm read in prepare`);
    t.equal(prepareBundle, row.expectOk ? 1 : 0, `${row.mode}: prepare bundle lookups`);

    phase = 'publish';
    const npm = {
      readMetadata: createLiveNpmAdapter({fetchImpl}).readMetadata,
      publish: () => {
        publishes += 1;
      },
      observePublishedCandidate: () => ({
        ...baseDoc,
        'versions': {
          ...baseDoc.versions,
          [candVer]: {
            'name': pkgName, 'version': candVer, 'gitHead': HEAD,
            'dist': {'integrity': 'sha512-fixture', 'attestations': {}},
          },
        },
        'dist-tags': {latest: candVer},
      }),
    };
    let postOutcome;
    try {
      postOutcome = (await reconcileNpmChannel({
        candidate: postCand, npm, authorizedVersion: candVer,
        actionAuthority: {authorizeAction: () => true, isAuthorized: () => true},
      })).outcome;
    } catch (error) {
      postOutcome = error.code;
    }
    t.equal(postOutcome, row.expectPost, `${row.mode}: post-tag outcome`);
    t.equal(publishes, row.expectOk ? 1 : 0, `${row.mode}: publish count`);
  }

  // Checked-out package.json binding drives expected repository in status & prepare.
  const altRoot = createCp6FixtureRoot(t, pkgName, candVer, 'https://github.com/other/fork');
  const canonicalFetch = async (target) => {
    const uri = new URL(target);
    if (uri.href === `https://registry.npmjs.org/${pkgName}`) {
      return {ok: true, status: 200, json: async () => structuredClone(baseDoc)};
    }
    if (uri.host === 'auth.docker.io') {
      return {
        ok: true, status: 200,
        json: async () => ({
          token: makeJwt({
            access: [{name: repo, type: 'repository', actions: ['pull', 'push']}],
          }),
        }),
      };
    }
    throw new Error(`unexpected URL ${uri.href}`);
  };
  const altStatus = await runCli(['status', '--json'], {
    ...controls, root: altRoot, env: {}, fetchImpl: canonicalFetch,
    bundleAvailabilityChecker: () => verifiedBundle(),
  });
  t.equal(altStatus.result.ok, false, 'checked-out repo mismatch blocks status');
  t.equal(altStatus.result.commands.length, 0);
  let altPrepareBundle = 0;
  const altPrepare = await runCli(['prepare', '--live'], {
    ...controls, root: altRoot, env, fetchImpl: canonicalFetch,
    candidate: {sha: HEAD, clean: true},
    artifactStore: {},
    proofAuthority: {
      resolve() {
        altPrepareBundle += 1;
        throw new Error('must not reach bundle lookup');
      },
    },
  });
  t.equal(altPrepare.exitCode, 1);
  t.equal(altPrepareBundle, 0, 'checked-out repo mismatch stops prepare before bundle lookup');
  t.equal(altPrepare.result.live.checks[0].code, CHANNEL_OUTCOME.OCCUPIED_FOREIGN);

  // Prerelease candidate with canonical npm repository continues to pass status and prepare.
  const preVer = '0.4.5-rc.1';
  const preRoot = createCp6FixtureRoot(t, pkgName, preVer, repoUrl);
  const preStatus = await runCli(['status', '--json'], {
    ...controls, root: preRoot, sourceVersions: {cli: preVer, entrypoint: preVer},
    env: {}, fetchImpl: canonicalFetch,
    bundleAvailabilityChecker: () => verifiedBundle(),
  });
  t.equal(preStatus.result.ok, true, 'prerelease status remains ready');
  t.equal(preStatus.result.commands.length, 2);
  t.end();
});

function createSyntheticBundleFixture(t) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'release-preflight-cp8-'));
  t.teardown(() => fs.rmSync(dest, {recursive: true, force: true}));
  const sha = HEAD;
  const tree = OTHER;
  const version = '0.4.5';
  const names = candidateAssetSpec(version);
  const asset = (key, data = `Synthetic bytes for ${key}\n`) => {
    const file = names[key];
    const full = path.join(dest, file);
    fs.mkdirSync(path.dirname(full), {recursive: true});
    fs.writeFileSync(full, data, {flag: 'wx'});
    return {file, sha256: sha256File(full)};
  };
  const npmTarball = asset('npmTarball');
  npmTarball.sha512 = sha512IntegrityFile(path.join(dest, npmTarball.file));
  const lagrange = asset('lagrange');
  const lagrangeCli = asset('lagrangeCli');
  const helmChart = asset('helmChart');
  const sums = buildSha256SumsContent([lagrange, lagrangeCli, helmChart, npmTarball]);
  const archive = asset('dockerArchive');
  const release = asset('releaseNotes');
  const overview = asset('dockerhubOverview');
  const artifacts = {
    npmTarball, seaBinaries: {lagrange, lagrangeCli}, helmChart,
    sha256sums: asset('sha256sums', sums),
    dockerImage: {
      archiveFile: archive.file, archiveSha256: archive.sha256,
      imageRef: `example.invalid/example/demo:${version}`,
      imageId: `sha256:${'1'.repeat(64)}`,
      rootFsDigest: computeRootFsDigest([`sha256:${'2'.repeat(64)}`]),
    },
    notes: {
      releaseNotesFile: release.file, releaseNotesSha256: release.sha256,
      dockerhubOverviewFile: overview.file, dockerhubOverviewSha256: overview.sha256,
    },
  };
  const bundleSha256 = computeBundleDigest({sha, version, artifacts});
  const bundle = {bundleSha256, artifactName: artifactBundleName(sha, bundleSha256), runId: '123'};
  const summary = {sha, tree, version, ...releaseChannel(version), bundle, artifacts};
  const manifest = {
    schema: ARTIFACT_REPORT_SCHEMA, candidate: {sha, tree, clean: true},
    version, ...releaseChannel(version), bundle, artifacts,
  };
  fs.writeFileSync(
    path.join(dest, BUNDLE_FILE.MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, {flag: 'wx'},
  );
  fs.writeFileSync(
    path.join(dest, 'fixture-receipt.json'),
    `${JSON.stringify({execution: {summary}}, null, 2)}\n`, {flag: 'wx'},
  );
  return {bundleDir: dest, sha, version};
}

function buildCp8ActionBoundaryScript(repoRoot, bundleDir, sha, version) {
  return `
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
assert.ok(process.permission && !process.permission.has('child') && !process.permission.has('fs.write'));
const calls = [];
const block = (...ev) => { calls.push(ev); throw new Error('inert recorder'); };
for (const name of ['spawnSync', 'execFileSync', 'spawn', 'execFile', 'exec', 'execSync', 'fork']) {
  cp[name] = (cmd, args) => block(name, cmd, args?.[0]);
}
globalThis.fetch = async (url) => block('fetch', new URL(url).hostname);
fs.mkdtempSync = () => block('mkdtempSync');
syncBuiltinESMExports();
const src = ${JSON.stringify(repoRoot)} + '/scripts/release/';
const {verifyCandidateBundleOnDisk, verifyAndLoadCandidateBundle} =
  await import(src + 'candidate-bundle.js');
const {createLiveArtifactStore, createLivePublishAdapters} = await import(src + 'live-adapters.js');
const {verifyCandidateBundleAvailability} = await import(src + 'bundle-availability.js');
const bundleDir = ${JSON.stringify(bundleDir)};
const receipt = JSON.parse(fs.readFileSync(path.join(bundleDir, 'fixture-receipt.json'), 'utf8'));
const input = {
  bundleDir, artifactProofReceipt: receipt,
  expectedSha: ${JSON.stringify(sha)}, expectedVersion: ${JSON.stringify(version)},
};
const marked = {LAGRANGE_PROBE: '1'};
const directRows = [];
async function rec(mode, fn) {
  calls.length = 0;
  let outcome;
  try {
    const r = await fn();
    outcome = r?.verifiedCandidate ? 'verified' : (r?.outcome ?? 'returned');
  } catch (e) { outcome = e.message; }
  directRows.push({mode, calls: [...calls], outcome});
}
for (const variant of ['ambient', 'ambient-empty-options', 'explicit-only', 'unmarked']) {
  if (variant.startsWith('ambient')) process.env.LAGRANGE_PROBE = '1';
  else delete process.env.LAGRANGE_PROBE;
  const opts = variant === 'explicit-only' ? {env: marked} :
    variant === 'ambient-empty-options' ? {env: {}} : {};
  const store = createLiveArtifactStore(opts);
  const adapters = createLivePublishAdapters(opts);
  const loaderOpts = variant === 'explicit-only' ? {...input, env: marked} : input;
  await rec(variant + '/disk', () => verifyCandidateBundleOnDisk(input));
  await rec(variant + '/loader', () => verifyAndLoadCandidateBundle(loaderOpts));
  await rec(variant + '/store', () => store.loadAndVerify(input));
  await rec(variant + '/aggregate-store', () => adapters.artifactStore.loadAndVerify(input));
  await rec(variant + '/aggregate-tags', () => adapters.releaseTags.listReleaseTags());
  await rec(variant + '/aggregate-npm', () => adapters.npm.readMetadata('example'));
  await rec(variant + '/aggregate-docker',
    () => adapters.docker.inspectRemoteTag('example/demo', ${JSON.stringify(version)}));
  await rec(variant + '/aggregate-github',
    () => adapters.github.getRelease('v' + ${JSON.stringify(version)}));
}
delete process.env.LAGRANGE_PROBE;
for (const [label, aggOpts] of [
  ['npm-strip-empty', {env: marked, npmOptions: {env: {}}}],
  ['npm-strip-zero', {env: marked, npmOptions: {env: {LAGRANGE_PROBE: '0'}}}],
  ['npm-strip-undef', {env: marked, npmOptions: {env: undefined}}],
  ['npm-inner-mark', {env: {}, npmOptions: {env: marked}}],
]) {
  const agg = createLivePublishAdapters(aggOpts);
  await rec(label + '/read', () => agg.npm.readMetadata('example'));
  await rec(label + '/publish', () => agg.npm.publish({tarballPath: '/tmp/a.tgz', distTag: 'latest'}));
  await rec(label + '/poll', () => agg.npm.observePublishedCandidate({packageName: 'example'}));
}
const stagingRows = [];
const availInput = {repository: 'psvensson/lagrange', artifactProof: {outcome: 'proven', receipt}};
const runTool = () => JSON.stringify({
  artifacts: [{name: receipt.execution.summary.bundle.artifactName, expired: false}],
});
const both = {inspectMetadata: () => ({ok: true}), downloadBundle: () => { throw Error('dl'); }};
for (const variant of ['ambient-empty-options', 'explicit-only', 'unmarked']) {
  if (variant === 'ambient-empty-options') process.env.LAGRANGE_PROBE = '1';
  else delete process.env.LAGRANGE_PROBE;
  const env = variant === 'explicit-only' ? marked : {};
  const cases = [
    ['offline', {offline: true}],
    ['unproven', {artifactProof: {outcome: 'unproven'}}],
    ['inert-runner', {runTool}],
    ['inert-inspect-download', both],
  ];
  for (const [name, extra] of cases) {
    calls.length = 0;
    let outcome;
    try { outcome = verifyCandidateBundleAvailability({...availInput, ...extra, env}).outcome; }
    catch (e) { outcome = e.message; }
    stagingRows.push({variant, name, outcome, calls: [...calls]});
  }
}
process.stdout.write(JSON.stringify({directRows, stagingRows}));
`;
}

test('CP8 closes R27 gaps on bundle loader, publish adapter env forwarding, and availability staging', (t) => {
  const {bundleDir, sha, version} = createSyntheticBundleFixture(t);
  const child = spawnSync(
    process.execPath,
    ['--permission', '--allow-fs-read=*', '--input-type=module', '-e',
      buildCp8ActionBoundaryScript(REPO_ROOT_DIR, bundleDir, sha, version)],
    {encoding: 'utf8', env: {...process.env, LAGRANGE_PROBE: '0'}},
  );
  t.equal(child.status, 0, child.stderr || 'CP8 disposable boundary process exited cleanly');
  const {directRows, stagingRows} = JSON.parse(child.stdout);
  const byDirect = new Map(directRows.map((r) => [r.mode, r]));
  const liveTargets = [
    'loader', 'store', 'aggregate-store', 'aggregate-tags',
    'aggregate-npm', 'aggregate-docker', 'aggregate-github',
  ];
  for (const variant of ['ambient', 'ambient-empty-options', 'explicit-only', 'unmarked']) {
    const disk = byDirect.get(`${variant}/disk`);
    t.equal(disk.outcome, 'verified', `${variant}/disk stays usable`);
    t.same(disk.calls, [], `${variant}/disk makes zero live calls`);
  }
  for (const variant of ['ambient', 'ambient-empty-options', 'explicit-only']) {
    for (const target of liveTargets) {
      const row = byDirect.get(`${variant}/${target}`);
      t.same(row.calls, [], `${variant}/${target}: zero attempted actions`);
      t.match(row.outcome, /refused under LAGRANGE_PROBE=1/u, `${variant}/${target}: loud refusal`);
    }
  }
  const unmarkedExpected = [
    ['loader', ['spawnSync', 'docker', 'load']],
    ['store', ['spawnSync', 'docker', 'load']],
    ['aggregate-store', ['spawnSync', 'docker', 'load']],
    ['aggregate-tags', ['execFileSync', 'git', 'remote']],
    ['aggregate-npm', ['fetch', 'registry.npmjs.org']],
    ['aggregate-docker', ['fetch', 'auth.docker.io']],
    ['aggregate-github', ['spawnSync', 'gh', 'release']],
  ];
  for (const [target, expectedCall] of unmarkedExpected) {
    t.same(byDirect.get(`unmarked/${target}`).calls, [expectedCall],
      `unmarked/${target}: reaches real action recorder`);
  }
  for (const label of ['npm-strip-empty', 'npm-strip-zero', 'npm-strip-undef', 'npm-inner-mark']) {
    for (const op of ['read', 'publish', 'poll']) {
      const row = byDirect.get(`${label}/${op}`);
      t.same(row.calls, [], `${label}/${op}: zero attempted actions`);
      t.match(row.outcome, /refused under LAGRANGE_PROBE=1/u, `${label}/${op}: loud refusal`);
    }
  }

  const byStaging = new Map(stagingRows.map((r) => [`${r.variant}/${r.name}`, r]));
  for (const variant of ['ambient-empty-options', 'explicit-only', 'unmarked']) {
    t.equal(byStaging.get(`${variant}/offline`).outcome, BUNDLE_AVAILABILITY.OFFLINE_UNVERIFIED);
    t.same(byStaging.get(`${variant}/offline`).calls, []);
    t.equal(byStaging.get(`${variant}/unproven`).outcome, BUNDLE_AVAILABILITY.PROOF_MISSING);
    t.same(byStaging.get(`${variant}/unproven`).calls, []);
  }
  for (const variant of ['ambient-empty-options', 'explicit-only']) {
    for (const name of ['inert-runner', 'inert-inspect-download']) {
      const row = byStaging.get(`${variant}/${name}`);
      t.same(row.calls, [], `${variant}/${name}: refuses before mkdtempSync`);
      t.match(row.outcome, /refused under LAGRANGE_PROBE=1/u);
    }
  }
  for (const name of ['inert-runner', 'inert-inspect-download']) {
    t.same(byStaging.get(`unmarked/${name}`).calls, [['mkdtempSync']],
      `unmarked/${name}: reaches mkdtempSync`);
  }
  t.end();
});

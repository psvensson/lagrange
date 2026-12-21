/**
 * Release preflight: five facts, pure decisions, exact commands, and no
 * side effects beyond fetch/read operations. A missing durable proof receipt,
 * a dirty tree, a HEAD that is not origin/main, a disagreeing version literal,
 * a missing changelog section or an existing tag each block on their own.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from '../../src/test-helpers/tap.js';
import {OUTCOME as PROOF_OUTCOME, PROOF} from '../../scripts/proof-authority.js';
import {
  CHANNEL_OUTCOME, ORDERING_OUTCOME,
} from '../../scripts/release/channel-ordering.js';
import {
  BUNDLE_AVAILABILITY,
  CHECK,
  NPM_AVAILABILITY,
  defaultNpmVersionChecker,
  evaluateReleasePreflight,
  gatherReleaseFacts,
  parseArguments,
  queryNpmPublishedMetadata,
  renderPreflight,
  runReleasePreflight,
} from '../../scripts/release-preflight.js';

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

function availableNpm(overrides = {}) {
  return {
    outcome: NPM_AVAILABILITY.AVAILABLE,
    packageName: 'lagrange-server',
    observedName: 'lagrange-server',
    version: VERSION,
    existingCount: 1,
    versions: ['0.1.0'],
    distTags: {latest: '0.1.0'},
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

test('each fact blocks on its own', (t) => {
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
    npmAvailability: defaultNpmVersionChecker({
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
    npmAvailability: availableNpm({versions: ['0.3.0'], distTags: {latest: '0.3.0'}}),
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

test('gatherReleaseFacts reads git and asks the proof authority once', (t) => {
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
  const gathered = gatherReleaseFacts({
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
    offline: false,
  }]);
  t.equal(bundleCalls.length, 1);
  t.equal(bundleCalls[0].expectedSha, HEAD);
  t.equal(bundleCalls[0].expectedVersion, VERSION);
  const lines = [];
  const run = runReleasePreflight({
    root, git, proofResolver, npmVersionChecker, bundleAvailabilityChecker,
    sourceVersions: {cli: VERSION, entrypoint: VERSION},
    log: (line) => lines.push(line),
  });
  t.equal(run.exitCode, 1, 'the dirty status line blocks');
  t.match(lines.join('\n'), /FAIL clean_release_content/);
  const asJson = [];
  runReleasePreflight({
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
  fs.rmSync(root, {recursive: true, force: true});
  t.end();
});

test('CP5 pre-tag status reads npm name in one query and never infers identity from request', (t) => {
  const cases = [
    {
      label: 'canonical array response',
      payload: {'name': 'lagrange-server', 'versions': ['0.1.0'], 'dist-tags': {latest: '0.1.0'}},
      expectReady: true, expectCmds: 2, expectName: 'lagrange-server', expectFailing: [],
    },
    {
      label: 'canonical single-version string response',
      payload: {'name': 'lagrange-server', 'versions': '0.1.0', 'dist-tags': {latest: '0.1.0'}},
      expectReady: true, expectCmds: 2, expectName: 'lagrange-server', expectFailing: [],
    },
    {
      label: 'missing name in response',
      payload: {'versions': ['0.1.0'], 'dist-tags': {latest: '0.1.0'}},
      expectReady: false, expectCmds: 0, expectName: undefined,
      expectFailing: [CHECK.VERSION_ORDERING],
      expectCode: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      label: 'explicit null name in response',
      payload: {'name': null, 'versions': ['0.1.0'], 'dist-tags': {latest: '0.1.0'}},
      expectReady: false, expectCmds: 0, expectName: null,
      expectFailing: [CHECK.VERSION_ORDERING],
      expectCode: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
    },
    {
      label: 'foreign name in response',
      payload: {'name': 'unrelated', 'versions': ['0.1.0'], 'dist-tags': {latest: '0.1.0'}},
      expectReady: false, expectCmds: 0, expectName: 'unrelated',
      expectFailing: [CHECK.VERSION_ORDERING],
      expectCode: CHANNEL_OUTCOME.OCCUPIED_FOREIGN,
    },
  ];

  for (const row of cases) {
    const calls = [];
    const runNpmView = (pkg) => {
      calls.push(pkg);
      return JSON.stringify(row.payload);
    };
    const npmAvailability = defaultNpmVersionChecker({
      packageName: 'lagrange-server', version: VERSION, runNpmView,
    });
    t.same(calls, ['lagrange-server'], `${row.label}: exactly one npm view query`);
    t.equal(npmAvailability.observedName, row.expectName, `${row.label}: observedName`);
    t.equal(npmAvailability.npmMeta.name, row.expectName, `${row.label}: npmMeta.name`);
    t.same(npmAvailability.versions, ['0.1.0'], `${row.label}: normalized versions`);
    const evaluated = evaluateReleasePreflight(facts({npmAvailability}));
    t.equal(evaluated.ok, row.expectReady, `${row.label}: ready`);
    t.equal(evaluated.commands.length, row.expectCmds, `${row.label}: commands count`);
    t.same(failing(evaluated), row.expectFailing, `${row.label}: failing checks`);
    if (row.expectCode) {
      const ord = evaluated.checks.find((c) => c.id === CHECK.VERSION_ORDERING);
      t.equal(ord.code, row.expectCode, `${row.label}: ordering code`);
    }
  }

  // Malformed non-object JSON and non-string-list versions payloads fail closed in preflight.
  const badPayloads = [
    ['json-null', 'null'],
    ['json-array', '[]'],
    ['json-string', '"lagrange-server"'],
    ['json-number', '123'],
    ['versions-empty-object', JSON.stringify({
      'name': 'lagrange-server', 'versions': {}, 'dist-tags': {},
    })],
    ['versions-object-map-with-candidate', JSON.stringify({
      'name': 'lagrange-server', 'versions': {'0.1.0': {}, [VERSION]: {}},
      'dist-tags': {latest: '0.1.0'},
    })],
    ['versions-null', JSON.stringify({
      'name': 'lagrange-server', 'versions': null, 'dist-tags': {latest: '0.1.0'},
    })],
    ['versions-false', JSON.stringify({
      'name': 'lagrange-server', 'versions': false, 'dist-tags': {latest: '0.1.0'},
    })],
    ['versions-empty-string', JSON.stringify({
      'name': 'lagrange-server', 'versions': '', 'dist-tags': {latest: '0.1.0'},
    })],
    ['versions-array-with-null', JSON.stringify({
      'name': 'lagrange-server', 'versions': [null], 'dist-tags': {latest: '0.1.0'},
    })],
    ['versions-array-with-empty-string', JSON.stringify({
      'name': 'lagrange-server', 'versions': [''], 'dist-tags': {latest: '0.1.0'},
    })],
  ];
  for (const [label, badJson] of badPayloads) {
    t.throws(
      () => queryNpmPublishedMetadata('lagrange-server', {runNpmView: () => badJson}),
      /malformed metadata payload/u,
      `${label}: queryNpmPublishedMetadata throws`,
    );
    const badAvail = defaultNpmVersionChecker({
      packageName: 'lagrange-server', version: VERSION, runNpmView: () => badJson,
    });
    t.equal(badAvail.outcome, NPM_AVAILABILITY.UNAVAILABLE, `${label}: outcome unavailable`);
    const evaluated = evaluateReleasePreflight(facts({npmAvailability: badAvail}));
    t.equal(evaluated.ok, false, `${label}: blocked`);
    t.equal(evaluated.commands.length, 0, `${label}: zero commands`);
    t.same(
      failing(evaluated), [CHECK.NPM_VERSION_AVAILABLE, CHECK.VERSION_ORDERING],
      `${label}: fails both availability and ordering`,
    );
  }

  // Raw npmAvailability without npmMeta never passes object-shaped versions as a valid versionsMap.
  const rawObjectVersions = evaluateReleasePreflight(facts({
    npmAvailability: {
      outcome: NPM_AVAILABILITY.AVAILABLE,
      packageName: 'lagrange-server',
      observedName: 'lagrange-server',
      version: VERSION,
      versions: {},
      distTags: {},
    },
  }));
  t.equal(rawObjectVersions.ok, false);
  t.equal(rawObjectVersions.commands.length, 0);
  t.same(failing(rawObjectVersions), [CHECK.VERSION_ORDERING]);

  // Raw npmAvailability without observedName/npmMeta never infers identity from packageName.
  const withoutObserved = evaluateReleasePreflight(facts({
    npmAvailability: {
      outcome: NPM_AVAILABILITY.AVAILABLE,
      packageName: 'lagrange-server',
      version: VERSION,
      versions: ['0.1.0'],
      distTags: {latest: '0.1.0'},
    },
  }));
  t.equal(withoutObserved.ok, false);
  t.equal(withoutObserved.commands.length, 0);
  t.same(failing(withoutObserved), [CHECK.VERSION_ORDERING]);

  // Offline mode never invokes runNpmView and stays unverified/blocked.
  let offlineCalls = 0;
  const offlineAvail = defaultNpmVersionChecker({
    packageName: 'lagrange-server', version: VERSION, offline: true,
    runNpmView: () => {
      offlineCalls += 1;
      return '{}';
    },
  });
  t.equal(offlineCalls, 0);
  t.equal(offlineAvail.outcome, NPM_AVAILABILITY.OFFLINE_UNVERIFIED);
  const offlineEval = evaluateReleasePreflight(facts({npmAvailability: offlineAvail}));
  t.equal(offlineEval.ok, false);
  t.equal(offlineEval.commands.length, 0);
  t.end();
});

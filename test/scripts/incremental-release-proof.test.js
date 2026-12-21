// Contract tests and adversarial falsifiers for lawful incremental
// release-full-v1 composition (scripts/incremental-release-proof.js,
// scripts/proof-authority.js, scripts/run-release-proof.js).
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';

import {
  INCREMENTAL_ANCESTOR_LIMIT,
  findNearestProvenCorpusAncestor,
  planIncrementalReleaseProof,
} from '../../scripts/incremental-release-proof.js';
import {
  OUTCOME,
  PROOF,
  RESOLUTION,
  buildReceipt,
  buildTagBody,
  identityRef,
  proofRef,
  recordProof,
  resolveProof,
} from '../../scripts/proof-authority.js';
import {computeReleaseProofIdentity} from '../../scripts/release-proof-identity.js';
import {
  RELEASE_PROOF_MODE,
  buildStepEnv,
  resolveReleaseProofPlan,
} from '../../scripts/run-release-proof.js';
import {
  EXECUTION_SECTIONS_ENV,
  buildExecutionReport,
} from '../../scripts/test-execution-report.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  IMPORT_GRAPH_PATH,
  IMPORT_GRAPH_SEAL_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {
  PROOF_MODE,
  PUSH_FULL_CORPUS_ENV,
  RANGE_SOURCE,
} from '../../scripts/checks/change-selection-constants.js';
import {decidePushProof} from '../../scripts/checks/push-gate-change-proof.js';
import {planChangeProof, planTestPaths} from '../../scripts/select-change-tests.js';
import {
  passingResult, validReleaseCommands, writeTinyReleaseTailManifest,
  writeValidReleaseTailArtifacts,
} from './execution-report-fixture.js';
import {
  RELEASE_MODE_FULL, RELEASE_MODE_INCREMENTAL,
} from '../../scripts/release-proof-obligations.js';

const RECORDED_AT = '2026-12-03T18:00:00.000Z';
const NOW = Date.parse(RECORDED_AT);
const UTF8 = 'utf8';
const VERSION_BASE = '0.4.2';
const VERSION_NEXT = '0.4.3';
const RETRY_ENV = 'LAGRANGE_RETRY_FAILED_ONCE';

const SPINE_TEST = 'test/scripts/spine.test.js';
const RAFT_TEST = 'test/raft/sample.test.js';
const QUERY_TESTS = Object.freeze([
  'test/query/q1.test.js',
  'test/query/q2.test.js',
  'test/query/q3.test.js',
]);
const PARTITION_TEST = 'test/partition/p1.test.js';
const ALL_FIXTURE_TESTS = Object.freeze([
  SPINE_TEST,
  RAFT_TEST,
  ...QUERY_TESTS,
  PARTITION_TEST,
]);

const SUBSYSTEM_CLASSES = Object.freeze({
  [SPINE_TEST]: 'test-infrastructure',
  [RAFT_TEST]: 'storage-raft',
  [QUERY_TESTS[0]]: 'query-sql',
  [QUERY_TESTS[1]]: 'query-sql',
  [QUERY_TESTS[2]]: 'query-sql',
  [PARTITION_TEST]: 'storage-partition',
});

const tempRoots = [];
process.on('exit', () => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

function git(cwd, ...args) {
  return execGit(args, {cwd, encoding: UTF8, env: gitProcessEnvironment()}).trim();
}

function writeFile(root, relativePath, content) {
  const absolute = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(absolute), {recursive: true});
  fs.writeFileSync(absolute, content, UTF8);
}

function writeVersionAuthorities(root, version, depVersion = VERSION_BASE) {
  const pkg = {
    name: 'lagrange-server',
    version,
    dependencies: {'@bytecodealliance/jco-transpile': depVersion},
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
        dependencies: {'@bytecodealliance/jco-transpile': depVersion},
      },
      'node_modules/@bytecodealliance/jco-transpile': {
        version: depVersion,
        resolved: `https://registry.npmjs.org/@bytecodealliance/jco-transpile/-/jco-transpile-${depVersion}.tgz`,
      },
    },
  };
  writeFile(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  writeFile(root, 'package-lock.json', `${JSON.stringify(lockfile, null, 2)}\n`);
  writeFile(root, 'charts/lagrange-node/Chart.yaml',
    `apiVersion: v2\nname: lagrange-node\nversion: ${version}\nappVersion: "${version}"\n`);
  writeFile(root, 'src/cli/cli-constants.js',
    `const CLI_VERSION = '${version}';\nexport {CLI_VERSION};\n`);
  writeFile(root, 'src/constants/entrypoint.js',
    `const ENTRYPOINT_VERSION = '${version}';\nexport {ENTRYPOINT_VERSION};\n`);
  writeFile(root, 'CHANGELOG.md', `## [${version}]\n\nnotes\n`);
}

function writeFixtureMetadata(root) {
  writeFile(root, 'test/shards/subsystem-classes.json', `${JSON.stringify({
    schemaVersion: 1,
    classes: SUBSYSTEM_CLASSES,
    observations: {},
  }, null, 2)}\n`);
  writeFile(root, 'test/shards/safety-spine.json', `${JSON.stringify({
    tests: [SPINE_TEST],
  }, null, 2)}\n`);
  writeFile(root, 'test/shards/impact-contracts.json', `${JSON.stringify({
    contracts: {},
    coupledPairs: {},
  }, null, 2)}\n`);
  writeFile(root, 'test/shards/convergence-probes.txt', '');
  const seal = {
    importGraphSchemaVersion: 1,
    sourceDigest: 'a'.repeat(64),
    producerInputDigest: 'b'.repeat(64),
    resolverStateDigest: 'c'.repeat(64),
    snapshotDigest: 'd'.repeat(64),
  };
  writeFile(root, IMPORT_GRAPH_SEAL_PATH, `${JSON.stringify(seal, null, 2)}\n`);
  writeFile(root, IMPORT_GRAPH_PATH, `${JSON.stringify({
    schemaVersion: 1,
    sourceDigest: seal.sourceDigest,
    producerInputDigest: seal.producerInputDigest,
    resolverStateDigest: seal.resolverStateDigest,
    snapshotDigest: seal.snapshotDigest,
    importers: {},
  }, null, 2)}\n`);
}

function commitAll(source, message) {
  git(source, 'add', '-A');
  git(source, 'commit', '--quiet', '-m', message);
  return git(source, 'rev-parse', 'HEAD');
}

function defaultRunsForFiles(sha, tree, files) {
  return [{
    runId: 'run-1',
    complete: true,
    checkout: {head: sha, tree, clean: true},
    argv: [...files],
    planned: [...files],
    results: files.map((file) => passingResult(file)),
    exitStatus: 0,
  }];
}

function reportForFiles(source, sha, files, options = {}) {
  const tree = git(source, 'rev-parse', `${sha}^{tree}`);
  const reusedProofs = options.reusedProofs ?? [];
  const planned = options.plannedOverride ?? [...files];
  const tail = options.includeTail === false ? null :
    writeValidReleaseTailArtifacts(source, {sha, tree});
  const baseRuns = options.runsOverride ?? defaultRunsForFiles(sha, tree, files);
  const mode = reusedProofs.length > 0 ? RELEASE_MODE_INCREMENTAL : RELEASE_MODE_FULL;
  return buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: options.identity ?? null},
    producer: {kind: 'test-fixture', id: 'incremental-run'},
    commands: validReleaseCommands({mode, tailChildren: tail?.children ?? null}),
    planned,
    reusedProofs,
    runs: [...baseRuns, ...(tail?.tailRuns ?? [])],
  });
}

const RELATIVE_REMOTE_URL = '../remote.git';

let fixtureTemplate = null;

function createIncrementalFixtureTemplate() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inc-release-proof-template-'));
  const source = path.join(root, 'source');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(source);
  git(source, 'init', '--quiet');
  git(source, 'config', 'maintenance.auto', 'false');
  git(source, 'config', 'gc.auto', '0');
  git(source, 'config', 'user.name', 'Incremental Fixture');
  git(source, 'config', 'user.email', 'inc@example.invalid');
  writeFile(source, '.gitignore', 'test-output\n');
  writeVersionAuthorities(source, VERSION_BASE);
  writeFile(source, 'src/raft/sample.js', 'export const raftValue = 1;\n');
  writeFile(source, 'src/partition/sample.js', 'export const partitionValue = 1;\n');
  writeFile(source, 'src/query/sample.js', 'export const queryValue = 1;\n');
  writeFile(source, 'Dockerfile', 'FROM node:22\n');
  writeFile(source, 'scripts/test-execution-report.js', '// fixture placeholder\n');
  for (const testFile of ALL_FIXTURE_TESTS) {
    writeFile(source, testFile, '// fixture test\n');
  }
  writeFixtureMetadata(source);
  writeTinyReleaseTailManifest(source);
  const baseSha = commitAll(source, 'base');
  git(root, 'init', '--bare', '--quiet', remote);
  git(source, 'remote', 'add', 'origin', RELATIVE_REMOTE_URL);
  git(source, 'push', '--quiet', 'origin', 'HEAD:main');
  const baseCorpus = recordProof({
    proofId: PROOF.CORPUS_FULL,
    sha: baseSha,
    cwd: source,
    report: reportForFiles(source, baseSha, ALL_FIXTURE_TESTS, {includeTail: false}),
    completedAt: RECORDED_AT,
    now: NOW,
    producer: {kind: 'test-fixture', id: 'base-corpus'},
  });
  assert.equal(baseCorpus.outcome, OUTCOME.PROVEN);
  const sourceHead = git(source, 'rev-parse', 'HEAD');
  const sourceStatus = git(source, 'status', '--porcelain');
  const remoteRefs = git(remote, 'for-each-ref', '--format=%(refname) %(objectname)');
  return {root, source, remote, baseSha, baseCorpus, sourceHead, sourceStatus, remoteRefs};
}

before(() => {
  fixtureTemplate = createIncrementalFixtureTemplate();
});

after(() => {
  if (!fixtureTemplate) return;
  try {
    assert.equal(
      git(fixtureTemplate.source, 'rev-parse', 'HEAD'),
      fixtureTemplate.sourceHead,
      'incremental fixture template HEAD must stay immutable across tests',
    );
    assert.equal(
      git(fixtureTemplate.source, 'status', '--porcelain'),
      fixtureTemplate.sourceStatus,
      'incremental fixture template working tree must stay immutable across tests',
    );
    assert.equal(
      git(fixtureTemplate.remote, 'for-each-ref', '--format=%(refname) %(objectname)'),
      fixtureTemplate.remoteRefs,
      'incremental fixture template bare remote refs must stay immutable across tests',
    );
  } finally {
    fs.rmSync(fixtureTemplate.root, {recursive: true, force: true});
    fixtureTemplate = null;
  }
});

function createIncrementalFixture() {
  assert.ok(fixtureTemplate, 'incremental fixture template must be initialized in before()');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inc-release-proof-'));
  tempRoots.push(root);
  fs.cpSync(fixtureTemplate.root, root, {recursive: true, verbatimSymlinks: true});
  return {
    root,
    source: path.join(root, 'source'),
    remote: path.join(root, 'remote.git'),
    baseSha: fixtureTemplate.baseSha,
    baseCorpus: structuredClone(fixtureTemplate.baseCorpus),
  };
}

function commitBoundedPartitionChange(source) {
  writeFile(source, 'src/partition/sample.js', 'export const partitionValue = 2;\n');
  const subjectSha = commitAll(source, 'bounded partition fix');
  git(source, 'push', '--quiet', 'origin', 'HEAD:main');
  return subjectSha;
}

function identityOf(source) {
  const id = computeReleaseProofIdentity(source);
  return {algorithm: id.algorithm, digest: id.digest};
}

function plantTag(source, proofId, sha, receipt, {publishIdentity = false} = {}) {
  const objectSha = execGit(['mktag'], {
    cwd: source,
    encoding: UTF8,
    env: gitProcessEnvironment(),
    input: buildTagBody({proofId, sha, receipt, now: NOW}),
  }).trim();
  git(source, 'update-ref', 'refs/tmp/planted', objectSha);
  git(source, 'push', '--quiet', 'origin', `refs/tmp/planted:${proofRef(proofId, sha)}`);
  if (publishIdentity && receipt?.identity?.digest) {
    git(source, 'push', '--quiet', 'origin',
      `refs/tmp/planted:${identityRef(proofId, receipt.identity.digest)}`);
  }
  git(source, 'update-ref', '-d', 'refs/tmp/planted');
  return objectSha;
}

function remoteRef(source, proofId, sha) {
  return git(source, 'ls-remote', '--refs', 'origin', proofRef(proofId, sha));
}

function assertRecordRefused({source, sha, report, proofId = PROOF.RELEASE_FULL, code}) {
  assert.throws(() => recordProof({
    proofId, sha, cwd: source, report, completedAt: RECORDED_AT, now: NOW,
    producer: {kind: 'test-fixture', id: 'recorder'},
  }), (error) => {
    const codes = (error.problems || []).map((entry) => entry.code);
    assert.ok(codes.includes(code), `expected ${code} in ${JSON.stringify(codes)}: ${error.message}`);
    return true;
  });
  assert.equal(remoteRef(source, proofId, sha), '', 'refused record must not write remote ref');
}

function buildManualIncrementalReceipt({
  proofId = PROOF.RELEASE_FULL,
  sha,
  identity,
  reusedProofs,
  summaryOverrides = {},
}) {
  return buildReceipt({
    proofId,
    sha,
    completedAt: RECORDED_AT,
    producer: {kind: 'test-fixture', id: 'planted'},
    ...(identity ? {identity} : {}),
    execution: {
      reportDigest: createHash('sha256').update(`${proofId}:${sha}`).digest('hex'),
      producer: {kind: 'test-fixture', id: 'planted-runner'},
      summary: {
        planned: 2,
        executed: 2,
        assertions: 6,
        runs: 1,
        commands: [{label: 'incremental-affected-tests', exitStatus: 0}],
        reusedProofs,
        passedOnRetry: 0,
        ...summaryOverrides,
      },
    },
  });
}

test('incremental release proof records, verifies with import graph, verifies in bare CI without import graph, and supports identity reuse', () => {
  const {root, source, remote, baseSha, baseCorpus} = createIncrementalFixture();
  const subjectSha = commitBoundedPartitionChange(source);
  const plan = planIncrementalReleaseProof({baseSha, subjectSha, cwd: source});
  assert.equal(plan.admitted, true, JSON.stringify(plan));
  assert.equal(plan.mode, PROOF_MODE.CHANGE_PROOF);
  assert.deepEqual(plan.files, [PARTITION_TEST, SPINE_TEST],
    'bounded partition change selects only storage-partition + safety spine, not unaffected query/raft tests');

  const cited = {
    proofId: PROOF.CORPUS_FULL,
    objectSha: baseCorpus.objectSha,
    baseSha,
    affectedCount: plan.files.length,
  };
  const report = reportForFiles(source, subjectSha, plan.files, {
    identity: identityOf(source),
    reusedProofs: [cited],
  });
  const recorded = recordProof({
    proofId: PROOF.RELEASE_FULL,
    sha: subjectSha,
    cwd: source,
    report,
    completedAt: RECORDED_AT,
    now: NOW,
    producer: {kind: 'test-fixture', id: 'incremental-release'},
  });
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  assert.equal(recorded.resolution, RESOLUTION.EXACT_SHA);
  assert.deepEqual(recorded.receipt.execution.summary.reusedProofs, [cited]);

  // Verify with import graph present.
  const checkedWithGraph = resolveProof({
    proofId: PROOF.RELEASE_FULL, sha: subjectSha, cwd: source,
  });
  assert.equal(checkedWithGraph.outcome, OUTCOME.PROVEN, checkedWithGraph.because);

  // Verify in bare CI clone WITHOUT import-graph (pre-npm ci release.yml).
  const bareCi = path.join(root, 'bare-ci');
  git(root, 'clone', '--quiet', remote, bareCi);
  git(bareCi, 'checkout', '--quiet', subjectSha);
  assert.equal(fs.existsSync(path.join(bareCi, IMPORT_GRAPH_PATH)), false,
    'bare CI checkout has no generated import graph');
  const checkedBareCi = resolveProof({
    proofId: PROOF.RELEASE_FULL, sha: subjectSha, cwd: bareCi,
  });
  assert.equal(checkedBareCi.outcome, OUTCOME.PROVEN, checkedBareCi.because);

  // Verify exact-SHA check also succeeds from a dirty working tree (reads committed objects only).
  writeFile(bareCi, 'src/partition/sample.js', 'export const partitionValue = 999;\n');
  const checkedDirty = resolveProof({
    proofId: PROOF.RELEASE_FULL, sha: subjectSha, cwd: bareCi,
  });
  assert.equal(checkedDirty.outcome, OUTCOME.PROVEN, checkedDirty.because);

  // Verify pure version bump on top of incremental release proof reuses via content identity.
  writeVersionAuthorities(source, VERSION_NEXT, VERSION_BASE);
  const versionBumpSha = commitAll(source, 'bump 0.4.2 -> 0.4.3');
  git(source, 'push', '--quiet', 'origin', 'HEAD:main');
  const identityResolved = resolveProof({
    proofId: PROOF.RELEASE_FULL, sha: versionBumpSha, cwd: source,
  });
  assert.equal(identityResolved.outcome, OUTCOME.PROVEN, identityResolved.because);
  assert.equal(identityResolved.resolution, RESOLUTION.RELEASE_CONTENT_IDENTITY);
  assert.equal(identityResolved.provenBy, subjectSha);
});

test('falsifiers at record time: invalid contract, baseSha, ancestor, objectSha, affectedCount, omitted files, retries, and mixed citations are refused', () => {
  const {source, baseSha, baseCorpus} = createIncrementalFixture();
  // Create a sibling commit not in subjectSha's ancestry.
  git(source, 'checkout', '--quiet', '-b', 'sibling', baseSha);
  writeFile(source, 'src/query/sample.js', 'export const queryValue = 99;\n');
  const siblingSha = commitAll(source, 'sibling branch');
  const siblingCorpus = recordProof({
    proofId: PROOF.CORPUS_FULL, sha: siblingSha, cwd: source,
    report: reportForFiles(source, siblingSha, ALL_FIXTURE_TESTS, {includeTail: false}),
    completedAt: RECORDED_AT, now: NOW,
  });
  git(source, 'checkout', '--quiet', 'main');

  const subjectSha = commitBoundedPartitionChange(source);
  const plan = planIncrementalReleaseProof({baseSha, subjectSha, cwd: source});
  const validCited = {
    proofId: PROOF.CORPUS_FULL,
    objectSha: baseCorpus.objectSha,
    baseSha,
    affectedCount: plan.files.length,
  };
  const id = identityOf(source);

  // 1. corpus-full-v1 stays strict exact-SHA (never incremental).
  assertRecordRefused({
    source, sha: subjectSha, proofId: PROOF.CORPUS_FULL,
    report: reportForFiles(source, subjectSha, plan.files, {reusedProofs: [validCited]}),
    code: 'execution-report-reused-proof-not-citable',
  });

  // 2. Malformed / whitespace-padded / empty / self / non-ancestor baseSha.
  for (const badBase of [
    'not-a-sha', '', null, ` ${baseSha}`, `${baseSha}\n`, ` ${subjectSha}`, subjectSha, siblingSha,
  ]) {
    const objectSha = badBase === siblingSha ? siblingCorpus.objectSha : baseCorpus.objectSha;
    assertRecordRefused({
      source, sha: subjectSha,
      report: reportForFiles(source, subjectSha, plan.files, {
        identity: id,
        reusedProofs: [{...validCited, baseSha: badBase, objectSha}],
      }),
      code: 'execution-report-reused-proof-unproven',
    });
  }

  // 3. Wrong ancestor objectSha.
  assertRecordRefused({
    source, sha: subjectSha,
    report: reportForFiles(source, subjectSha, plan.files, {
      identity: id,
      reusedProofs: [{...validCited, objectSha: 'f'.repeat(40)}],
    }),
    code: 'execution-report-reused-proof-unproven',
  });

  // 4. Invalid or mismatched affectedCount.
  for (const badCount of [0, -1, 1.5, '2', undefined, plan.files.length - 1, plan.files.length + 1]) {
    assertRecordRefused({
      source, sha: subjectSha,
      report: reportForFiles(source, subjectSha, plan.files, {
        identity: id,
        reusedProofs: [{...validCited, affectedCount: badCount}],
      }),
      code: 'execution-report-reused-proof-unproven',
    });
  }

  // 5. Omitting one affected file from planned / runs fails closed.
  assertRecordRefused({
    source, sha: subjectSha,
    report: reportForFiles(source, subjectSha, [SPINE_TEST], {
      identity: id,
      reusedProofs: [validCited],
    }),
    code: 'execution-report-planned-file-not-executed',
  });

  // 6. Affected file failing on retry fails closed, while a file passing on retry mints a qualified receipt.
  const tree = git(source, 'rev-parse', `${subjectSha}^{tree}`);
  assertRecordRefused({
    source, sha: subjectSha,
    report: reportForFiles(source, subjectSha, plan.files, {
      identity: id,
      reusedProofs: [validCited],
      runsOverride: [{
        runId: 'run-retry-fail',
        complete: true,
        checkout: {head: subjectSha, tree, clean: true},
        argv: [...plan.files],
        planned: [...plan.files],
        results: [
          passingResult(SPINE_TEST),
          {
            file: PARTITION_TEST,
            ok: false,
            assertions: 0,
            attempts: [
              {attempt: 1, ok: false, assertions: 0, reasons: ['failed']},
              {attempt: 2, ok: false, assertions: 0, reasons: ['failed again']},
            ],
          },
        ],
        exitStatus: 0,
      }],
    }),
    code: 'execution-report-planned-file-failed',
  });
  const qualifiedRelease = recordProof({
    proofId: PROOF.RELEASE_FULL,
    sha: subjectSha,
    report: reportForFiles(source, subjectSha, plan.files, {
      identity: id,
      reusedProofs: [validCited],
      runsOverride: [{
        runId: 'run-retry-pass',
        complete: true,
        checkout: {head: subjectSha, tree, clean: true},
        argv: [...plan.files],
        planned: [...plan.files],
        results: [
          passingResult(SPINE_TEST),
          {
            file: PARTITION_TEST,
            ok: true,
            assertions: 2,
            attempts: [
              {attempt: 1, ok: false, assertions: 0, failureClass: 'infrastructure_interruption',
                reasons: ['ended by SIGTERM']},
              {attempt: 2, ok: true, assertions: 2, reasons: []},
            ],
          },
        ],
        exitStatus: 0,
      }],
    }),
    cwd: source,
    completedAt: RECORDED_AT,
    now: NOW,
  });
  assert.equal(qualifiedRelease.outcome, OUTCOME.PROVEN, qualifiedRelease.because);
  assert.equal(qualifiedRelease.receipt.outcome, 'passed-qualified');
  assert.equal(qualifiedRelease.receipt.execution.summary.passedOnRetry, 1);
  assert.equal(qualifiedRelease.receipt.execution.qualification.length, 1);
  // Remove the qualified release refs so subsequent falsifiers test fresh recording.
  git(source, 'push', '--quiet', 'origin',
    `:refs/lagrange-proofs/${PROOF.RELEASE_FULL}/${subjectSha}`);
  git(source, 'push', '--quiet', 'origin',
    `:refs/lagrange-proofs/${PROOF.RELEASE_FULL}/identity/${id.digest}`);

  // 7. Zero-assertion affected file fails closed.
  assertRecordRefused({
    source, sha: subjectSha,
    report: reportForFiles(source, subjectSha, plan.files, {
      identity: id,
      reusedProofs: [validCited],
      runsOverride: [{
        runId: 'run-zero',
        complete: true,
        checkout: {head: subjectSha, tree, clean: true},
        argv: [...plan.files],
        planned: [...plan.files],
        results: [passingResult(SPINE_TEST), passingResult(PARTITION_TEST, 0)],
        exitStatus: 0,
      }],
    }),
    code: 'execution-report-zero-assertion-pass',
  });

  // 8. Mixing multiple citations fails closed.
  assertRecordRefused({
    source, sha: subjectSha,
    report: reportForFiles(source, subjectSha, plan.files, {
      identity: id,
      reusedProofs: [validCited, {proofId: PROOF.CORPUS_FULL, objectSha: baseCorpus.objectSha}],
    }),
    code: 'execution-report-reused-proof-unproven',
  });
});

test('falsifiers at record time: proof-machinery rules, release surface, dependency changes, and >50% cone are refused', () => {
  const cases = [
    ['Dockerfile release surface', (source) => {
      writeFile(source, 'Dockerfile', 'FROM node:22-alpine\n');
    }],
    ['vendor/raft-rs-wasm release prefix', (source) => {
      writeFile(source, 'vendor/raft-rs-wasm/pkg.js', 'export const v = 1;\n');
    }],
    ['proof-machinery rule (test-execution-report.js)', (source) => {
      writeFile(source, 'scripts/test-execution-report.js', '// changed runner owner\n');
    }],
    ['package.json dependencies change', (source) => {
      writeVersionAuthorities(source, VERSION_BASE, VERSION_NEXT);
    }],
    ['package-lock.json dependency graph change', (source) => {
      const lock = JSON.parse(fs.readFileSync(path.join(source, 'package-lock.json'), UTF8));
      lock.packages['node_modules/@bytecodealliance/jco-transpile'].version = VERSION_NEXT;
      writeFile(source, 'package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
    }],
    ['cone above 50% of classified corpus (query-sql 3 + spine 1 = 4/6)', (source) => {
      writeFile(source, 'src/query/sample.js', 'export const queryValue = 2;\n');
    }],
    ['test support helper under test/', (source) => {
      writeFile(source, 'test/scripts/support-helper.js', 'export const helper = 1;\n');
    }],
    ['test support helper under src/test-helpers/', (source) => {
      writeFile(source, 'src/test-helpers/shared-helper.js', 'export const helper = 2;\n');
    }],
    ['unknown source owner', (source) => {
      writeFile(source, 'mystery/unowned.js', 'export const mystery = 1;\n');
    }],
    ['unclassified test file', (source) => {
      writeFile(source, 'test/raft/unclassified.test.js', '// unclassified\n');
    }],
  ];

  for (const [label, mutate] of cases) {
    const {source, baseSha, baseCorpus} = createIncrementalFixture();
    mutate(source);
    const subjectSha = commitAll(source, label);
    const plan = planIncrementalReleaseProof({baseSha, subjectSha, cwd: source});
    assert.equal(plan.admitted, false, `${label} must not be admitted`);
    assert.equal(plan.mode, PROOF_MODE.FULL_CORPUS, `${label} must require full-corpus`);
    assertRecordRefused({
      source, sha: subjectSha,
      report: reportForFiles(source, subjectSha, [SPINE_TEST], {
        identity: identityOf(source),
        reusedProofs: [{
          proofId: PROOF.CORPUS_FULL,
          objectSha: baseCorpus.objectSha,
          baseSha,
          affectedCount: 1,
        }],
      }),
      code: 'execution-report-reused-proof-unproven',
    });
  }
});

test('falsifiers at check time: tampered receipts fail closed both with import-graph and in bare CI without import-graph', () => {
  // 1. Tampered summary counts (executed < affectedCount, planned < affectedCount, runs === 0).
  for (const [label, summaryOverrides] of [
    ['executed < affectedCount', {planned: 2, executed: 1}],
    ['planned < affectedCount', {planned: 1, executed: 2}],
    ['zero assertions', {assertions: 0}],
    ['zero runs', {runs: 0}],
  ]) {
    const {source, baseSha, baseCorpus} = createIncrementalFixture();
    const subjectSha = commitBoundedPartitionChange(source);
    const receipt = buildManualIncrementalReceipt({
      sha: subjectSha,
      identity: identityOf(source),
      reusedProofs: [{
        proofId: PROOF.CORPUS_FULL, objectSha: baseCorpus.objectSha, baseSha, affectedCount: 2,
      }],
      summaryOverrides,
    });
    plantTag(source, PROOF.RELEASE_FULL, subjectSha, receipt);
    const resolved = resolveProof({proofId: PROOF.RELEASE_FULL, sha: subjectSha, cwd: source});
    assert.equal(resolved.outcome, OUTCOME.UNAVAILABLE, `${label} must fail closed at check`);
  }

  // 2. Tampered affectedCount (1 != actual planned 2) caught when import-graph is present.
  {
    const {source, baseSha, baseCorpus} = createIncrementalFixture();
    const subjectSha = commitBoundedPartitionChange(source);
    const receipt = buildManualIncrementalReceipt({
      sha: subjectSha,
      identity: identityOf(source),
      reusedProofs: [{
        proofId: PROOF.CORPUS_FULL, objectSha: baseCorpus.objectSha, baseSha, affectedCount: 1,
      }],
      summaryOverrides: {planned: 1, executed: 1},
    });
    plantTag(source, PROOF.RELEASE_FULL, subjectSha, receipt);
    const resolved = resolveProof({proofId: PROOF.RELEASE_FULL, sha: subjectSha, cwd: source});
    assert.equal(resolved.outcome, OUTCOME.UNAVAILABLE,
      'tampered affectedCount must fail closed when import-graph is present');
    assert.match(resolved.because, /affectedCount 1 != planned 2/u);
  }

  // 3. Zero-fallback check falsifiers across ALL THREE non-full-local environments:
  //    (a) bare CI clone (NO import-graph.json),
  //    (b) RELEASE_CONTENT_IDENTITY reuse (HEAD !== subjectSha),
  //    (c) dirty working tree on subjectSha.
  const forgedCases = [
    ['understated affectedCount: 1', (source) => {
      writeFile(source, 'src/partition/sample.js', 'export const partitionValue = 2;\n');
    }, 1, /affectedCount 1 != planned 2/u],
    ['consensus-safety rule (vendor/raft-rs-wasm/sample.wasm)', (source) => {
      writeFile(source, 'vendor/raft-rs-wasm/sample.wasm', 'wasm-bytes-v2\n');
    }, 2, /requires full-corpus/u],
    ['cone above 50% FULL_CORPUS_SHARE', (source) => {
      writeFile(source, 'src/query/sample.js', 'export const queryValue = 2;\n');
    }, 1, /requires full-corpus/u],
    ['UNKNOWN_SCOPE unowned source file', (source) => {
      writeFile(source, 'mystery/unowned.js', 'export const mystery = 1;\n');
    }, 1, /requires full-corpus/u],
    ['unclassified test file', (source) => {
      writeFile(source, 'test/raft/unclassified.test.js', '// unclassified\n');
    }, 1, /requires full-corpus/u],
    ['changed test-support helper (isTestSupportPath)', (source) => {
      writeFile(source, 'test/scripts/support-helper.js', 'export const helper = 1;\n');
    }, 1, /requires full-corpus/u],
    ['Dockerfile release surface', (source) => {
      writeFile(source, 'Dockerfile', 'FROM node:22-slim\n');
    }, 2, /requires full-corpus/u],
    ['trigger-rule file (test-execution-report.js)', (source) => {
      writeFile(source, 'scripts/test-execution-report.js', '// tampered\n');
    }, 2, /requires full-corpus/u],
    ['package.json dependencies change', (source) => {
      writeVersionAuthorities(source, VERSION_BASE, VERSION_NEXT);
    }, 2, /requires full-corpus/u],
  ];

  for (const [label, mutate, forgedCount, expectedPattern] of forgedCases) {
    const {root, source, remote, baseSha, baseCorpus} = createIncrementalFixture();
    mutate(source);
    const subjectSha = commitAll(source, label);
    git(source, 'push', '--quiet', 'origin', 'HEAD:main');
    const subjectIdentity = identityOf(source);
    const receipt = buildManualIncrementalReceipt({
      sha: subjectSha,
      identity: subjectIdentity,
      reusedProofs: [{
        proofId: PROOF.CORPUS_FULL,
        objectSha: baseCorpus.objectSha,
        baseSha,
        affectedCount: forgedCount,
      }],
      summaryOverrides: {planned: forgedCount, executed: forgedCount},
    });
    plantTag(source, PROOF.RELEASE_FULL, subjectSha, receipt, {publishIdentity: true});

    // (a) Bare CI checkout (no IMPORT_GRAPH_PATH): must refuse!
    const bareCi = path.join(root, 'bare-ci-forged');
    git(root, 'clone', '--quiet', remote, bareCi);
    git(bareCi, 'checkout', '--quiet', subjectSha);
    assert.equal(fs.existsSync(path.join(bareCi, IMPORT_GRAPH_PATH)), false);
    const bareResult = resolveProof({proofId: PROOF.RELEASE_FULL, sha: subjectSha, cwd: bareCi});
    assert.equal(bareResult.outcome, OUTCOME.UNAVAILABLE, `${label} must fail in bare CI`);
    assert.match(bareResult.because, expectedPattern, `${label} bare CI reason`);

    // (b) Dirty working tree on subjectSha: must refuse!
    writeFile(bareCi, 'src/partition/sample.js', 'export const partitionValue = 999;\n');
    const dirtyResult = resolveProof({proofId: PROOF.RELEASE_FULL, sha: subjectSha, cwd: bareCi});
    assert.equal(dirtyResult.outcome, OUTCOME.UNAVAILABLE, `${label} must fail on dirty tree`);
    assert.match(dirtyResult.because, expectedPattern, `${label} dirty tree reason`);

    // (c) Identity reuse from version-bumped HEAD !== subjectSha: must refuse!
    writeVersionAuthorities(source, VERSION_NEXT,
      label.includes('dependencies') ? VERSION_NEXT : VERSION_BASE);
    const bumpSha = commitAll(source, `bump over ${label}`);
    git(source, 'push', '--quiet', 'origin', 'HEAD:main');
    const identityResult = resolveProof({
      proofId: PROOF.RELEASE_FULL, sha: bumpSha, cwd: source,
    });
    assert.equal(identityResult.outcome, OUTCOME.UNAVAILABLE,
      `${label} must fail under identity reuse`);
    assert.match(identityResult.because, expectedPattern, `${label} identity reuse reason`);
  }

  // 4. Whitespace-padded baseSha in a planted tag fails closed as invalid baseSha.
  {
    const {source, baseSha, baseCorpus} = createIncrementalFixture();
    const subjectSha = commitBoundedPartitionChange(source);
    const receipt = buildManualIncrementalReceipt({
      sha: subjectSha,
      identity: identityOf(source),
      reusedProofs: [{
        proofId: PROOF.CORPUS_FULL,
        objectSha: baseCorpus.objectSha,
        baseSha: ` ${baseSha}`,
        affectedCount: 2,
      }],
    });
    plantTag(source, PROOF.RELEASE_FULL, subjectSha, receipt);
    const resolved = resolveProof({proofId: PROOF.RELEASE_FULL, sha: subjectSha, cwd: source});
    assert.equal(resolved.outcome, OUTCOME.UNAVAILABLE);
    assert.match(resolved.because, /full 40-char commit SHA/u);
  }

  // 5. Planted corpus-full-v1 tag citing baseSha fails closed at check time.
  {
    const {source, baseSha, baseCorpus} = createIncrementalFixture();
    const subjectSha = commitBoundedPartitionChange(source);
    const receipt = buildManualIncrementalReceipt({
      proofId: PROOF.CORPUS_FULL,
      sha: subjectSha,
      identity: null,
      reusedProofs: [{
        proofId: PROOF.CORPUS_FULL, objectSha: baseCorpus.objectSha, baseSha, affectedCount: 2,
      }],
    });
    plantTag(source, PROOF.CORPUS_FULL, subjectSha, receipt);
    const resolved = resolveProof({proofId: PROOF.CORPUS_FULL, sha: subjectSha, cwd: source});
    assert.equal(resolved.outcome, OUTCOME.UNAVAILABLE);
  }
});

test('findNearestProvenCorpusAncestor walks up to 25 first-parent ancestors and skips HEAD', () => {
  const {source, baseSha, baseCorpus} = createIncrementalFixture();
  // 2 commits above baseSha: nearest proven ancestor is baseSha.
  writeFile(source, 'src/raft/sample.js', 'export const raftValue = 2;\n');
  const midSha = commitAll(source, 'mid');
  writeFile(source, 'src/raft/sample.js', 'export const raftValue = 3;\n');
  const headSha = commitAll(source, 'head');

  const found = findNearestProvenCorpusAncestor({
    headSha, remote: 'origin', cwd: source, resolveProof, proofRef,
    corpusProofId: PROOF.CORPUS_FULL,
    provenOutcome: OUTCOME.PROVEN,
    exactResolution: RESOLUTION.EXACT_SHA,
  });
  assert.ok(found);
  assert.equal(found.baseSha, baseSha);
  assert.equal(found.proof.objectSha, baseCorpus.objectSha);

  // Record corpus proof on midSha: now midSha wins as nearest ancestor.
  const midCorpus = recordProof({
    proofId: PROOF.CORPUS_FULL, sha: midSha, cwd: source,
    report: reportForFiles(source, midSha, ALL_FIXTURE_TESTS),
    completedAt: RECORDED_AT, now: NOW,
  });
  const nearer = findNearestProvenCorpusAncestor({
    headSha, remote: 'origin', cwd: source, resolveProof, proofRef,
    corpusProofId: PROOF.CORPUS_FULL,
    provenOutcome: OUTCOME.PROVEN,
    exactResolution: RESOLUTION.EXACT_SHA,
  });
  assert.equal(nearer.baseSha, midSha);
  assert.equal(nearer.proof.objectSha, midCorpus.objectSha);

  // Ancestor beyond 25 commits is never selected.
  for (let index = 0; index < INCREMENTAL_ANCESTOR_LIMIT + 1; index += 1) {
    writeFile(source, 'src/raft/sample.js', `export const raftValue = ${10 + index};\n`);
    commitAll(source, `step-${index}`);
  }
  const farHead = git(source, 'rev-parse', 'HEAD');
  const none = findNearestProvenCorpusAncestor({
    headSha: farHead, remote: 'origin', cwd: source, resolveProof, proofRef,
    corpusProofId: PROOF.CORPUS_FULL,
    provenOutcome: OUTCOME.PROVEN,
    exactResolution: RESOLUTION.EXACT_SHA,
  });
  assert.equal(none, null, 'ancestors beyond max-count=25 must not be admitted');
});

test('run-release-proof selects incremental mode, disables retries, and falls through to full corpus when refused', () => {
  const {source, baseSha, baseCorpus} = createIncrementalFixture();
  const subjectSha = commitBoundedPartitionChange(source);

  const incrementalPlan = resolveReleaseProofPlan({
    headSha: subjectSha,
    remote: 'origin',
    cwd: source,
    env: {},
    corpusFiles: () => [...ALL_FIXTURE_TESTS],
  });
  assert.equal(incrementalPlan.mode, RELEASE_PROOF_MODE.INCREMENTAL_CORPUS);
  assert.equal(incrementalPlan.baseSha, baseSha);
  assert.deepEqual(incrementalPlan.planned, [PARTITION_TEST, SPINE_TEST]);
  assert.deepEqual(incrementalPlan.reusedProofs, [{
    proofId: PROOF.CORPUS_FULL,
    objectSha: baseCorpus.objectSha,
    baseSha,
    affectedCount: 2,
  }]);
  assert.deepEqual(
    incrementalPlan.steps.map((step) => step.label),
    [
      'complete-ci-static-proof',
      'complete-ci-model-contracts',
      'incremental-affected-tests',
      'complete-ci-chart-endpoint-sync',
      'release-hardening-tail',
    ],
  );
  const incrementalStep = incrementalPlan.steps[2];
  assert.deepEqual(incrementalStep.args, [
    'scripts/run-classified-test-files.js', '--stdin',
  ]);
  assert.equal(incrementalStep.input, `${PARTITION_TEST}\n${SPINE_TEST}\n`);

  // buildStepEnv enables bounded single-retry (LAGRANGE_RETRY_FAILED_ONCE=1) under ADMIT_QUALIFIED.
  const stepEnv = buildStepEnv({[RETRY_ENV]: '0'}, '/tmp/sections.ndjson');
  assert.equal(stepEnv[RETRY_ENV], '1');
  assert.equal(stepEnv[EXECUTION_SECTIONS_ENV], '/tmp/sections.ndjson');

  // Operator force flag overrides incremental mode to full corpus.
  const forcedFull = resolveReleaseProofPlan({
    headSha: subjectSha,
    remote: 'origin',
    cwd: source,
    env: {[PUSH_FULL_CORPUS_ENV]: '1'},
    corpusFiles: () => [...ALL_FIXTURE_TESTS],
  });
  assert.equal(forcedFull.mode, RELEASE_PROOF_MODE.FULL_CORPUS);
  assert.deepEqual(forcedFull.reusedProofs, []);

  // Dockerfile change forces full corpus.
  writeFile(source, 'Dockerfile', 'FROM node:22-bookworm\n');
  const dockerSha = commitAll(source, 'docker change');
  const dockerPlan = resolveReleaseProofPlan({
    headSha: dockerSha,
    remote: 'origin',
    cwd: source,
    env: {},
    corpusFiles: () => [...ALL_FIXTURE_TESTS],
  });
  assert.equal(dockerPlan.mode, RELEASE_PROOF_MODE.FULL_CORPUS);
  assert.equal(dockerPlan.baseSha, baseSha);
  assert.ok(dockerPlan.incrementalReasons.length > 0);
  assert.deepEqual(dockerPlan.planned, [...ALL_FIXTURE_TESTS]);
  assert.deepEqual(dockerPlan.reusedProofs, []);
});

test('planIncrementalReleaseProof matches planChangeProof + decidePushProof on clean committed range', () => {
  const {source, baseSha} = createIncrementalFixture();
  const subjectSha = commitBoundedPartitionChange(source);
  const inc = planIncrementalReleaseProof({baseSha, subjectSha, cwd: source});
  const pushPlan = planChangeProof({base: baseSha, head: subjectSha, planRoot: source});
  const pushDecision = decidePushProof({
    plan: pushPlan,
    corpusSize: Object.keys(SUBSYSTEM_CLASSES).length,
    rangeSource: RANGE_SOURCE.ENVIRONMENT,
    env: {},
  });
  assert.equal(inc.mode, pushDecision.mode);
  assert.deepEqual(inc.files, planTestPaths(pushPlan));
});

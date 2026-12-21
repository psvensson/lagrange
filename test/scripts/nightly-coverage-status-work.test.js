import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

import {nightlyCheckRoster} from '../../scripts/checks/nightly-static-models.js';
import {
  NIGHTLY_ADMISSIONS_DIRECTORY, freezeNightlyAdmission,
} from '../../scripts/nightly-lab-admission.js';
import {closeNightlyObservation} from '../../scripts/nightly-lab-observation.js';
import {runNightlyCatchUpCli} from '../../scripts/lab/nightly-catchup.js';
import {PROOF, buildReceipt, buildTagBody} from '../../scripts/proof-authority.js';
import {RELEASE_PROOF_IDENTITY_ALGORITHM} from '../../scripts/release-proof-identity.js';
import {
  CONTROLLER_STATE, inspectNightlyControllerAccess, parseNightlyCatchUpArgs,
  parseNightlyCoverageStatusArgs,
} from '../../scripts/solve/nightly-controller-access.js';
import {
  NIGHTLY_CITATION_STATUS, NIGHTLY_DELIVERY_DISPOSITION, NIGHTLY_DISPOSITION,
  NIGHTLY_FRESHNESS_STATE, NIGHTLY_OUTSTANDING_CHANGES_REASON, NIGHTLY_PHASE_DISPOSITION,
  NIGHTLY_PROOF_SOURCE,
} from '../../scripts/solve/nightly-coverage-constants.js';
import {
  buildNightlyActionSummary, formatNightlyActionSummary,
} from '../../scripts/solve/nightly-coverage-guidance.js';
import {
  formatNightlyCoverageStatus, readNightlyCoverageStatus, runNightlyCoverageStatusCli,
} from '../../scripts/solve/nightly-coverage-status.js';
import {buildNightlySummary} from '../../scripts/solve/nightly-coverage-summary.js';
import {
  summarizeOutstandingChanges, summarizeProofFreshness,
} from '../../scripts/solve/nightly-proof-freshness.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = new Date('2026-12-18T07:00:00.000Z');
const QUALIFIED_SHA = 'a'.repeat(40);
const CLEAN_SHA = 'b'.repeat(40);
const FIRST_ADMISSION_SHA = 'c'.repeat(40);
const SECOND_ADMISSION_SHA = 'd'.repeat(40);
const QUALIFIED_TAG = 'e'.repeat(40);
const CLEAN_TAG = 'f'.repeat(40);
const DOC_PATH = 'docs/development/home-lab.md';

function createAdmissions(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-coverage-status-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const approval = path.join(root, 'approval');
  const admissionDirectory = path.join(root, 'admissions');
  const observationsDirectory = path.join(root, 'observations');
  const custodyDirectory = path.join(root, 'custody');
  fs.mkdirSync(admissionDirectory, {mode: 0o700});
  fs.mkdirSync(observationsDirectory, {mode: 0o700});
  fs.mkdirSync(custodyDirectory, {mode: 0o700});
  const uid = process.getuid();
  return {
    admissionDirectory,
    observationsDirectory,
    custodyDirectory,
    uid,
    admit(date, sha) {
      fs.writeFileSync(approval, `${sha}\n`, {mode: 0o600});
      return freezeNightlyAdmission({
        directory: admissionDirectory, approval, ownerUid: uid, approvalUid: uid,
        mainSha: () => sha, now: () => new Date(`${date}T00:00:00.000Z`),
      });
    },
  };
}

const TEST_IDENTITY_DIGEST = '1'.repeat(64);
const TEST_REPORT_DIGEST = '2'.repeat(64);

function validV1Receipt({proofId = PROOF.CORPUS_FULL, sha, completedAt, retryFiles = []}) {
  const qualification = retryFiles.map((file) => ({
    file,
    attempts: [
      {attempt: 1, ok: false, assertions: 1, reasons: ['transient retry']},
      {attempt: 2, ok: true, assertions: 1, reasons: []},
    ],
  }));
  const execution = {
    reportDigest: TEST_REPORT_DIGEST,
    producer: {kind: 'local-corpus', id: 'fixture-run'},
    summary: {
      planned: 1, executed: 1, assertions: 10, runs: 1,
      commands: [{label: 'local-corpus', exitStatus: 0}],
      reusedProofs: [], passedOnRetry: qualification.length,
    },
    ...(qualification.length > 0 ? {qualification} : {}),
  };
  const identity = proofId === PROOF.RELEASE_FULL ?
    {algorithm: RELEASE_PROOF_IDENTITY_ALGORITHM, digest: TEST_IDENTITY_DIGEST} : null;
  return buildReceipt({proofId, sha, completedAt, identity, execution});
}

function receiptTag(sha, completedAt, retryFiles = []) {
  const proofId = PROOF.CORPUS_FULL;
  const receipt = validV1Receipt({proofId, sha, completedAt, retryFiles});
  return {
    refName: `refs/lagrange-proofs/${proofId}/${sha}`,
    body: buildTagBody({proofId, sha, receipt}),
  };
}

function recordingGit() {
  const tags = new Map([[QUALIFIED_TAG, receiptTag(
    QUALIFIED_SHA, '2026-12-17T01:00:00.000Z', ['test/unit/retry.test.js'],
  )]]);
  const calls = [];
  const unavailableHeads = new Set();
  const ok = (stdout) => ({status: 0, stdout});
  return {
    tags, calls, unavailableHeads,
    git(args, {cwd}) {
      assert.equal(cwd, REPO_ROOT);
      calls.push(args);
      switch (args[0]) {
      case 'for-each-ref':
        return ok([...tags.entries()].map(([oid, entry]) => `${entry.refName}\t${oid}\ttag`)
          .join('\n'));
      case 'cat-file':
        return args[1] === '-t' ? ok('tag\n') : ok(tags.get(args[2]).body);
      case 'ls-tree':
        return ok('');
      case 'diff':
        return unavailableHeads.has(args.at(-1)) ? {status: 128, stdout: ''} : ok(`${DOC_PATH}\n`);
      case 'log': {
        const head = args.at(-1).split('..').at(-1);
        return ok(`\x1e${head}\t2026-12-17T10:00:00Z\tmanual update\n${DOC_PATH}\n`);
      }
      default:
        assert.fail(`unexpected Git query ${args.join(' ')}`);
      }
    },
  };
}

function assertNightlyReportsMatchStandalone(report, options) {
  for (const actual of report.nights) {
    assert.deepEqual(actual, buildNightlySummary({...options, date: actual.date}));
  }
}

test('nightly status reuses one proof read and identical ranges across distinct admissions', (t) => {
  const {admissionDirectory, observationsDirectory, custodyDirectory, admit} = createAdmissions(t);
  const {git, calls, tags, unavailableHeads} = recordingGit();
  const options = {
    now: NOW, lookbackNights: 4, admissionDirectory, observationsDirectory, custodyDirectory,
    repoRoot: REPO_ROOT, readGitProofs: true, git,
  };
  admit('2026-12-15', FIRST_ADMISSION_SHA);
  admit('2026-12-16', FIRST_ADMISSION_SHA);
  admit('2026-12-17', SECOND_ADMISSION_SHA);
  const report = readNightlyCoverageStatus(options);
  assert.deepEqual(
    calls.map(([cmd]) => cmd),
    ['for-each-ref', 'cat-file', 'ls-tree', 'diff', 'log', 'diff', 'log'],
  );
  assert.equal(report.outstandingChanges.reason,
    NIGHTLY_OUTSTANDING_CHANGES_REASON.MISSING_BASE_PROOF);
  assert.equal(report.outstandingChanges.baseProofSha, null);
  assert.equal(report.nights[0].outstandingChanges.baseProofSha, QUALIFIED_SHA);
  assert.equal(report.nights[2].outstandingChanges.headSha, SECOND_ADMISSION_SHA);
  assert.equal(report.nights[3].disposition, NIGHTLY_DISPOSITION.MISSED_ADMISSION);
  assertNightlyReportsMatchStandalone(report, options);

  calls.length = 0;
  tags.set(CLEAN_TAG, receiptTag(CLEAN_SHA, '2026-12-18T01:00:00.000Z'));
  admit('2026-12-18', SECOND_ADMISSION_SHA);
  unavailableHeads.add(SECOND_ADMISSION_SHA);
  const refreshed = readNightlyCoverageStatus(options);
  assert.deepEqual(calls.map(([cmd]) => cmd),
    ['for-each-ref', 'cat-file', 'ls-tree', 'cat-file', 'ls-tree', 'diff', 'log', 'diff']);
  assert.equal(refreshed.outstandingChanges.reason,
    NIGHTLY_OUTSTANDING_CHANGES_REASON.MISSING_HEAD_SHA);
  assert.equal(refreshed.nights[0].outstandingChanges.baseProofSha, CLEAN_SHA);
  assert.equal(refreshed.nights[3].sha, SECOND_ADMISSION_SHA);
  assert.equal(refreshed.nights[3].outstandingChanges.reason,
    NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_UNAVAILABLE);
  assertNightlyReportsMatchStandalone(refreshed, options);
});

test('nightly status shares identical clean header and explicit-head nightly ranges', (t) => {
  const {admissionDirectory, observationsDirectory, custodyDirectory, admit} = createAdmissions(t);
  const {git, calls, tags} = recordingGit();
  tags.set(CLEAN_TAG, receiptTag(CLEAN_SHA, '2026-12-16T01:00:00.000Z'));
  admit('2026-12-17', SECOND_ADMISSION_SHA);
  const options = {
    now: NOW, lookbackNights: 2, admissionDirectory, observationsDirectory, custodyDirectory,
    repoRoot: REPO_ROOT, readGitProofs: true, headSha: FIRST_ADMISSION_SHA, git,
  };
  const report = readNightlyCoverageStatus(options);
  assert.deepEqual(
    calls.map(([cmd]) => cmd),
    ['for-each-ref', 'cat-file', 'ls-tree', 'cat-file', 'ls-tree', 'diff', 'log'],
  );
  assert.deepEqual(calls[5], ['diff', '--name-only', '--no-renames', CLEAN_SHA, FIRST_ADMISSION_SHA]);
  assert.equal(report.proofFreshness.lastQualifiedProofSha, QUALIFIED_SHA);
  assert.equal(report.nights[0].sha, SECOND_ADMISSION_SHA);
  assert.deepEqual(report.outstandingChanges, report.nights[0].outstandingChanges);
  assert.deepEqual(report.outstandingChanges, report.nights[1].outstandingChanges);
  assertNightlyReportsMatchStandalone(report, options);
});

function makeNightFixture(date, disposition, extra = {}) {
  const missed = disposition === NIGHTLY_DISPOSITION.MISSED_ADMISSION;
  const unobserved = missed || disposition === NIGHTLY_DISPOSITION.IN_PROGRESS;
  return {
    schema: 'nightly-lab-summary/1',
    date,
    sha: missed ? null : CLEAN_SHA,
    admittedAt: missed ? null : `${date}T00:05:00.000Z`,
    observedAt: unobserved ? null : `${date}T00:40:00.000Z`,
    disposition,
    executionDisposition: extra.executionDisposition ?? disposition,
    lastCleanProofAgeHours: 4,
    lastQualifiedProofAgeHours: 4,
    proofFreshness: {
      lastCleanProofAgeHours: 4,
      lastCleanProofStatus: NIGHTLY_FRESHNESS_STATE.KNOWN,
      lastCleanProofSha: CLEAN_SHA,
      lastCleanProofAt: '2026-12-18T03:00:00.000Z',
      lastQualifiedProofAgeHours: 4,
      lastQualifiedProofStatus: NIGHTLY_FRESHNESS_STATE.KNOWN,
      lastQualifiedProofSha: CLEAN_SHA,
      lastQualifiedProofAt: '2026-12-18T03:00:00.000Z',
      staleCleanProof: false,
      staleQualifiedProof: false,
      citationStatus: NIGHTLY_CITATION_STATUS.VERIFIED,
      incompleteCitations: [],
    },
    outstandingChanges: {
      state: NIGHTLY_FRESHNESS_STATE.KNOWN,
      reason: null,
      behavioralPathCount: 0,
      hasBehavioralChanges: false,
    },
    deferredWitnesses: {
      convergenceProbes: [],
      coupledPairs: [],
      registryProblems: [],
      outstandingProbeCount: 0,
      outstandingCoupledPairCount: 0,
      outstandingCount: 0,
    },
    phases: extra.phases ?? {
      corpus: {
        disposition: NIGHTLY_PHASE_DISPOSITION.PASSED, reason: 'validated-corpus-execution',
      },
      static: {
        disposition: NIGHTLY_PHASE_DISPOSITION.PASSED, reason: 'validated-static-evidence',
      },
      models: {
        disposition: NIGHTLY_PHASE_DISPOSITION.PASSED, reason: 'validated-model-evidence',
      },
      physical: {
        disposition: NIGHTLY_PHASE_DISPOSITION.PASSED, reason: 'validated-physical-evidence',
      },
    },
    convergenceProbes: {probes: []},
    firstFailures: extra.firstFailures ?? [],
    cleanup: {disposition: NIGHTLY_PHASE_DISPOSITION.PASSED, reason: 'resources-released'},
    delivery: extra.delivery ?? {
      disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERED,
      retryable: false,
      failureReason: null,
    },
  };
}

function makeReportFixture(overrides = {}) {
  const nights = overrides.nights ?? [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.VERIFIED)];
  return {
    schema: 'nightly-coverage-status/1',
    evaluatedAt: '2026-12-18T07:00:00.000Z',
    stockholmToday: '2026-12-18',
    windowOpen: false,
    expectedDates: nights.map((night) => night.date),
    nights,
    missedAdmissions: nights.filter((n) => n.disposition === NIGHTLY_DISPOSITION.MISSED_ADMISSION)
      .map((n) => n.date),
    unavailableStaffNights: nights
      .filter((n) => n.disposition === NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF)
      .map((n) => n.date),
    failedExecutionNights: nights
      .filter((n) => n.disposition === NIGHTLY_DISPOSITION.FAILED_EXECUTION)
      .map((n) => n.date),
    deliveryFailureNights: nights
      .filter((n) => n.delivery.disposition === NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE)
      .map((n) => n.date),
    completeNights: nights
      .filter((n) => n.disposition === NIGHTLY_DISPOSITION.VERIFIED ||
        n.disposition === NIGHTLY_DISPOSITION.VALID_REUSE)
      .map((n) => n.date),
    lastCleanProofAgeHours: 4,
    lastQualifiedProofAgeHours: 4,
    staleCleanProof: false,
    staleQualifiedProof: false,
    proofFreshness: {
      lastCleanProofAgeHours: 4,
      lastCleanProofStatus: NIGHTLY_FRESHNESS_STATE.KNOWN,
      lastQualifiedProofStatus: NIGHTLY_FRESHNESS_STATE.KNOWN,
      citationStatus: NIGHTLY_CITATION_STATUS.VERIFIED,
      incompleteCitations: [],
    },
    outstandingChanges: {
      state: NIGHTLY_FRESHNESS_STATE.KNOWN,
      reason: null,
      hasBehavioralChanges: false,
      behavioralPathCount: 0,
    },
    deferredWitnesses: {
      convergenceProbes: [],
      coupledPairs: [],
      registryProblems: [],
      outstandingProbeCount: 0,
      outstandingCoupledPairCount: 0,
      outstandingCount: 0,
    },
    earlyWarning: false,
    earlyWarningReason: null,
    consecutiveUnverifiedNights: 0,
    consecutiveMissedAdmissionNights: 0,
    investigationRequired: false,
    investigationReason: null,
    investigationDates: [],
    catchUpEligible: false,
    ...overrides,
  };
}

test(
  'nightly human report leads with action summary distinguishing mixed states and catch-up',
  () => {
    const report = makeReportFixture({
      evaluatedAt: '2026-12-18T01:30:00.000Z',
      stockholmToday: '2026-12-18',
      windowOpen: true,
      catchUpEligible: true,
      investigationRequired: true,
      consecutiveUnverifiedNights: 3,
      nights: [
        makeNightFixture('2026-12-13', NIGHTLY_DISPOSITION.VERIFIED),
        makeNightFixture('2026-12-14', NIGHTLY_DISPOSITION.VALID_REUSE),
        makeNightFixture('2026-12-15', NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF, {
          phases: {
            corpus: {disposition: NIGHTLY_PHASE_DISPOSITION.PASSED, reason: 'ok'},
            static: {disposition: NIGHTLY_PHASE_DISPOSITION.PASSED, reason: 'ok'},
            models: {disposition: NIGHTLY_PHASE_DISPOSITION.PASSED, reason: 'ok'},
            physical: {
              disposition: NIGHTLY_PHASE_DISPOSITION.OUTSTANDING,
              reason: 'insufficient-independent-hosts',
              unstaffed: true,
            },
          },
        }),
        makeNightFixture('2026-12-16', NIGHTLY_DISPOSITION.FAILED_EXECUTION, {
          firstFailures: [{
            phase: 'corpus',
            identity: 'test/raft/quorum.test.js',
            failureClass: 'assertion-failure',
          }],
        }),
        makeNightFixture('2026-12-17', NIGHTLY_DISPOSITION.DELIVERY_FAILURE, {
          executionDisposition: NIGHTLY_DISPOSITION.VERIFIED,
          delivery: {
            disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
            retryable: true,
            failureReason: 'status-delivery-unconfirmed',
          },
        }),
        makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.MISSED_ADMISSION, {
          delivery: {
            disposition: NIGHTLY_DELIVERY_DISPOSITION.NOT_APPLICABLE,
            retryable: false,
            failureReason: null,
          },
        }),
      ],
    });
    const summary = buildNightlyActionSummary(report);
    assert.equal(summary.status, 'attention-required');
    assert.equal(summary.window, 'open');
    assert.equal(summary.catchUp, 'eligible');
    assert.equal(summary.canSuggestCatchUp, true);
    assert.deepEqual(summary.states, {
      verified: 1,
      validReuse: 1,
      missedAdmission: 1,
      unavailableStaff: 1,
      failedExecution: 1,
      deliveryFailure: 1,
      incompleteOrUnknown: 0,
    });

    const rendered = formatNightlyCoverageStatus(report);
    const summaryIndex = rendered.indexOf('Nightly action summary:');
    const coverageIndex = rendered.indexOf('Nightly coverage as of ');
    assert.equal(summaryIndex, 0);
    assert.ok(coverageIndex > summaryIndex);
    assert.match(rendered, /states: verified=1, valid-reuse=1, missed-admission=1, unavailable-staff=1, failed-execution=1, delivery-failure=1, incomplete-or-unknown=0/u);
    assert.match(rendered, /\[failed-execution\].*2026-12-16 corpus:test\/raft\/quorum\.test\.js\(assertion-failure\)/u);
    assert.match(rendered, /\[delivery-failure\] Retry delivery only for 2026-12-17 without re-executing phases/u);
    assert.match(rendered, /\[unavailable-staff\] Resolve unstaffed roles for 2026-12-15/u);
    assert.match(rendered, /\[missed-admission\].*bounded catch-up is eligible for 2026-12-18 only.*reviewed-main-sha.*direct catch-up CLI execution remains parked/u);
    assert.doesNotMatch(rendered, /nightly-catchup\.js/u);
    assert.match(rendered, /missedAdmissions: 2026-12-18/u);
    assert.match(rendered, /failedExecution: 2026-12-16/u);
    assert.match(rendered, /deliveryFailure: 2026-12-17/u);
  });

test(
  'nightly human report refuses unsafe catch-up when blocked, closed, invalid, or unknown',
  () => {
    const closedWindowReport = makeReportFixture({
      windowOpen: false,
      catchUpEligible: false,
      investigationRequired: true,
      consecutiveUnverifiedNights: 2,
      nights: [
        makeNightFixture('2026-12-17', NIGHTLY_DISPOSITION.MISSED_ADMISSION),
        makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.MISSED_ADMISSION),
      ],
    });
    const closedSummary = buildNightlyActionSummary(closedWindowReport);
    assert.equal(closedSummary.catchUp, 'ineligible');
    assert.equal(closedSummary.canSuggestCatchUp, false);
    const closedText = formatNightlyActionSummary(closedWindowReport);
    assert.match(closedText, /blockers: window-closed/u);
    assert.match(closedText, /\[window-closed\] Do not run catch-up now/u);
    assert.doesNotMatch(closedText, /nightly-catchup\.js/u);

    const registryBlockedReport = makeReportFixture({
      windowOpen: true,
      catchUpEligible: true,
      deferredWitnesses: {
        convergenceProbes: [],
        coupledPairs: [],
        registryProblems: ['unclassified test file: test/scripts/new-check.test.js'],
        outstandingProbeCount: 0,
        outstandingCoupledPairCount: 0,
        outstandingCount: 0,
      },
      nights: [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.MISSED_ADMISSION)],
    });
    const blockedSummary = buildNightlyActionSummary(registryBlockedReport);
    assert.equal(blockedSummary.catchUp, 'blocked-by-registry');
    assert.equal(blockedSummary.canSuggestCatchUp, false);
    const blockedText = formatNightlyActionSummary(registryBlockedReport);
    assert.match(blockedText, /blockers: registry-problems \(1\): unclassified test file/u);
    assert.match(blockedText, /\[registry-blocker\] Clear shard registry problem\(s\) first/u);
    assert.doesNotMatch(blockedText, /nightly-catchup\.js/u);

    const contradictoryWindowReport = makeReportFixture({
      windowOpen: false,
      catchUpEligible: true,
      nights: [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.MISSED_ADMISSION)],
    });
    assert.equal(buildNightlyActionSummary(contradictoryWindowReport).canSuggestCatchUp, false);
    const contradictoryText = formatNightlyActionSummary(contradictoryWindowReport);
    assert.doesNotMatch(contradictoryText, /nightly-catchup\.js/u);

    const invalidCustodyReport = makeReportFixture({
      nights: [
        makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.DELIVERY_FAILURE, {
          delivery: {
            disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
            retryable: false,
            failureReason: 'invalid-delivery-state',
          },
        }),
      ],
    });
    const invalidCustodyText = formatNightlyActionSummary(invalidCustodyReport);
    assert.match(invalidCustodyText, /non-retryable-delivery: 2026-12-18\(invalid-delivery-state\)/u);
    assert.match(invalidCustodyText, /Inspect invalid custody\/delivery state for 2026-12-18/u);
    assert.doesNotMatch(invalidCustodyText, /Retry delivery only/u);

    const inProgressReport = makeReportFixture({
      windowOpen: true,
      catchUpEligible: false,
      deferredWitnesses: {
        convergenceProbes: [],
        coupledPairs: [],
        registryProblems: [],
        outstandingProbeCount: 3,
        outstandingCoupledPairCount: 0,
        outstandingCount: 3,
      },
      nights: [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.IN_PROGRESS)],
    });
    const inProgressSummary = buildNightlyActionSummary(inProgressReport);
    assert.equal(inProgressSummary.status, 'in-progress');
    assert.equal(inProgressSummary.states.incompleteOrUnknown, 1);
    assert.equal(inProgressSummary.canSuggestCatchUp, false);
    const inProgressText = formatNightlyActionSummary(inProgressReport);
    assert.match(inProgressText, /\[in-progress\] Wait for active run/u);

    const unknownReport = makeReportFixture({
      earlyWarning: true,
      earlyWarningReason: 'unknown-change-or-proof-history',
      proofFreshness: {
        lastCleanProofAgeHours: null,
        lastCleanProofStatus: NIGHTLY_FRESHNESS_STATE.UNKNOWN,
        lastQualifiedProofStatus: NIGHTLY_FRESHNESS_STATE.UNKNOWN,
        citationStatus: NIGHTLY_CITATION_STATUS.UNKNOWN,
        incompleteCitations: [],
      },
      outstandingChanges: {
        state: NIGHTLY_FRESHNESS_STATE.UNKNOWN,
        reason: NIGHTLY_OUTSTANDING_CHANGES_REASON.MISSING_BASE_PROOF,
        hasBehavioralChanges: null,
        behavioralPathCount: null,
      },
      nights: [makeNightFixture('2026-12-18', 'unexpected-state')],
    });
    const unknownSummary = buildNightlyActionSummary(unknownReport);
    assert.equal(unknownSummary.status, 'attention-required');
    assert.equal(unknownSummary.states.incompleteOrUnknown, 1);
    const unknownText = formatNightlyActionSummary(unknownReport);
    assert.match(unknownText, /unrecognizedDisposition=2026-12-18/u);
    assert.match(unknownText, /\[incomplete-or-unknown\].*do not assume green/u);
  });

test(
  'nightly human report renders green action summary separating verified and valid-reuse',
  () => {
    const verifiedOnly = makeReportFixture({
      nights: [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.VERIFIED)],
    });
    const verifiedSummary = buildNightlyActionSummary(verifiedOnly);
    assert.equal(verifiedSummary.status, 'green');
    assert.equal(verifiedSummary.catchUp, 'not-needed');
    assert.deepEqual(verifiedSummary.signals, []);
    assert.deepEqual(verifiedSummary.blockers, []);
    const verifiedText = formatNightlyCoverageStatus(verifiedOnly);
    assert.match(verifiedText, /^Nightly action summary: status=green \(Stockholm 2026-12-18, window=closed, catchUp=not-needed\)/u);
    assert.match(verifiedText, /\[green\] All expected nights are covered \(verified: 2026-12-18\); no immediate recovery action required\./u);

    const mixedGreen = makeReportFixture({
      nights: [
        makeNightFixture('2026-12-17', NIGHTLY_DISPOSITION.VERIFIED),
        makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.VALID_REUSE),
      ],
    });
    const mixedGreenSummary = buildNightlyActionSummary(mixedGreen);
    assert.equal(mixedGreenSummary.status, 'green');
    assert.equal(mixedGreenSummary.states.verified, 1);
    assert.equal(mixedGreenSummary.states.validReuse, 1);
    const mixedGreenText = formatNightlyActionSummary(mixedGreen);
    assert.match(mixedGreenText, /states: verified=1, valid-reuse=1, missed-admission=0/u);
    assert.match(mixedGreenText, /\[green\] All expected nights are covered \(verified: 2026-12-17; valid-reuse: 2026-12-18\)/u);

    const reuseOnly = makeReportFixture({
      nights: [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.VALID_REUSE)],
    });
    const reuseText = formatNightlyActionSummary(reuseOnly);
    assert.match(reuseText, /states: verified=0, valid-reuse=1,/u);
    assert.match(reuseText, /\[green\] All expected nights are covered \(valid-reuse: 2026-12-18\)/u);
  });

function totalStateCount(states) {
  return Object.values(states).reduce((sum, count) => sum + count, 0);
}

function writeObservedPhaseFiles(observationsDirectory, date, sha, phases) {
  const runDir = path.join(observationsDirectory, 'runs', date);
  fs.mkdirSync(runDir, {recursive: true, mode: 0o700});
  for (const phase of ['corpus', 'static', 'models', 'physical']) {
    const verdict = phases[phase];
    const row = {sha, verdict, cleanup: phases.cleanup, elapsedMs: 42};
    if (['static', 'models'].includes(phase) &&
        (verdict.outcome === 'complete' || verdict.outcome === 'failure')) {
      const roster = nightlyCheckRoster({phase, sha});
      const checks = roster.map((id, idx) => (verdict.outcome === 'failure' && idx === 0 ?
        {id, outcome: 'failure', reason: verdict.reason} :
        {id, outcome: 'complete',
          reason: `validated-${phase === 'models' ? 'model' : 'static'}-evidence`}));
      row.progress = {phase, sha, planned: roster.length, outstanding: 0, checks};
    }
    fs.writeFileSync(path.join(runDir, `${phase}-phase.json`), JSON.stringify(row), {mode: 0o600});
  }
  const file = 'test/unit/sample.test.js';
  const failed = phases.corpus.outcome === 'failure';
  const report = {
    candidate: {sha},
    planned: [file],
    runs: [{
      checkout: {head: sha},
      planned: [file],
      elapsedMs: 12,
      results: [{
        file,
        ok: !failed,
        attempts: [failed ? {
          attempt: 1, ok: false, failureClass: 'assertion-failure',
          firstFailureLine: 'AssertionError: sample failure', reasons: ['assertion'],
        } : {attempt: 1, ok: true}],
      }],
    }],
  };
  fs.writeFileSync(path.join(runDir, 'corpus-report.json'), JSON.stringify(report), {mode: 0o600});
}

test(
  'nightly action summary surfaces simultaneous execution/staffing and delivery failures without double-counting',
  (t) => {
    if (process.platform !== 'linux') return;
    const fx = createAdmissions(t);
    const basePhases = {
      corpus: {outcome: 'complete', reason: 'validated-corpus-execution'},
      static: {outcome: 'complete', reason: 'validated-static-evidence'},
      models: {outcome: 'complete', reason: 'validated-model-evidence'},
      physical: {outcome: 'complete', reason: 'validated-physical-evidence'},
      cleanup: {outcome: 'complete', reason: 'resources-released'},
    };
    // 2026-12-16: execution failure + retryable delivery failure (missing custody).
    const failPhases = {...basePhases, corpus: {outcome: 'failure', reason: 'observed-test-failure'}};
    const failAdmission = fx.admit('2026-12-16', CLEAN_SHA);
    closeNightlyObservation({
      directory: fx.observationsDirectory,
      admission: failAdmission,
      ownerUid: fx.uid,
      observedAt: '2026-12-16T00:30:00.000Z',
      phases: failPhases,
    });
    writeObservedPhaseFiles(fx.observationsDirectory, '2026-12-16', CLEAN_SHA, failPhases);
    // 2026-12-17: unavailable staff + non-retryable delivery failure (corrupt delivery state).
    const staffPhases = {
      ...basePhases,
      physical: {outcome: 'outstanding', reason: 'insufficient-independent-hosts'},
    };
    const staffAdmission = fx.admit('2026-12-17', CLEAN_SHA);
    closeNightlyObservation({
      directory: fx.observationsDirectory,
      admission: staffAdmission,
      ownerUid: fx.uid,
      observedAt: '2026-12-17T00:30:00.000Z',
      phases: staffPhases,
    });
    writeObservedPhaseFiles(fx.observationsDirectory, '2026-12-17', CLEAN_SHA, staffPhases);
    fs.writeFileSync(
      path.join(fx.custodyDirectory, '2026-12-17.delivery.json'),
      '{corrupt-delivery-json',
      {mode: 0o600},
    );

    const report = readNightlyCoverageStatus({
      now: new Date('2026-12-17T07:00:00.000Z'),
      sinceDate: '2026-12-16',
      admissionDirectory: fx.admissionDirectory,
      observationsDirectory: fx.observationsDirectory,
      custodyDirectory: fx.custodyDirectory,
      admissionUid: fx.uid,
      observerUid: fx.uid,
      evidenceUid: fx.uid,
      proofReceipts: [validV1Receipt({
        proofId: PROOF.CORPUS_FULL, sha: CLEAN_SHA, completedAt: '2026-12-17T02:00:00.000Z',
      })],
      headSha: CLEAN_SHA,
      changedCommits: [],
      repoRoot: REPO_ROOT,
    });
    // Verify real summary owner shapes first.
    assert.equal(report.nights[0].disposition, NIGHTLY_DISPOSITION.FAILED_EXECUTION);
    assert.equal(report.nights[0].executionDisposition, NIGHTLY_DISPOSITION.FAILED_EXECUTION);
    assert.equal(report.nights[0].delivery.disposition,
      NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(report.nights[0].delivery.retryable, true);
    assert.equal(report.nights[1].disposition, NIGHTLY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(report.nights[1].executionDisposition, NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF);
    assert.equal(report.nights[1].delivery.disposition,
      NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE);
    assert.equal(report.nights[1].delivery.retryable, false);

    const summary = buildNightlyActionSummary(report);
    assert.equal(summary.status, 'attention-required');
    assert.equal(totalStateCount(summary.states), report.nights.length);
    assert.equal(summary.states.failedExecution, report.counts.failedExecution);
    assert.equal(summary.states.deliveryFailure, report.counts.deliveryFailure);
    assert.equal(summary.states.unavailableStaff, report.counts.unavailableStaff);
    const rendered = formatNightlyCoverageStatus(report);
    assert.match(rendered, /compoundFailures=2026-12-16\(failed-execution\+delivery-failure\), 2026-12-17\(unavailable-staff\+delivery-failure\)/u);
    assert.match(rendered, /non-retryable-delivery: 2026-12-17\(invalid-delivery-state\)/u);
    assert.match(rendered, /\[failed-execution\] Inspect first failures for 2026-12-16/u);
    assert.match(rendered, /\[delivery-failure\] Retry delivery only for 2026-12-16 without re-executing phases/u);
    assert.match(rendered, /\[delivery-failure\] Inspect invalid custody\/delivery state for 2026-12-17 before retrying delivery\./u);
    assert.match(rendered, /\[unavailable-staff\] Resolve unstaffed roles for 2026-12-17/u);
  });

test(
  'nightly action summary gives open-window ineligible guidance when today is admitted and prior nights missed',
  () => {
    const openInProgress = makeReportFixture({
      evaluatedAt: '2026-12-18T01:30:00.000Z',
      stockholmToday: '2026-12-18',
      windowOpen: true,
      catchUpEligible: false,
      investigationRequired: true,
      consecutiveUnverifiedNights: 2,
      nights: [
        makeNightFixture('2026-12-16', NIGHTLY_DISPOSITION.MISSED_ADMISSION, {
          delivery: {disposition: NIGHTLY_DELIVERY_DISPOSITION.NOT_APPLICABLE, retryable: false},
        }),
        makeNightFixture('2026-12-17', NIGHTLY_DISPOSITION.MISSED_ADMISSION, {
          delivery: {disposition: NIGHTLY_DELIVERY_DISPOSITION.NOT_APPLICABLE, retryable: false},
        }),
        makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.IN_PROGRESS, {
          delivery: {disposition: NIGHTLY_DELIVERY_DISPOSITION.NOT_DELIVERED, retryable: false},
        }),
      ],
    });
    const inProgSummary = buildNightlyActionSummary(openInProgress);
    assert.equal(inProgSummary.window, 'open');
    assert.equal(inProgSummary.catchUp, 'ineligible');
    assert.equal(inProgSummary.canSuggestCatchUp, false);
    assert.equal(totalStateCount(inProgSummary.states), 3);
    const inProgText = formatNightlyActionSummary(openInProgress);
    assert.match(inProgText, /blockers: catchUpEligible=false \(2026-12-18 already admitted as in-progress; never backfill prior nights\)/u);
    assert.match(inProgText, /\[catchup-ineligible\] Do not run catch-up now: 2026-12-18 is already admitted \(in-progress, windowOpen=true, catchUpEligible=false\) and prior missed nights \(2026-12-16, 2026-12-17\) are never backfilled\./u);
    assert.match(inProgText, /\[in-progress\] Wait for active run\(s\) on 2026-12-18/u);
    assert.doesNotMatch(inProgText, /\[window-closed\]/u);
    assert.doesNotMatch(inProgText, /nightly-catchup\.js/u);

    const openTodayVerified = makeReportFixture({
      evaluatedAt: '2026-12-18T02:00:00.000Z',
      stockholmToday: '2026-12-18',
      windowOpen: true,
      catchUpEligible: false,
      nights: [
        makeNightFixture('2026-12-17', NIGHTLY_DISPOSITION.MISSED_ADMISSION, {
          delivery: {disposition: NIGHTLY_DELIVERY_DISPOSITION.NOT_APPLICABLE, retryable: false},
        }),
        makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.VERIFIED),
      ],
    });
    const verifiedText = formatNightlyActionSummary(openTodayVerified);
    assert.match(verifiedText, /\[catchup-ineligible\] Do not run catch-up now: 2026-12-18 is already admitted \(verified, windowOpen=true, catchUpEligible=false\) and prior missed nights \(2026-12-17\) are never backfilled\./u);
    assert.doesNotMatch(verifiedText, /\[window-closed\]/u);
    assert.doesNotMatch(verifiedText, /nightly-catchup\.js/u);
  });

test(
  'nightly action summary rejects contradictory healthy dispositions and never hides unknown metadata',
  () => {
    const execContradiction = makeReportFixture({
      nights: [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.VERIFIED, {
        executionDisposition: NIGHTLY_DISPOSITION.FAILED_EXECUTION,
      })],
    });
    const execSummary = buildNightlyActionSummary(execContradiction);
    assert.equal(execSummary.status, 'attention-required');
    assert.equal(execSummary.states.verified, 0);
    assert.equal(execSummary.states.incompleteOrUnknown, 1);
    assert.equal(totalStateCount(execSummary.states), 1);
    const execText = formatNightlyActionSummary(execContradiction);
    assert.match(execText, /\[failed-execution\] Inspect first failures for 2026-12-18/u);
    assert.match(execText, /\[incomplete-or-unknown\]/u);

    const deliveryContradiction = makeReportFixture({
      nights: [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.VERIFIED, {
        delivery: {
          disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
          retryable: true,
          failureReason: 'status-delivery-unconfirmed',
        },
      })],
    });
    const delSummary = buildNightlyActionSummary(deliveryContradiction);
    assert.equal(delSummary.status, 'attention-required');
    assert.equal(delSummary.states.verified, 0);
    assert.equal(delSummary.states.incompleteOrUnknown, 1);
    const delText = formatNightlyActionSummary(deliveryContradiction);
    assert.match(delText, /\[delivery-failure\] Retry delivery only for 2026-12-18/u);
    assert.match(delText, /\[incomplete-or-unknown\]/u);

    const unknownSubstates = makeReportFixture({
      deferredWitnesses: null,
      nights: [makeNightFixture('2026-12-18', NIGHTLY_DISPOSITION.VERIFIED, {
        executionDisposition: 'mystery-exec',
        delivery: {disposition: 'mystery-delivery', retryable: false, failureReason: null},
      })],
    });
    const unkSummary = buildNightlyActionSummary(unknownSubstates);
    assert.equal(unkSummary.status, 'attention-required');
    assert.equal(unkSummary.states.verified, 0);
    assert.equal(unkSummary.states.incompleteOrUnknown, 1);
    const unkText = formatNightlyActionSummary(unknownSubstates);
    assert.match(unkText, /deferredWitnesses=unknown/u);
    assert.match(unkText, /unrecognizedExecution=2026-12-18/u);
    assert.match(unkText, /unrecognizedDelivery=2026-12-18/u);
    assert.match(unkText, /\[incomplete-or-unknown\]/u);
  });

test(
  'nightly action summary reports unconfirmed admission when today failed without admission identity',
  (t) => {
    if (process.platform !== 'linux') return;
    const fx = createAdmissions(t);
    // Corrupt today's admission file so readNightlyCoverageStatus yields FAILED_EXECUTION
    // with sha: null and admittedAt: null, while prior dates are missed-admission.
    fs.writeFileSync(
      path.join(fx.admissionDirectory, '2026-12-18.json'),
      '{corrupt-admission-record',
      {mode: 0o440},
    );
    const report = readNightlyCoverageStatus({
      now: new Date('2026-12-18T01:30:00.000Z'),
      sinceDate: '2026-12-16',
      admissionDirectory: fx.admissionDirectory,
      observationsDirectory: fx.observationsDirectory,
      custodyDirectory: fx.custodyDirectory,
      admissionUid: fx.uid,
      observerUid: fx.uid,
      evidenceUid: fx.uid,
      proofReceipts: [validV1Receipt({
        proofId: PROOF.CORPUS_FULL, sha: CLEAN_SHA, completedAt: '2026-12-18T00:30:00.000Z',
      })],
      headSha: CLEAN_SHA,
      changedCommits: [],
      repoRoot: REPO_ROOT,
    });
    assert.equal(report.windowOpen, true);
    assert.equal(report.catchUpEligible, false);
    const today = report.nights.find((night) => night.date === '2026-12-18');
    assert.equal(today.disposition, NIGHTLY_DISPOSITION.FAILED_EXECUTION);
    assert.equal(today.sha, null);
    assert.equal(today.admittedAt, null);

    const summary = buildNightlyActionSummary(report);
    assert.equal(summary.window, 'open');
    assert.equal(summary.catchUp, 'ineligible');
    assert.equal(summary.canSuggestCatchUp, false);
    assert.equal(totalStateCount(summary.states), 3);

    const rendered = formatNightlyCoverageStatus(report);
    assert.match(rendered, /blockers: catchUpEligible=false \(2026-12-18 admission is unconfirmed \(failed-execution\); never backfill prior nights\)/u);
    assert.match(rendered, /\[catchup-ineligible\] Do not run catch-up now: 2026-12-18 admission is unconfirmed \(failed-execution, windowOpen=true, catchUpEligible=false\); inspect the admission record and never backfill prior missed nights \(2026-12-16, 2026-12-17\)\./u);
    assert.doesNotMatch(rendered, /already admitted/u);
    assert.doesNotMatch(rendered, /\[window-closed\]/u);
    assert.doesNotMatch(rendered, /nightly-catchup\.js/u);
  });

test('absent admissionDirectory reports uncommissioned-host without fabricated missed nights while empty existing dir still reports missed-admission', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-controller-access-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const absentAdmissions = path.join(root, 'absent-admissions');
  const existingEmptyAdmissions = path.join(root, 'empty-admissions');
  fs.mkdirSync(existingEmptyAdmissions, {mode: 0o700});

  const {git, tags} = recordingGit();
  tags.set(CLEAN_TAG, receiptTag(CLEAN_SHA, '2026-12-18T01:00:00.000Z'));

  const uncommissioned = readNightlyCoverageStatus({
    now: NOW,
    lookbackNights: 7,
    admissionDirectory: absentAdmissions,
    observationsDirectory: path.join(root, 'absent-observations'),
    custodyDirectory: path.join(root, 'absent-custody'),
    repoRoot: REPO_ROOT,
    readGitProofs: true,
    headSha: CLEAN_SHA,
    git,
  });
  assert.equal(uncommissioned.controllerState, CONTROLLER_STATE.UNCOMMISSIONED_HOST);
  assert.equal(uncommissioned.controllerAccess.reason, 'controller-directory-absent');
  assert.deepEqual(uncommissioned.nights, []);
  assert.deepEqual(uncommissioned.missedAdmissions, []);
  assert.equal(uncommissioned.counts.missedAdmission, 0);
  assert.equal(uncommissioned.investigationRequired, false);
  assert.equal(uncommissioned.catchUpEligible, false);
  assert.equal(uncommissioned.proofFreshness.proofSource, NIGHTLY_PROOF_SOURCE.LOCAL_GIT_REFS);
  assert.equal(uncommissioned.proofFreshness.proofRefCount, 2);

  const summary = buildNightlyActionSummary(uncommissioned);
  assert.equal(summary.status, CONTROLLER_STATE.UNCOMMISSIONED_HOST);
  assert.equal(summary.canSuggestCatchUp, false);
  const rendered = formatNightlyCoverageStatus(uncommissioned);
  assert.match(rendered, /controllerState=uncommissioned-host/u);
  assert.match(rendered, /localGitProofs\(refs=2\)/u);
  assert.match(rendered, /\[uncommissioned-host\].*not a fleet-wide missed-admission failure/u);
  assert.match(rendered, /git fetch origin 'refs\/lagrange-proofs\/\*:refs\/lagrange-proofs\/\*'/u);
  assert.doesNotMatch(rendered, /nightly-catchup\.js/u);

  const unreadable = readNightlyCoverageStatus({
    now: NOW,
    lookbackNights: 3,
    admissionDirectory: existingEmptyAdmissions,
    observationsDirectory: path.join(root, 'obs'),
    custodyDirectory: path.join(root, 'custody'),
    accessFn: () => {
      throw Object.assign(new Error('permission denied'), {code: 'EACCES'});
    },
  });
  assert.equal(unreadable.controllerState, CONTROLLER_STATE.UNREADABLE);
  assert.equal(unreadable.controllerAccess.reason, 'controller-directory-unreadable');
  assert.deepEqual(unreadable.nights, []);
  assert.equal(unreadable.investigationRequired, false);
  const unreadableText = formatNightlyCoverageStatus(unreadable);
  assert.match(unreadableText, /\[controller-unreadable\]/u);
  assert.match(unreadableText, /git fetch origin 'refs\/lagrange-proofs\/\*:refs\/lagrange-proofs\/\*'/u);

  // Existing EMPTY admissionDirectory STILL reports every expected night as missed-admission.
  const emptyCommissioned = readNightlyCoverageStatus({
    now: NOW,
    lookbackNights: 3,
    admissionDirectory: existingEmptyAdmissions,
    observationsDirectory: path.join(root, 'obs'),
    custodyDirectory: path.join(root, 'custody'),
  });
  assert.equal(emptyCommissioned.controllerState, CONTROLLER_STATE.COMMISSIONED);
  assert.equal(emptyCommissioned.missedAdmissions.length, 3);
  assert.equal(emptyCommissioned.counts.missedAdmission, 3);
  assert.equal(emptyCommissioned.investigationRequired, true);

  // Default paths resolve distinct controller service-account UIDs without throwing when absent.
  const uidMap = {'lagrange-admission': 991, 'lagrange-observer': 992, 'lagrange-evidence': 993};
  const resolvedDefault = inspectNightlyControllerAccess({
    admissionDirectory: NIGHTLY_ADMISSIONS_DIRECTORY,
    statFn: () => ({isDirectory: () => true}),
    accessFn: () => {},
    lookupUid: (account) => uidMap[account] ?? null,
  });
  assert.equal(resolvedDefault.state, CONTROLLER_STATE.COMMISSIONED);
  assert.deepEqual(resolvedDefault.resolvedUids, {
    admissionUid: 991, observerUid: 992, evidenceUid: 993,
  });
  const uncommissionedDefault = inspectNightlyControllerAccess({
    admissionDirectory: NIGHTLY_ADMISSIONS_DIRECTORY,
    statFn: () => {
      throw Object.assign(new Error('absent'), {code: 'ENOENT'});
    },
    lookupUid: () => assert.fail('uncommissioned host must not fail on missing accounts'),
  });
  assert.equal(uncommissionedDefault.state, CONTROLLER_STATE.UNCOMMISSIONED_HOST);
});

test('git-range-timeout is distinguished from git-range-unavailable and proof tie-breaking is deterministic', () => {
  const timedOutDiff = summarizeOutstandingChanges({
    repoRoot: REPO_ROOT,
    baseProofSha: CLEAN_SHA,
    headSha: FIRST_ADMISSION_SHA,
    now: NOW,
    git: () => ({status: null, error: {code: 'ETIMEDOUT'}, stdout: ''}),
  });
  assert.equal(timedOutDiff.state, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
  assert.equal(timedOutDiff.reason, NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_TIMEOUT);

  const sigtermLog = summarizeOutstandingChanges({
    repoRoot: REPO_ROOT,
    baseProofSha: CLEAN_SHA,
    headSha: FIRST_ADMISSION_SHA,
    now: NOW,
    git: (args) => (args[0] === 'diff' ?
      {status: 0, stdout: `${DOC_PATH}\n`} :
      {status: null, signal: 'SIGTERM', stdout: ''}),
  });
  assert.equal(sigtermLog.state, NIGHTLY_FRESHNESS_STATE.UNKNOWN);
  assert.equal(sigtermLog.reason, NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_TIMEOUT);

  const unavailableDiff = summarizeOutstandingChanges({
    repoRoot: REPO_ROOT,
    baseProofSha: CLEAN_SHA,
    headSha: FIRST_ADMISSION_SHA,
    now: NOW,
    git: () => ({status: 128, stdout: ''}),
  });
  assert.equal(unavailableDiff.reason, NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_UNAVAILABLE);

  // Deterministic tie-breaking on identical completedAt across subjectSha, proofId, and refName.
  const tiedAt = '2026-12-18T01:00:00.000Z';
  const rShaA = validV1Receipt({
    proofId: PROOF.CORPUS_FULL, sha: QUALIFIED_SHA, completedAt: tiedAt,
  });
  const rShaB = validV1Receipt({proofId: PROOF.CORPUS_FULL, sha: CLEAN_SHA, completedAt: tiedAt});
  const byShaForward = summarizeProofFreshness({now: NOW, proofReceipts: [rShaA, rShaB]});
  const byShaReverse = summarizeProofFreshness({now: NOW, proofReceipts: [rShaB, rShaA]});
  assert.equal(byShaForward.lastCleanProofSha, byShaReverse.lastCleanProofSha);
  assert.equal(byShaForward.lastCleanProofSha, CLEAN_SHA);

  const rCorpus = {
    refName: `refs/lagrange-proofs/corpus-full-v1/${CLEAN_SHA}`,
    receipt: validV1Receipt({proofId: PROOF.CORPUS_FULL, sha: CLEAN_SHA, completedAt: tiedAt}),
  };
  const rRelease = {
    refName: `refs/lagrange-proofs/release-full-v1/${CLEAN_SHA}`,
    receipt: validV1Receipt({proofId: PROOF.RELEASE_FULL, sha: CLEAN_SHA, completedAt: tiedAt}),
  };
  const byProofForward = summarizeProofFreshness({now: NOW, proofReceipts: [rCorpus, rRelease]});
  const byProofReverse = summarizeProofFreshness({now: NOW, proofReceipts: [rRelease, rCorpus]});
  assert.equal(byProofForward.lastCleanProofSha, byProofReverse.lastCleanProofSha);

  const refExact = {
    refName: `refs/lagrange-proofs/release-full-v1/${CLEAN_SHA}`,
    receipt: validV1Receipt({proofId: PROOF.RELEASE_FULL, sha: CLEAN_SHA, completedAt: tiedAt}),
  };
  const refIdentity = {
    refName: `refs/lagrange-proofs/release-full-v1/identity/${TEST_IDENTITY_DIGEST}`,
    receipt: validV1Receipt({proofId: PROOF.RELEASE_FULL, sha: CLEAN_SHA, completedAt: tiedAt}),
  };
  const byRefForward = summarizeProofFreshness({now: NOW, proofReceipts: [refExact, refIdentity]});
  const byRefReverse = summarizeProofFreshness({now: NOW, proofReceipts: [refIdentity, refExact]});
  assert.equal(byRefForward.lastCleanProofSha, byRefReverse.lastCleanProofSha);
  assert.equal(byRefForward.lastCleanProofSha, CLEAN_SHA);
});

test('nightly-coverage-status and nightly-catchup reject unknown flags and missing values with exit 1 and zero side effects', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-cli-strict-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const locks = path.join(scratch, 'locks');
  const admissions = path.join(scratch, 'admissions');
  fs.mkdirSync(locks, {mode: 0o700});
  fs.mkdirSync(admissions, {mode: 0o700});

  for (const bad of [
    ['--dry-run'], ['--unknown'], ['--lookback', '--json'], ['--lookback'],
    ['--lookback', '0'], ['--lookback', 'abc'], ['--since='], ['--json=true'],
    ['--lookback', '3', '--lookback', '5'], ['unexpected-arg'], ['--', 'arg'],
  ]) {
    assert.equal(parseNightlyCoverageStatusArgs(bad).ok, false, bad.join(' '));
    const cli = runNightlyCoverageStatusCli(bad);
    assert.equal(cli.exitCode, 1);
    assert.equal(cli.report, null);
  }
  assert.equal(runNightlyCoverageStatusCli(['--help']).exitCode, 0);
  const statusProc = spawnSync(
    process.execPath, ['scripts/solve/nightly-coverage-status.js', '--lookback', '--json'],
    {cwd: REPO_ROOT, encoding: 'utf8'},
  );
  assert.equal(statusProc.status, 1);

  for (const bad of [
    ['--dry-run'], ['--unknown'], ['--date', '--json'], ['--date'], ['--admissions='],
    ['--json=true'], ['--date', '2026-12-18', '--date', '2026-12-19'], ['pos-arg'],
  ]) {
    assert.equal(parseNightlyCatchUpArgs(bad).ok, false, bad.join(' '));
    const res = await runNightlyCatchUpCli(bad, {
      directory: admissions,
      lockDirectory: locks,
      readWorkers: () => assert.fail('invalid catchup CLI must never read workers'),
      dispatch: () => assert.fail('invalid catchup CLI must never dispatch'),
    });
    assert.equal(res.exitCode, 1);
    assert.equal(res.result, null);
  }
  assert.match(parseNightlyCatchUpArgs(['--dry-run']).error, /nightly-coverage-status\.js/u);
  const catchupHelp = await runNightlyCatchUpCli(['--help'], {
    directory: path.join(scratch, 'nonexistent-admissions'),
    readWorkers: () => assert.fail('--help must never read workers'),
  });
  assert.equal(catchupHelp.exitCode, 0);
  assert.equal(catchupHelp.result, null);
  assert.deepEqual(fs.readdirSync(locks), []);
  assert.deepEqual(fs.readdirSync(admissions), []);

  const catchupProc = spawnSync(
    process.execPath, ['scripts/lab/nightly-catchup.js', '--dry-run'],
    {cwd: REPO_ROOT, encoding: 'utf8'},
  );
  assert.equal(catchupProc.status, 1);
  assert.match(catchupProc.stderr, /--dry-run/u);
});

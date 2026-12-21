/**
 * Concise per-night visibility summary owner for Lagrange nightly lab coverage.
 * Reads retained admissions, protected observations, convergence-probe records,
 * and evidence-delivery custody without inventing facts.
 */
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  NIGHTLY_ADMISSIONS_DIRECTORY, readNightlyAdmission, stockholmDate,
} from '../nightly-lab-admission.js';
import {
  NIGHTLY_EXECUTION_PHASES, NIGHTLY_OBSERVATIONS_DIRECTORY, NIGHTLY_UNSTAFFED_REASON,
} from '../nightly-lab-observation.js';
import {readNightlyConvergenceProbes} from '../lab/nightly-execution.js';
import {
  inspectNightlyEvidenceCustody, nightlyPublicEvidence, readNightlyCorpusReport,
  readNightlyDeliveryState,
} from './nightly-evidence.js';
import {classifyNightlyObservationExecution} from './nightly-admission-status.js';
import {
  CONVERGENCE_PROBE_DISPOSITION, NIGHTLY_CONTROLLER_STATE, NIGHTLY_CUSTODY_STATE,
  NIGHTLY_DELIVERY_DISPOSITION, NIGHTLY_DELIVERY_STAGE, NIGHTLY_DISPOSITION,
  NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY, NIGHTLY_MAX_EXCERPT_CHARS, NIGHTLY_MAX_FIRST_FAILURES,
  NIGHTLY_NOT_OBSERVED_REASON, NIGHTLY_PHASE_DISPOSITION, NIGHTLY_PHYSICAL_HOSTS_DEFAULT,
  NIGHTLY_STAFF_UNAVAILABLE_REASONS, NIGHTLY_SUMMARY_SCHEMA, NIGHTLY_UNSTAFFED_REASONS,
  NIGHTLY_VALIDATED_CORPUS_PROOF, NIGHTLY_WINDOW_CLOSE_HOUR,
} from './nightly-coverage-constants.js';
import {applyControllerAccessOptions} from './nightly-controller-access.js';
import {
  loadCanonicalConvergenceProbes, summarizeDeferredWitnesses, summarizeOutstandingChanges,
  summarizeProofFreshness,
} from './nightly-proof-freshness.js';
import {CONVERGENCE_PROBES_SHARD_PATH} from '../checks/test-primary-classification-constants.js';
import {scrubDiagnosticExcerpt} from '../test-retry-policy.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NEWLINE = '\n';
const SPACE = ' ';
const COMMA_SPACE = ', ';
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const NOT_FOUND = 'ENOENT';
const STOCKHOLM_HOUR_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Stockholm',
  hour: '2-digit',
  hourCycle: 'h23',
});
const PHASE_OUTCOME_COMPLETE = 'complete';
const PHASE_OUTCOME_FAILURE = 'failure';
const PHASE_OUTCOME_ERROR = 'error';
const EXECUTION_INTERRUPTED_REASON = 'execution-interrupted';
const CORPUS_PHASE = 'corpus';
const PHYSICAL_PHASE = 'physical';
const CONVERGENCE_PHASE_LABEL = 'convergence-probes';
const CLEANUP_PHASE_LABEL = 'cleanup';
const PROBE_PASSED_REASON = 'observed-probe-pass';
const PROBE_FAILED_REASON = 'observed-probe-failure';
const PROBE_UNREADABLE_REASON = 'invalid-probe-record';
const INVALID_DELIVERY_STATE_REASON = 'invalid-delivery-state';
const STATUS_DELIVERY_MISSING_REASON = 'status-delivery-unconfirmed';
const MAX_FAILURE_REASONS = 10;
const LABEL_NONE = 'none';
const LABEL_UNKNOWN = 'unknown';
const HEADER_PREFIX = 'Nightly ';
const LINE_INDENT = '  ';
const UNSTAFFED_SET = new Set(NIGHTLY_UNSTAFFED_REASONS);
const STAFF_UNAVAILABLE_SET = new Set(NIGHTLY_STAFF_UNAVAILABLE_REASONS);
const INVALID_DATE_ERROR = 'invalid Stockholm date';
const MISSING_STATE = 'missing';
const PRESENT_STATE = 'present';
const INVALID_STATE = 'invalid';
const NO_FAILURE_DETAIL = null;
const NO_DELIVERY_FAILURE_REASON = null;
const NO_FIRST_FAILURES = Object.freeze([]);

function toInstantDate(now) {
  if (now instanceof Date) return now;
  if (typeof now === 'number' || typeof now === 'string') return new Date(now);
  return now();
}

function stockholmHour(instant) {
  return Number(STOCKHOLM_HOUR_FORMAT.format(instant));
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function readOutcome(state, record, error = null) {
  return {state, record, error};
}

function optionalRead(loader) {
  try {
    return readOutcome(PRESENT_STATE, loader());
  } catch (error) {
    if (error.code === NOT_FOUND) return readOutcome(MISSING_STATE, null);
    return readOutcome(INVALID_STATE, null, error);
  }
}

function phaseDispositionFor(verdict, evidenceProblem, unstaffed, staffUnavailable, reusedProof) {
  if (evidenceProblem !== null) return NIGHTLY_PHASE_DISPOSITION.ERROR;
  if (verdict.outcome === PHASE_OUTCOME_FAILURE) return NIGHTLY_PHASE_DISPOSITION.FAILED;
  if (unstaffed) return NIGHTLY_PHASE_DISPOSITION.OUTSTANDING;
  if (staffUnavailable) return NIGHTLY_PHASE_DISPOSITION.UNAVAILABLE_STAFF;
  if (verdict.outcome === PHASE_OUTCOME_COMPLETE) {
    return reusedProof ? NIGHTLY_PHASE_DISPOSITION.VALID_REUSE : NIGHTLY_PHASE_DISPOSITION.PASSED;
  }
  return NIGHTLY_PHASE_DISPOSITION.ERROR;
}

function phaseSummaryForEntry(name, verdict, detail) {
  const evidenceProblem = detail && typeof detail.problem === 'string' ? detail.problem : null;
  const elapsedMs = detail && Number.isSafeInteger(detail.elapsedMs) ? detail.elapsedMs : null;
  const unstaffed = UNSTAFFED_SET.has(verdict.reason);
  const staffUnavailable = STAFF_UNAVAILABLE_SET.has(verdict.reason);
  const reusedProof = name === CORPUS_PHASE &&
    verdict.outcome === PHASE_OUTCOME_COMPLETE &&
    verdict.reason === NIGHTLY_VALIDATED_CORPUS_PROOF;
  const complete = verdict.outcome === PHASE_OUTCOME_COMPLETE && evidenceProblem === null;
  return {
    phase: name,
    outcome: verdict.outcome,
    reason: verdict.reason,
    disposition: phaseDispositionFor(
      verdict, evidenceProblem, unstaffed, staffUnavailable, reusedProof,
    ),
    complete,
    outstanding: !complete,
    unstaffed,
    reusedProof,
    elapsedMs,
    evidenceProblem,
  };
}

function summarizeCleanup(verdict) {
  const confirmed = verdict.outcome === PHASE_OUTCOME_COMPLETE;
  let disposition = NIGHTLY_PHASE_DISPOSITION.OUTSTANDING;
  if (confirmed) disposition = NIGHTLY_PHASE_DISPOSITION.PASSED;
  else if (verdict.outcome === PHASE_OUTCOME_ERROR) disposition = NIGHTLY_PHASE_DISPOSITION.ERROR;
  return {outcome: verdict.outcome, reason: verdict.reason, disposition, confirmed};
}

function scrubOptionalField(value) {
  return typeof value === 'string' ? scrubDiagnosticExcerpt(value, NIGHTLY_MAX_EXCERPT_CHARS) :
    null;
}

function scrubReasonList(values) {
  if (!Array.isArray(values)) return [...NO_FIRST_FAILURES];
  return values.slice(0, MAX_FAILURE_REASONS).map((entry) =>
    scrubDiagnosticExcerpt(String(entry), NIGHTLY_MAX_EXCERPT_CHARS) ?? '');
}

function extractFirstFailureFromRun(run, file) {
  const results = Array.isArray(run?.results) ? run.results : [];
  const item = results.find((entry) => entry?.file === file);
  if (!item) return NO_FAILURE_DETAIL;
  const attempts = Array.isArray(item.attempts) ? item.attempts : [];
  const failedAttempt = attempts.find((entry) => entry?.ok !== true);
  if (!failedAttempt && item.ok === true) return NO_FAILURE_DETAIL;
  return {
    attempt: Number.isSafeInteger(failedAttempt?.attempt) ? failedAttempt.attempt : 1,
    failureClass: scrubOptionalField(failedAttempt?.failureClass),
    firstFailureLine: scrubOptionalField(failedAttempt?.firstFailureLine),
    reasons: scrubReasonList(failedAttempt?.reasons),
  };
}

function singlePlannedFile(run) {
  if (!Array.isArray(run?.planned) || run.planned.length !== 1) return null;
  return typeof run.planned[0] === 'string' ? run.planned[0] : null;
}

function probeItemForRun(run, expectedSha) {
  if (!expectedSha || run?.checkout?.head !== expectedSha) return null;
  const file = singlePlannedFile(run);
  if (!file || !Array.isArray(run.results)) return null;
  const item = run.results.find((entry) => entry?.file === file);
  return item && typeof item.ok === 'boolean' ? {file, item} : null;
}

function probeRunEntry(run, expectedSha) {
  const matched = probeItemForRun(run, expectedSha);
  if (!matched) return null;
  const {file, item} = matched;
  return {
    path: file,
    disposition: item.ok ? CONVERGENCE_PROBE_DISPOSITION.PASSED :
      CONVERGENCE_PROBE_DISPOSITION.FAILED,
    reason: item.ok ? PROBE_PASSED_REASON : PROBE_FAILED_REASON,
    elapsedMs: Number.isSafeInteger(run.elapsedMs) ? run.elapsedMs : null,
    attempts: Array.isArray(item.attempts) ? item.attempts.length : 1,
    firstFailure: item.ok ? NO_FAILURE_DETAIL : extractFirstFailureFromRun(run, file),
  };
}

function validCorpusReportForSha(corpusReport, expectedSha, corpusProblem) {
  if (corpusProblem || !expectedSha || !corpusReport) return false;
  return corpusReport.candidate?.sha === expectedSha && Array.isArray(corpusReport.runs);
}

function probeRunLookup(corpusReport, expectedSha, corpusProblem) {
  const byPath = new Map();
  if (!validCorpusReportForSha(corpusReport, expectedSha, corpusProblem)) return byPath;
  for (const run of corpusReport.runs) {
    const entry = probeRunEntry(run, expectedSha);
    if (entry) byPath.set(entry.path, entry);
  }
  return byPath;
}

function missingProbeEntry(probePath, corpusPhase, probeStateInvalid) {
  let disposition = CONVERGENCE_PROBE_DISPOSITION.OUTSTANDING;
  let reason = corpusPhase.complete ? NIGHTLY_NOT_OBSERVED_REASON : corpusPhase.reason;
  if (probeStateInvalid) {
    reason = PROBE_UNREADABLE_REASON;
  } else if (corpusPhase.unstaffed) {
    disposition = CONVERGENCE_PROBE_DISPOSITION.UNSTAFFED;
    reason = NIGHTLY_UNSTAFFED_REASON;
  }
  return {
    path: probePath,
    disposition,
    reason,
    elapsedMs: null,
    attempts: null,
    firstFailure: NO_FAILURE_DETAIL,
  };
}

function recordedProbeMap(recordedProbes) {
  const byRecorded = new Map();
  if (!Array.isArray(recordedProbes)) return byRecorded;
  for (const entry of recordedProbes) {
    if (entry && typeof entry.path === 'string') byRecorded.set(entry.path, entry);
  }
  return byRecorded;
}

function tallyProbeDisposition(counts, disposition) {
  if (disposition === CONVERGENCE_PROBE_DISPOSITION.PASSED) counts.passed += 1;
  else if (disposition === CONVERGENCE_PROBE_DISPOSITION.FAILED) counts.failed += 1;
  else if (disposition === CONVERGENCE_PROBE_DISPOSITION.UNSTAFFED) counts.unstaffed += 1;
  else counts.outstanding += 1;
}

function summarizeConvergenceProbes(input) {
  const {
    canonicalProbes, recordedProbes, probeStateInvalid, corpusReport, corpusPhase,
  } = input;
  const byRecorded = recordedProbeMap(recordedProbes);
  const fromCorpus = probeRunLookup(
    corpusReport, input.expectedSha ?? null, input.corpusProblem ?? null,
  );
  const probes = [];
  const counts = {passed: 0, failed: 0, outstanding: 0, unstaffed: 0};
  for (const probePath of canonicalProbes) {
    let entry;
    if (byRecorded.has(probePath)) entry = byRecorded.get(probePath);
    else if (fromCorpus.has(probePath)) entry = fromCorpus.get(probePath);
    else entry = missingProbeEntry(probePath, corpusPhase, probeStateInvalid);
    probes.push(entry);
    tallyProbeDisposition(counts, entry.disposition);
  }
  return {sourceShard: CONVERGENCE_PROBES_SHARD_PATH, total: probes.length, ...counts, probes};
}

function pushBoundedFailure(failures, entry) {
  if (failures.length < NIGHTLY_MAX_FIRST_FAILURES) failures.push(entry);
}

function corpusFailureFromRun(run, expectedSha) {
  if (!expectedSha || run?.checkout?.head !== expectedSha) return NO_FAILURE_DETAIL;
  const file = singlePlannedFile(run);
  if (!file) return NO_FAILURE_DETAIL;
  const first = extractFirstFailureFromRun(run, file);
  if (!first) return NO_FAILURE_DETAIL;
  return {
    phase: CORPUS_PHASE,
    identity: file,
    attempt: first.attempt,
    failureClass: first.failureClass,
    firstFailureLine: first.firstFailureLine,
    reasons: first.reasons,
    elapsedMs: Number.isSafeInteger(run.elapsedMs) ? run.elapsedMs : null,
  };
}

function collectCorpusFirstFailures(corpusReport, publicEvidence, expectedSha, failures) {
  const corpusProblem = publicEvidence?.corpus?.problem ?? null;
  const runs = validCorpusReportForSha(corpusReport, expectedSha, corpusProblem) ?
    corpusReport.runs : [];
  for (const run of runs) {
    if (failures.length >= NIGHTLY_MAX_FIRST_FAILURES) break;
    const entry = corpusFailureFromRun(run, expectedSha);
    if (entry) pushBoundedFailure(failures, entry);
  }
  if (corpusProblem) {
    pushBoundedFailure(failures, {
      phase: CORPUS_PHASE, identity: CORPUS_PHASE, attempt: 1,
      failureClass: corpusProblem, firstFailureLine: null,
      reasons: [corpusProblem], elapsedMs: null,
    });
  }
}

function collectPhaseCheckFailures(phase, detail, failures) {
  if (detail?.problem) {
    pushBoundedFailure(failures, {
      phase, identity: phase, attempt: 1, failureClass: detail.problem,
      firstFailureLine: null, reasons: [detail.problem], elapsedMs: null,
    });
    return;
  }
  const checks = Array.isArray(detail?.progress?.checks) ? detail.progress.checks : [];
  for (const check of checks) {
    if (check.outcome !== PHASE_OUTCOME_FAILURE && check.outcome !== PHASE_OUTCOME_ERROR) continue;
    pushBoundedFailure(failures, {
      phase, identity: check.id, attempt: 1, failureClass: check.reason,
      firstFailureLine: null, reasons: [check.reason], elapsedMs: null,
    });
  }
}

function collectCheckFirstFailures(publicEvidence, failures) {
  const details = publicEvidence?.phaseDetails;
  if (!details || typeof details !== 'object') return;
  for (const phase of NIGHTLY_EXECUTION_PHASES) {
    collectPhaseCheckFailures(phase, details[phase], failures);
  }
}

function collectProbeFailures(convergenceProbes, failures) {
  for (const probe of convergenceProbes.probes) {
    if (probe.disposition !== CONVERGENCE_PROBE_DISPOSITION.FAILED) continue;
    const first = probe.firstFailure;
    const hasCustomReasons = Array.isArray(first?.reasons) && first.reasons.length > 0;
    pushBoundedFailure(failures, {
      phase: CONVERGENCE_PHASE_LABEL,
      identity: probe.path,
      attempt: Number.isSafeInteger(first?.attempt) ? first.attempt : 1,
      failureClass: first?.failureClass ? first.failureClass : probe.reason,
      firstFailureLine: first ? first.firstFailureLine : null,
      reasons: hasCustomReasons ? first.reasons : [probe.reason],
      elapsedMs: probe.elapsedMs,
    });
  }
}

function collectProbeAndPhaseFailures({convergenceProbes, phases, cleanup, failures}) {
  collectProbeFailures(convergenceProbes, failures);
  for (const phase of NIGHTLY_EXECUTION_PHASES) {
    const entry = phases[phase];
    const isFail = entry.disposition === NIGHTLY_PHASE_DISPOSITION.FAILED ||
      entry.disposition === NIGHTLY_PHASE_DISPOSITION.ERROR;
    if (!isFail || failures.some((item) => item.phase === phase)) continue;
    pushBoundedFailure(failures, {
      phase, identity: phase, attempt: 1, failureClass: entry.reason,
      firstFailureLine: null, reasons: [entry.reason], elapsedMs: entry.elapsedMs,
    });
  }
  if (!cleanup.confirmed && cleanup.disposition === NIGHTLY_PHASE_DISPOSITION.ERROR) {
    pushBoundedFailure(failures, {
      phase: CLEANUP_PHASE_LABEL, identity: CLEANUP_PHASE_LABEL, attempt: 1,
      failureClass: cleanup.reason, firstFailureLine: null,
      reasons: [cleanup.reason], elapsedMs: null,
    });
  }
}

function collectFirstFailures({
  publicEvidence, corpusReport, expectedSha, phases, cleanup, convergenceProbes,
}) {
  const collected = Array.from(NO_FIRST_FAILURES);
  collectCorpusFirstFailures(corpusReport, publicEvidence, expectedSha, collected);
  collectCheckFirstFailures(publicEvidence, collected);
  collectProbeAndPhaseFailures({convergenceProbes, phases, cleanup, failures: collected});
  return collected;
}

function buildDeliveryRecord({
  disposition, stage = null, evidenceUploaded = false, receiptVerified = false,
  statusDelivered = false, assetUrl = null, retryable = false, failureReason = null,
}) {
  return {
    disposition, stage, evidenceUploaded, receiptVerified, statusDelivered,
    assetUrl, retryable, failureReason,
  };
}

function deliveryFromSavedAndCustody(savedRecord, custodyCheck) {
  const validCustody = custodyCheck.state === NIGHTLY_CUSTODY_STATE.VERIFIED;
  const invalidCustody = custodyCheck.state === NIGHTLY_CUSTODY_STATE.INVALID;
  const delivered = savedRecord.disposition === NIGHTLY_DELIVERY_DISPOSITION.DELIVERED &&
    validCustody;
  let failureReason = NO_DELIVERY_FAILURE_REASON;
  if (!delivered) {
    failureReason = savedRecord.failureReason !== null ? savedRecord.failureReason :
      custodyCheck.reason;
  }
  return buildDeliveryRecord({
    disposition: delivered ? NIGHTLY_DELIVERY_DISPOSITION.DELIVERED :
      NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
    stage: savedRecord.stage,
    evidenceUploaded: savedRecord.evidenceUploaded && validCustody,
    receiptVerified: savedRecord.receiptVerified && validCustody,
    statusDelivered: delivered,
    assetUrl: validCustody ? custodyCheck.url : null,
    retryable: !delivered && !invalidCustody,
    failureReason,
  });
}

function deliveryWithoutSavedRecord(custodyCheck) {
  if (custodyCheck.state === NIGHTLY_CUSTODY_STATE.VERIFIED) {
    return buildDeliveryRecord({
      disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
      stage: NIGHTLY_DELIVERY_STAGE.STATUS_REPORT,
      evidenceUploaded: true,
      receiptVerified: true,
      statusDelivered: false,
      assetUrl: custodyCheck.url,
      retryable: true,
      failureReason: STATUS_DELIVERY_MISSING_REASON,
    });
  }
  return buildDeliveryRecord({
    disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
    stage: NIGHTLY_DELIVERY_STAGE.EVIDENCE_UPLOAD,
    retryable: custodyCheck.state === NIGHTLY_CUSTODY_STATE.MISSING,
    failureReason: custodyCheck.reason,
  });
}

function summarizeDelivery({
  admission, observationsDirectory, custodyDirectory, observerUid, evidenceUid,
  explicitDeliveryState, checkCustody,
}) {
  if (explicitDeliveryState) {
    const failed = explicitDeliveryState.disposition ===
      NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE;
    return buildDeliveryRecord({
      disposition: explicitDeliveryState.disposition,
      stage: explicitDeliveryState.stage ?? null,
      evidenceUploaded: Boolean(explicitDeliveryState.evidenceUploaded),
      receiptVerified: Boolean(explicitDeliveryState.receiptVerified),
      statusDelivered: Boolean(explicitDeliveryState.statusDelivered),
      assetUrl: explicitDeliveryState.assetUrl ?? null,
      retryable: failed || !explicitDeliveryState.statusDelivered,
      failureReason: explicitDeliveryState.failureReason ?? null,
    });
  }
  if (!checkCustody) {
    return buildDeliveryRecord({
      disposition: NIGHTLY_DELIVERY_DISPOSITION.NOT_DELIVERED, retryable: true,
    });
  }
  const custodyCheck = inspectNightlyEvidenceCustody({
    admission, observations: observationsDirectory, custody: custodyDirectory,
    observerUid, evidenceUid,
  });
  const saved = optionalRead(() => readNightlyDeliveryState({
    custody: custodyDirectory, date: admission.date, sha: admission.sha, ownerUid: evidenceUid,
  }));
  if (saved.state === INVALID_STATE) {
    return buildDeliveryRecord({
      disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
      retryable: false,
      failureReason: INVALID_DELIVERY_STATE_REASON,
    });
  }
  if (saved.state === PRESENT_STATE) return deliveryFromSavedAndCustody(saved.record, custodyCheck);
  return deliveryWithoutSavedRecord(custodyCheck);
}

function unstaffedPhaseMap(workers, physicalHostsRequired) {
  const byPhase = {};
  const hasWorkers = Array.isArray(workers);
  for (const phase of NIGHTLY_EXECUTION_PHASES) {
    if (!hasWorkers) {
      byPhase[phase] = false;
      continue;
    }
    const staffedCount = workers.filter((worker) =>
      Array.isArray(worker.roles) && worker.roles.includes(phase)).length;
    byPhase[phase] = phase === PHYSICAL_PHASE ? staffedCount < physicalHostsRequired :
      staffedCount === 0;
  }
  return byPhase;
}

function buildUnobservedPhases(reason, outcome, workers, physicalHostsRequired) {
  const unstaffedFlags = unstaffedPhaseMap(workers, physicalHostsRequired);
  const phases = {};
  for (const phase of NIGHTLY_EXECUTION_PHASES) {
    phases[phase] = {
      phase,
      outcome,
      reason,
      disposition: outcome === PHASE_OUTCOME_ERROR ? NIGHTLY_PHASE_DISPOSITION.ERROR :
        NIGHTLY_PHASE_DISPOSITION.OUTSTANDING,
      complete: false,
      outstanding: true,
      unstaffed: unstaffedFlags[phase],
      reusedProof: false,
      elapsedMs: null,
      evidenceProblem: null,
    };
  }
  const cleanup = {
    outcome,
    reason,
    disposition: outcome === PHASE_OUTCOME_ERROR ? NIGHTLY_PHASE_DISPOSITION.ERROR :
      NIGHTLY_PHASE_DISPOSITION.OUTSTANDING,
    confirmed: false,
  };
  phases[CLEANUP_PHASE_LABEL] = cleanup;
  return {phases, cleanup};
}

function combineNightDisposition(executionDisposition, delivery) {
  if (executionDisposition === NIGHTLY_DISPOSITION.FAILED_EXECUTION) {
    return NIGHTLY_DISPOSITION.FAILED_EXECUTION;
  }
  if (delivery.disposition === NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE) {
    return NIGHTLY_DISPOSITION.DELIVERY_FAILURE;
  }
  return executionDisposition;
}

function buildIncompleteNightSummary({
  date, admission, ctx, repoRoot, workers, physicalHostsRequired, executionDisposition, phaseReason,
  phaseOutcome, deliveryDisposition,
}) {
  const sha = admission ? admission.sha : null;
  const outstandingChanges = ctx.resolveChanges(sha);
  const {phases, cleanup} = buildUnobservedPhases(
    phaseReason, phaseOutcome, workers, physicalHostsRequired,
  );
  const convergenceProbes = summarizeConvergenceProbes({
    canonicalProbes: ctx.canonicalProbes, recordedProbes: null, probeStateInvalid: false,
    corpusReport: null, corpusPhase: phases[CORPUS_PHASE],
  });
  return {
    schema: NIGHTLY_SUMMARY_SCHEMA,
    date,
    sha,
    admittedAt: admission ? admission.admittedAt : null,
    observedAt: null,
    disposition: executionDisposition,
    executionDisposition,
    lastCleanProofAgeHours: ctx.proofFreshness.lastCleanProofAgeHours,
    lastQualifiedProofAgeHours: ctx.proofFreshness.lastQualifiedProofAgeHours,
    proofFreshness: ctx.proofFreshness,
    outstandingChanges,
    deferredWitnesses: summarizeDeferredWitnesses({
      repoRoot, outstandingChanges, convergenceProbes, corpusComplete: false,
    }),
    phases,
    convergenceProbes,
    firstFailures: [...NO_FIRST_FAILURES],
    cleanup,
    delivery: buildDeliveryRecord({disposition: deliveryDisposition}),
  };
}

function readNightlyProofContext(options, {nowDate, repoRoot}) {
  const {
    proofReceipts, readGitProofs, changedCommits, changedPaths, git,
  } = options;
  return {
    proofFreshness: summarizeProofFreshness({
      now: nowDate, proofReceipts, repoRoot, readGitProofs, git,
    }),
    resolveChanges: (baseProofSha, headSha) => summarizeOutstandingChanges({
      repoRoot, baseProofSha, headSha, changedCommits, changedPaths, now: nowDate, git,
    }),
  };
}

function resolveNightlyContext(options, proofContext) {
  const {date, now = () => new Date(), repoRoot = REPO_ROOT, headSha = null} = options;
  if (!isValidDateString(date)) throw new Error(INVALID_DATE_ERROR);
  const nowDate = toInstantDate(now);
  const canonicalProbes = loadCanonicalConvergenceProbes(repoRoot);
  const {proofFreshness, resolveChanges} = proofContext ??
    readNightlyProofContext(options, {nowDate, repoRoot});
  const baseProofSha = proofFreshness.lastCleanProofSha ?? proofFreshness.lastQualifiedProofSha;
  return {
    nowDate,
    canonicalProbes,
    proofFreshness: proofContext ? structuredClone(proofFreshness) : proofFreshness,
    resolveChanges: (sha) => resolveChanges(baseProofSha, headSha ?? sha),
  };
}

const SUMMARY_DEFAULTS = Object.freeze({
  admissionDirectory: NIGHTLY_ADMISSIONS_DIRECTORY,
  observationsDirectory: NIGHTLY_OBSERVATIONS_DIRECTORY,
  custodyDirectory: NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
  admission: null,
  observation: null,
  corpusReport: null,
  convergenceProbeResults: null,
  deliveryState: null,
  checkCustody: true,
  workers: null,
  physicalHostsRequired: NIGHTLY_PHYSICAL_HOSTS_DEFAULT,
  repoRoot: REPO_ROOT,
});

function summaryOptionsWithDefaults(options) {
  return applyControllerAccessOptions(options, {...SUMMARY_DEFAULTS, ...options}, true);
}

function buildObservedPhases(publicEvidence) {
  const phases = {};
  for (const name of NIGHTLY_EXECUTION_PHASES) {
    const detail = publicEvidence.phaseDetails ? publicEvidence.phaseDetails[name] : null;
    phases[name] = phaseSummaryForEntry(name, publicEvidence.phases[name], detail);
  }
  const cleanup = summarizeCleanup(publicEvidence.phases.cleanup);
  phases[CLEANUP_PHASE_LABEL] = cleanup;
  return {phases, cleanup};
}

function buildObservedNightSummary({date, admission, publicEvidence, ctx, opts}) {
  const outstandingChanges = ctx.resolveChanges(admission.sha);
  const executionDisposition = classifyNightlyObservationExecution(publicEvidence);
  const {phases, cleanup} = buildObservedPhases(publicEvidence);
  const corpusReportResult = opts.corpusReport ?
    readOutcome(PRESENT_STATE, opts.corpusReport) :
    optionalRead(() =>
      readNightlyCorpusReport(admission, opts.observationsDirectory, opts.observerUid));
  const probesResult = Array.isArray(opts.convergenceProbeResults) ?
    readOutcome(PRESENT_STATE, {probes: opts.convergenceProbeResults}) :
    optionalRead(() => readNightlyConvergenceProbes({
      directory: opts.observationsDirectory, date, sha: admission.sha,
      ownerUid: opts.observerUid, repoRoot: opts.repoRoot,
    }));
  const corpusReport = corpusReportResult.state === PRESENT_STATE ?
    corpusReportResult.record : null;
  const convergenceProbes = summarizeConvergenceProbes({
    canonicalProbes: ctx.canonicalProbes,
    recordedProbes: probesResult.state === PRESENT_STATE ? probesResult.record.probes : null,
    probeStateInvalid: probesResult.state === INVALID_STATE,
    corpusReport,
    corpusPhase: phases[CORPUS_PHASE],
    expectedSha: admission.sha,
    corpusProblem: publicEvidence?.corpus?.problem ?? null,
  });
  const firstFailures = collectFirstFailures({
    publicEvidence, corpusReport, expectedSha: admission.sha, phases, cleanup, convergenceProbes,
  });
  const delivery = summarizeDelivery({
    admission, observationsDirectory: opts.observationsDirectory,
    custodyDirectory: opts.custodyDirectory, observerUid: opts.observerUid,
    evidenceUid: opts.evidenceUid, explicitDeliveryState: opts.deliveryState,
    checkCustody: opts.checkCustody,
  });
  return {
    schema: NIGHTLY_SUMMARY_SCHEMA,
    date,
    sha: admission.sha,
    admittedAt: admission.admittedAt,
    observedAt: publicEvidence.observedAt,
    disposition: combineNightDisposition(executionDisposition, delivery),
    executionDisposition,
    lastCleanProofAgeHours: ctx.proofFreshness.lastCleanProofAgeHours,
    lastQualifiedProofAgeHours: ctx.proofFreshness.lastQualifiedProofAgeHours,
    proofFreshness: ctx.proofFreshness,
    outstandingChanges,
    deferredWitnesses: summarizeDeferredWitnesses({
      repoRoot: opts.repoRoot, outstandingChanges, convergenceProbes,
      corpusComplete: phases[CORPUS_PHASE].complete,
    }),
    phases,
    convergenceProbes,
    firstFailures,
    cleanup,
    delivery,
  };
}

function summarizeMissingObservation({date, admission, evidenceState, ctx, opts}) {
  const inOpenWindow = evidenceState === MISSING_STATE &&
    stockholmDate(ctx.nowDate) === date && stockholmHour(ctx.nowDate) < NIGHTLY_WINDOW_CLOSE_HOUR;
  return buildIncompleteNightSummary({
    date, admission, ctx, repoRoot: opts.repoRoot, workers: opts.workers,
    physicalHostsRequired: opts.physicalHostsRequired,
    executionDisposition: inOpenWindow ? NIGHTLY_DISPOSITION.IN_PROGRESS :
      NIGHTLY_DISPOSITION.FAILED_EXECUTION,
    phaseReason: inOpenWindow ? NIGHTLY_DISPOSITION.IN_PROGRESS : EXECUTION_INTERRUPTED_REASON,
    phaseOutcome: inOpenWindow ? NIGHTLY_PHASE_DISPOSITION.OUTSTANDING : PHASE_OUTCOME_ERROR,
    deliveryDisposition: inOpenWindow ? NIGHTLY_DELIVERY_DISPOSITION.NOT_DELIVERED :
      NIGHTLY_DELIVERY_DISPOSITION.NOT_APPLICABLE,
  });
}

/**
 * Build the concise structured per-night visibility summary for one Stockholm date.
 * @param {Object} options
 * @param {Object} [proofContext] Shared by the coverage status reader for one evaluation.
 * @return {Object}
 */
export function buildNightlySummary(options, proofContext) {
  const opts = summaryOptionsWithDefaults(options);
  const {date, controllerAccess} = opts;
  const ctx = resolveNightlyContext(opts, proofContext);
  if (!opts.admission && controllerAccess &&
      controllerAccess.state !== NIGHTLY_CONTROLLER_STATE.COMMISSIONED) {
    return buildIncompleteNightSummary({
      date, admission: null, ctx, repoRoot: opts.repoRoot, workers: opts.workers,
      physicalHostsRequired: opts.physicalHostsRequired,
      executionDisposition: controllerAccess.state, phaseReason: controllerAccess.reason,
      phaseOutcome: NIGHTLY_PHASE_DISPOSITION.OUTSTANDING,
      deliveryDisposition: NIGHTLY_DELIVERY_DISPOSITION.NOT_APPLICABLE,
    });
  }
  const admissionResult = opts.admission ? readOutcome(PRESENT_STATE, opts.admission) :
    optionalRead(() => readNightlyAdmission(opts.admissionDirectory, date, opts.admissionUid));
  if (admissionResult.state !== PRESENT_STATE) {
    const missing = admissionResult.state === MISSING_STATE;
    return buildIncompleteNightSummary({
      date, admission: null, ctx, repoRoot: opts.repoRoot, workers: opts.workers,
      physicalHostsRequired: opts.physicalHostsRequired,
      executionDisposition: missing ? NIGHTLY_DISPOSITION.MISSED_ADMISSION :
        NIGHTLY_DISPOSITION.FAILED_EXECUTION,
      phaseReason: missing ? NIGHTLY_DISPOSITION.MISSED_ADMISSION : EXECUTION_INTERRUPTED_REASON,
      phaseOutcome: missing ? NIGHTLY_DISPOSITION.MISSED_ADMISSION : PHASE_OUTCOME_ERROR,
      deliveryDisposition: NIGHTLY_DELIVERY_DISPOSITION.NOT_APPLICABLE,
    });
  }
  const admission = admissionResult.record;
  const evidenceResult = opts.observation ? readOutcome(PRESENT_STATE, opts.observation) :
    optionalRead(() =>
      nightlyPublicEvidence(admission, opts.observationsDirectory, opts.observerUid));
  if (evidenceResult.state !== PRESENT_STATE) {
    return summarizeMissingObservation({
      date, admission, evidenceState: evidenceResult.state, ctx, opts,
    });
  }
  return buildObservedNightSummary({
    date, admission, publicEvidence: evidenceResult.record, ctx, opts,
  });
}

/**
 * Format a concise human-readable per-night summary block.
 * @param {Object} summary
 * @return {string}
 */
export function formatNightlySummary(summary) {
  const cleanAge = summary.lastCleanProofAgeHours === null ? LABEL_UNKNOWN :
    `${summary.lastCleanProofAgeHours}h`;
  const qualifiedAge = summary.lastQualifiedProofAgeHours === null ? LABEL_UNKNOWN :
    `${summary.lastQualifiedProofAgeHours}h`;
  const phaseParts = NIGHTLY_EXECUTION_PHASES.map((name) =>
    `${name}=${summary.phases[name].disposition}(${summary.phases[name].reason})`);
  const probeParts = summary.convergenceProbes.probes.map((probe) =>
    `${path.basename(probe.path)}=${probe.disposition}`);
  const lines = [
    `${HEADER_PREFIX}${summary.date} sha=${summary.sha ?? LABEL_NONE} ` +
      `disposition=${summary.disposition} execution=${summary.executionDisposition} ` +
      `delivery=${summary.delivery.disposition}`,
    `${LINE_INDENT}proofAge: clean=${cleanAge} qualified=${qualifiedAge} ` +
      `outstandingBehavioralPaths=${summary.outstandingChanges.behavioralPathCount ?? LABEL_UNKNOWN} ` +
      `deferredWitnesses=${summary.deferredWitnesses.outstandingCount}`,
    `${LINE_INDENT}phases: ${phaseParts.join(COMMA_SPACE)}`,
    `${LINE_INDENT}cleanup: ${summary.cleanup.disposition}(${summary.cleanup.reason})`,
    `${LINE_INDENT}convergenceProbes: ${probeParts.join(COMMA_SPACE)}`,
  ];
  if (summary.firstFailures.length > 0) {
    const listed = summary.firstFailures.map((item) =>
      `${item.phase}:${item.identity}(${item.failureClass ?? LABEL_UNKNOWN})`);
    lines.push(`${LINE_INDENT}firstFailures: ${listed.join(SPACE)}`);
  }
  return lines.join(NEWLINE) + NEWLINE;
}

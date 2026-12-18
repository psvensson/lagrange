#!/usr/bin/env node
// Emit a compact CI execution summary on every outcome and bounded, scrubbed
// first-attempt failure details whenever ANY attempt failed (even after retry).
// Consumes the canonical admission validator (`executionReportProblems`) and
// inherited qualification counts so summary verdicts never disagree with the
// gate validator. Zero external dependencies (Node built-ins only).

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {isDirectExecution} from '../entrypoint-identity.js';
import {resolveProof as defaultResolveProof} from '../proof-authority.js';
import {collectInheritedQualifications} from '../release-proof-obligations.js';
import {invocationIdentityOfResult} from '../test-execution-invocation-plan.js';
import {
  EXECUTION_PROBLEM, EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_PATH, RETRY_POLICY,
  executionReportProblems, readExecutionReport, readExecutionRuns,
} from '../test-execution-report.js';
import {scrubDiagnosticExcerpt} from '../test-retry-policy.js';

const UTF8 = 'utf8';
const NEWLINE = '\n';
const SUMMARY_OUTPUT_PATH = 'test-output/reports/ci-execution-summary.json';
const FAILURE_DETAILS_OUTPUT_PATH = 'test-output/reports/ci-attempt-failure-details.json';
const SUMMARY_SCHEMA = 'lagrange-ci-execution-summary/v1';
const DETAILS_SCHEMA = 'lagrange-ci-attempt-failure-details/v1';
const MAX_FAILURE_DETAILS = 50;
const MAX_EXCERPT_CHARS = 2048;
const VERDICT_PASSED = 'passed';
const VERDICT_QUALIFIED = 'passed-qualified';
const VERDICT_FAILED = 'failed';
const VERDICT_INCOMPLETE = 'incomplete';
const VERDICT_ABSENT = 'absent';
const NO_PROBLEMS = Object.freeze([]);
const NO_INHERITED = Object.freeze([]);
const LABEL_UNKNOWN = 'unknown';
const LABEL_RECOVERED = 'recovered-on-retry';
const LABEL_NO_FAILURE_LINE = 'no failure line';
const HEADING_FAILURES = '#### First-attempt failures (preserved even after retry)';
const HEADING_REFUSALS = '#### Admission refusals';
const SECTIONS_ONLY_DETAIL = 'sections-only diagnostic: validated execution report unavailable';
const FLAG_ROOT = '--root';
const FLAG_REPORT = '--report';
const FLAG_SECTIONS = '--sections';
const FLAG_SUMMARY_OUT = '--summary-out';
const FLAG_DETAILS_OUT = '--details-out';
const GITHUB_OUTPUT_ENV = 'GITHUB_OUTPUT';
const GITHUB_STEP_SUMMARY_ENV = 'GITHUB_STEP_SUMMARY';
const PROVEN_OUTCOME = 'proven';

const arrayPush = Function.call.bind(Array.prototype.push);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayFind = Function.call.bind(Array.prototype.find);

function readBoundedFileExcerpt(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return null;
  const fullPath = path.isAbsolute(relativePath) ? relativePath : path.resolve(root, relativePath);
  try {
    return scrubDiagnosticExcerpt(fs.readFileSync(fullPath, UTF8), MAX_EXCERPT_CHARS);
  } catch {
    return null;
  }
}

function scrubTextList(values) {
  if (!Array.isArray(values)) return [];
  return arrayMap(values, (entry) =>
    scrubDiagnosticExcerpt(String(entry ?? ''), MAX_EXCERPT_CHARS) ?? '');
}

function findRetryReason(attempts, first) {
  const withReason = arrayFind(attempts, (entry) =>
    typeof entry?.retryReason === 'string' && entry.retryReason.length > 0);
  if (withReason) return withReason.retryReason;
  return typeof first?.retryReason === 'string' && first.retryReason.length > 0 ?
    first.retryReason : null;
}

function buildFirstFailureDetail(file, finalOk, attempts, first, root) {
  const outputFile = first?.evidenceLocation?.outputFile ?? first?.outputFile ?? null;
  const stderrFile = first?.evidenceLocation?.stderrFile ?? first?.stderrFile ?? null;
  const rawFailureLine = typeof first?.firstFailureLine === 'string' ?
    first.firstFailureLine : null;
  const outputExcerpt = readBoundedFileExcerpt(root, outputFile) ??
    scrubDiagnosticExcerpt(first?.failureExcerpt ?? null, MAX_EXCERPT_CHARS);
  return {
    file,
    finalOk,
    attemptCount: attempts.length,
    invocation: first?.invocation ?? null,
    firstAttempt: {
      attempt: first?.attempt ?? 1,
      failureClass: first?.failureClass ?? null,
      timestamp: first?.timestamp ?? null,
      host: first?.host ?? null,
      exitCode: first?.status ?? first?.exitCode ?? null,
      signal: first?.signal ?? null,
      firstFailureLine: rawFailureLine === null ? null :
        scrubDiagnosticExcerpt(rawFailureLine, MAX_EXCERPT_CHARS),
      reasons: scrubTextList(first?.reasons),
      retryReason: findRetryReason(attempts, first),
      outputFile,
      stderrFile,
      outputExcerpt,
      stderrExcerpt: readBoundedFileExcerpt(root, stderrFile),
    },
  };
}

function accumulateInvocationRecord(byInvocation, item, run, sha) {
  if (!item?.file) return;
  const derived = invocationIdentityOfResult(item, run, sha);
  const key = derived.invocationId;
  const existing = byInvocation.get(key) ?? {
    file: item.file, finalOk: false, invocation: item.invocation ?? derived,
    attempts: [], firstFailed: null,
  };
  const attempts = Array.isArray(item.attempts) ? item.attempts : [];
  existing.finalOk = item.ok === true;
  if (item.invocation) existing.invocation = item.invocation;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    arrayPush(existing.attempts, attempt);
    if (attempt?.ok !== true && existing.firstFailed === null) {
      existing.firstFailed = {...attempt, invocation: item.invocation ?? existing.invocation};
    }
  }
  if (item.ok !== true && attempts.length === 0 && existing.firstFailed === null) {
    existing.firstFailed = {
      attempt: 1, ok: false, reasons: [], invocation: item.invocation ?? existing.invocation,
    };
  }
  byInvocation.set(key, existing);
}

function gatherRunDiagnostics(runs, root, sha) {
  const byInvocation = new Map();
  runs.forEach((run) => {
    const items = run?.complete === true ? (run.results ?? []) : (run?.settled ?? []);
    items.forEach((item) => accumulateInvocationRecord(byInvocation, item, run, sha));
  });
  const state = {executed: byInvocation.size, failedFiles: 0, passedOnRetry: 0, details: []};
  for (const record of byInvocation.values()) {
    if (!record.finalOk) state.failedFiles += 1;
    else if (record.firstFailed !== null) state.passedOnRetry += 1;
    if (record.firstFailed !== null && state.details.length < MAX_FAILURE_DETAILS) {
      arrayPush(state.details, buildFirstFailureDetail(
        record.file, record.finalOk, record.attempts, record.firstFailed, root,
      ));
    }
  }
  return state;
}

function resolveInheritedDiagnostics(validReport, options, root, sha) {
  const direct = Array.isArray(options.inheritedQualification) ?
    options.inheritedQualification :
    (Array.isArray(validReport?.inheritedQualification) ? validReport.inheritedQualification : []);
  if (direct.length > 0) return {entries: direct, problems: []};
  const reused = Array.isArray(validReport?.reusedProofs) ? validReport.reusedProofs : [];
  if (reused.length === 0) return {entries: [], problems: []};
  const resolver = typeof options.resolveProof === 'function' ?
    options.resolveProof :
    ((query) => defaultResolveProof({proofId: query.proofId, sha: query.sha, cwd: root}));
  const cited = [];
  const problems = [];
  for (const ref of reused) {
    const resolved = resolver({
      proofId: ref?.proofId, sha: ref?.baseSha ?? sha, objectSha: ref?.objectSha,
    });
    if (resolved?.outcome !== PROVEN_OUTCOME ||
        (ref?.objectSha && resolved.objectSha && resolved.objectSha !== ref.objectSha)) {
      arrayPush(problems, {
        code: EXECUTION_PROBLEM.REUSED_PROOF_UNPROVEN,
        detail: `${ref?.proofId ?? LABEL_UNKNOWN} ${ref?.objectSha ?? LABEL_UNKNOWN}`,
      });
      continue;
    }
    arrayPush(cited, {
      proofId: ref.proofId,
      objectSha: resolved.objectSha ?? ref.objectSha,
      subjectSha: resolved.provenBy ?? ref.baseSha ?? sha,
      receipt: resolved.receipt,
    });
  }
  return {entries: collectInheritedQualifications(cited), problems};
}

function evaluateValidReportDecision({validReport, stats, options, root, sha}) {
  const admission = executionReportProblems(validReport, {
    sha: options.sha ?? validReport.candidate?.sha ?? null,
    tree: options.tree ?? validReport.candidate?.tree ?? null,
    identity: options.identity ?? null,
    retryPolicy: options.retryPolicy ?? RETRY_POLICY.ADMIT_QUALIFIED,
    requiredFiles: options.requiredFiles ?? [],
    requiredInvocations: options.requiredInvocations ?? [],
    allowDelta: options.allowDelta ?? Boolean(validReport.deltaContinuation),
    allowPlacement: options.allowPlacement !== false,
    requireClean: options.requireClean ?? (validReport.candidate?.clean === true),
    root,
    dispositions: options.dispositions ?? null,
  });
  const inherited = resolveInheritedDiagnostics(validReport, options, root, sha);
  const problems = [...admission.problems, ...inherited.problems];
  const ownPassedOnRetry = admission.qualification.length;
  const inheritedPassedOnRetry = inherited.entries.length;
  const ownResult = problems.length > 0 ? VERDICT_FAILED :
    (ownPassedOnRetry > 0 ? VERDICT_QUALIFIED : VERDICT_PASSED);
  const effectiveVerdict = ownResult === VERDICT_FAILED ? VERDICT_FAILED :
    (ownResult === VERDICT_QUALIFIED || inheritedPassedOnRetry > 0 ?
      VERDICT_QUALIFIED : VERDICT_PASSED);
  return {
    proofAvailable: true,
    ownResult,
    effectiveVerdict,
    inheritedPassedOnRetry,
    inheritedFindings: inherited.entries,
    planned: admission.summary?.planned ?? validReport.planned?.length ?? 0,
    executed: admission.summary?.executed ?? stats.executed,
    passedOnRetry: ownPassedOnRetry,
    invocationLevel: admission.summary?.invocationLevel ?? null,
    admissionProblems: problems,
  };
}

function evaluateAdmissionDecision({rawReport, validReport, runs, stats, options, root, sha}) {
  let decision;
  if (validReport !== null) {
    decision = evaluateValidReportDecision({validReport, stats, options, root, sha});
  } else if (rawReport !== null) {
    const admission = executionReportProblems(rawReport, {root});
    decision = {
      proofAvailable: false,
      ownResult: VERDICT_FAILED,
      effectiveVerdict: VERDICT_FAILED,
      inheritedPassedOnRetry: 0,
      inheritedFindings: NO_INHERITED,
      planned: 0,
      executed: stats.executed,
      passedOnRetry: stats.passedOnRetry,
      invocationLevel: null,
      admissionProblems: admission.problems,
    };
  } else if (runs.length === 0) {
    decision = {
      proofAvailable: false,
      ownResult: VERDICT_ABSENT,
      effectiveVerdict: VERDICT_ABSENT,
      inheritedPassedOnRetry: 0,
      inheritedFindings: NO_INHERITED,
      planned: 0,
      executed: 0,
      passedOnRetry: 0,
      invocationLevel: null,
      admissionProblems: NO_PROBLEMS,
    };
  } else {
    const sectionsVerdict = stats.failedFiles > 0 ? VERDICT_FAILED : VERDICT_INCOMPLETE;
    decision = {
      proofAvailable: false,
      ownResult: sectionsVerdict,
      effectiveVerdict: sectionsVerdict,
      inheritedPassedOnRetry: 0,
      inheritedFindings: NO_INHERITED,
      planned: 0,
      executed: stats.executed,
      passedOnRetry: stats.passedOnRetry,
      invocationLevel: null,
      admissionProblems: [{code: EXECUTION_PROBLEM.REPORT_ABSENT, detail: SECTIONS_ONLY_DETAIL}],
    };
  }
  return decision;
}

function buildSummaryMarkdown(summary) {
  const lines = [
    `### Execution Summary (${summary.effectiveVerdict})`,
    `- Candidate SHA: \`${summary.sha ?? LABEL_UNKNOWN}\``,
    `- Own result: \`${summary.ownResult}\` | Effective verdict: \`${summary.effectiveVerdict}\``,
    `- Planned: ${summary.planned} | Executed: ${summary.executed} | Failed: ${summary.failed}` +
      ` | Retried-pass: ${summary.passedOnRetry}` +
      ` | Inherited retried-pass: ${summary.inheritedPassedOnRetry}`,
  ];
  if (summary.admissionProblems.length > 0) {
    arrayPush(lines, '', HEADING_REFUSALS);
    summary.admissionProblems.forEach((entry) => {
      arrayPush(lines, `- \`${entry.code}\`: ${entry.detail}`);
    });
  }
  if (summary.firstFailures.length > 0) {
    arrayPush(lines, '', HEADING_FAILURES);
    summary.firstFailures.forEach((entry) => {
      const statusLabel = entry.finalOk ? LABEL_RECOVERED : VERDICT_FAILED;
      arrayPush(lines,
        `- \`${entry.file}\` (${statusLabel}, class=\`${entry.failureClass ?? LABEL_UNKNOWN}\`): ` +
        `${entry.firstFailureLine ?? LABEL_NO_FAILURE_LINE}`);
    });
  }
  return `${arrayJoin(lines, NEWLINE)}${NEWLINE}`;
}

function toSummaryFailureEntry(entry) {
  return {
    file: entry.file,
    finalOk: entry.finalOk,
    attemptCount: entry.attemptCount,
    failureClass: entry.firstAttempt.failureClass,
    firstFailureLine: entry.firstAttempt.firstFailureLine,
    reasons: entry.firstAttempt.reasons,
    retryReason: entry.firstAttempt.retryReason,
  };
}

function writeGithubOutputs(summary, env) {
  if (env[GITHUB_OUTPUT_ENV]) {
    fs.appendFileSync(env[GITHUB_OUTPUT_ENV],
      `any_attempt_failed=${summary.anyAttemptFailed}${NEWLINE}` +
      `effective_verdict=${summary.effectiveVerdict}${NEWLINE}`, UTF8);
  }
  if (env[GITHUB_STEP_SUMMARY_ENV]) {
    fs.appendFileSync(env[GITHUB_STEP_SUMMARY_ENV], buildSummaryMarkdown(summary), UTF8);
  }
}

export function emitCiExecutionSummary(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const reportPath = path.resolve(root, options.reportPath || EXECUTION_REPORT_PATH);
  const rawReport = readExecutionReport(reportPath);
  const validReport = rawReport && typeof rawReport === 'object' && Array.isArray(rawReport.runs) ?
    rawReport : null;
  const runs = validReport ? validReport.runs :
    readExecutionRuns(path.resolve(root, options.sectionsPath || EXECUTION_SECTIONS_PATH));
  const sha = options.sha ?? validReport?.candidate?.sha ?? runs[0]?.checkout?.head ?? null;
  const stats = gatherRunDiagnostics(runs, root, sha);
  const decision = evaluateAdmissionDecision({
    rawReport, validReport, runs, stats, options, root, sha,
  });
  const summary = {
    schema: SUMMARY_SCHEMA,
    generatedAt: new Date().toISOString(),
    sha,
    proofAvailable: decision.proofAvailable,
    ownResult: decision.ownResult,
    inheritedPassedOnRetry: decision.inheritedPassedOnRetry,
    effectiveVerdict: decision.effectiveVerdict,
    invocationLevel: decision.invocationLevel,
    planned: decision.planned,
    executed: decision.executed,
    failed: stats.failedFiles,
    passedOnRetry: decision.passedOnRetry,
    anyAttemptFailed: stats.details.length > 0,
    admissionProblems: decision.admissionProblems,
    firstFailures: arrayMap(stats.details, toSummaryFailureEntry),
    ...(decision.inheritedFindings.length > 0 ?
      {inheritedFindings: decision.inheritedFindings} : {}),
  };
  const summaryOut = path.resolve(root, options.summaryOut || SUMMARY_OUTPUT_PATH);
  fs.mkdirSync(path.dirname(summaryOut), {recursive: true});
  fs.writeFileSync(summaryOut, `${JSON.stringify(summary, null, 2)}${NEWLINE}`, UTF8);
  const detailsOut = path.resolve(root, options.detailsOut || FAILURE_DETAILS_OUTPUT_PATH);
  let writtenDetails = null;
  if (stats.details.length > 0) {
    fs.mkdirSync(path.dirname(detailsOut), {recursive: true});
    const payload = {
      schema: DETAILS_SCHEMA,
      generatedAt: summary.generatedAt,
      sha: summary.sha,
      truncated: stats.details.length >= MAX_FAILURE_DETAILS,
      entries: stats.details,
    };
    fs.writeFileSync(detailsOut, `${JSON.stringify(payload, null, 2)}${NEWLINE}`, UTF8);
    writtenDetails = detailsOut;
  }
  writeGithubOutputs(summary, options.env || process.env);
  return {summary, summaryOut, detailsOut: writtenDetails};
}

function parseCli(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === FLAG_ROOT) options.root = argv[++index];
    else if (arg === FLAG_REPORT) options.reportPath = argv[++index];
    else if (arg === FLAG_SECTIONS) options.sectionsPath = argv[++index];
    else if (arg === FLAG_SUMMARY_OUT) options.summaryOut = argv[++index];
    else if (arg === FLAG_DETAILS_OUT) options.detailsOut = argv[++index];
  }
  return options;
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const result = emitCiExecutionSummary(parseCli(process.argv.slice(2)));
  process.stdout.write(
    `[ci-execution-summary] verdict=${result.summary.effectiveVerdict} ` +
    `anyAttemptFailed=${result.summary.anyAttemptFailed} ` +
    `summary=${result.summaryOut}${NEWLINE}`,
  );
}

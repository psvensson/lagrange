#!/usr/bin/env node
// Emit a compact CI execution summary on every outcome and bounded, scrubbed
// first-attempt failure details whenever ANY attempt failed (even after retry).
// Zero external dependencies (Node built-ins only).

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {isDirectExecution} from '../entrypoint-identity.js';
import {
  EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_PATH, readExecutionReport, readExecutionRuns,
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
const VERDICT_ABSENT = 'absent';
const TEST_EXECUTION_OBLIGATION = 'test-execution';
const LABEL_UNKNOWN = 'unknown';
const LABEL_RECOVERED = 'recovered-on-retry';
const LABEL_NO_FAILURE_LINE = 'no failure line';
const HEADING_FAILURES = '#### First-attempt failures (preserved even after retry)';
const FLAG_ROOT = '--root';
const FLAG_REPORT = '--report';
const FLAG_SECTIONS = '--sections';
const FLAG_SUMMARY_OUT = '--summary-out';
const FLAG_DETAILS_OUT = '--details-out';
const GITHUB_OUTPUT_ENV = 'GITHUB_OUTPUT';
const GITHUB_STEP_SUMMARY_ENV = 'GITHUB_STEP_SUMMARY';

const arrayPush = Function.call.bind(Array.prototype.push);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayFind = Function.call.bind(Array.prototype.find);
const arraySome = Function.call.bind(Array.prototype.some);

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

function accumulateFileRecord(byFile, item) {
  if (!item?.file) return;
  const existing = byFile.get(item.file) ?? {
    file: item.file, finalOk: false, invocation: null, attempts: [], firstFailed: null,
  };
  const attempts = Array.isArray(item.attempts) ? item.attempts : [];
  existing.finalOk = item.ok === true;
  if (item.invocation && existing.invocation === null) existing.invocation = item.invocation;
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
  byFile.set(item.file, existing);
}

function gatherRunDiagnostics(runs, root) {
  const byFile = new Map();
  runs.forEach((run) => {
    const items = run?.complete === true ? (run.results ?? []) : (run?.settled ?? []);
    items.forEach((item) => accumulateFileRecord(byFile, item));
  });
  const state = {executed: byFile.size, failedFiles: 0, passedOnRetry: 0, details: []};
  for (const record of byFile.values()) {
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

function hasUnforgivenFailedCommand(report, stats) {
  if (!Array.isArray(report?.commands)) return false;
  const hasContinuation = Boolean(report.continuation || report.deltaContinuation);
  const failedCommands = arrayFilter(report.commands, (cmd) => cmd?.exitStatus !== 0);
  if (failedCommands.length === 0) return false;
  if (!hasContinuation || stats.failedFiles > 0) return true;
  return arraySome(failedCommands, (cmd) => cmd?.obligation !== TEST_EXECUTION_OBLIGATION);
}

function resolveVerdict(report, runs, stats) {
  if (!report && runs.length === 0) return VERDICT_ABSENT;
  const anyRunIncomplete = arrayFilter(runs, (run) => run?.complete !== true).length > 0;
  if (stats.failedFiles > 0 || hasUnforgivenFailedCommand(report, stats) || anyRunIncomplete) {
    return VERDICT_FAILED;
  }
  if (stats.passedOnRetry > 0) return VERDICT_QUALIFIED;
  return VERDICT_PASSED;
}

function buildSummaryMarkdown(summary) {
  const lines = [
    `### Execution Summary (${summary.effectiveVerdict})`,
    `- Candidate SHA: \`${summary.sha ?? LABEL_UNKNOWN}\``,
    `- Own result: \`${summary.ownResult}\` | Effective verdict: \`${summary.effectiveVerdict}\``,
    `- Planned: ${summary.planned} | Executed: ${summary.executed} | Failed: ${summary.failed}` +
      ` | Retried-pass: ${summary.passedOnRetry}`,
  ];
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
  const report = readExecutionReport(reportPath);
  const validReport = report && typeof report === 'object' && Array.isArray(report.runs) ?
    report : null;
  const runs = validReport ? validReport.runs :
    readExecutionRuns(path.resolve(root, options.sectionsPath || EXECUTION_SECTIONS_PATH));
  const stats = gatherRunDiagnostics(runs, root);
  const ownResult = resolveVerdict(validReport, runs, stats);
  const summary = {
    schema: SUMMARY_SCHEMA,
    generatedAt: new Date().toISOString(),
    sha: validReport?.candidate?.sha ?? runs[0]?.checkout?.head ?? null,
    ownResult,
    inheritedPassedOnRetry: 0,
    effectiveVerdict: ownResult,
    planned: validReport?.planned?.length ?? 0,
    executed: stats.executed,
    failed: stats.failedFiles,
    passedOnRetry: stats.passedOnRetry,
    anyAttemptFailed: stats.details.length > 0,
    firstFailures: arrayMap(stats.details, toSummaryFailureEntry),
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

/**
 * The test execution report: the one machine-readable account of what a proof
 * run executed, written by the runner side and validated by the proof
 * authority before any passing receipt is minted (proof-receipt-bound-to-
 * validated-execution).
 *
 * A report is assembled from runner SECTIONS. Every scripts/run-test-files.js
 * process whose environment names a sections file (EXECUTION_SECTIONS_ENV)
 * appends one `start` line before it runs anything - the checkout it runs in
 * and the files it was given - and one `end` line after its last attempt:
 * every file's result with its assertion count, every attempt of a retried
 * file, and the exit status. A start without its end is a truncated run.
 *
 * The producer (the release proof, the push gate, the local corpus) wraps the
 * sections with the candidate it set out to prove, the commands it ran with
 * their exit statuses, the planned corpus manifest and any durable proof it
 * lawfully reused. The authority recomputes every verdict from the per-file
 * results and the runs, never from a producer's summary. The ceiling: the
 * sections and the report are written by the producer's own processes and are
 * not signed, so the report is evidence the producer's run recorded, not an
 * attestation; the receipt's reportDigest is an audit pointer to it. The
 * planned manifest is the producer's (scripts/plan-test-lane.js
 * wholeCorpusFiles); the authority does not recompute it.
 *
 * A report may carry one CONTINUATION (execution-obligation-continuation) or,
 * for non-receipt-minting units, one DELTA CONTINUATION (`deltaContinuation`).
 * Exact-SHA receipts (`allowDelta: false`) always refuse delta reports.
 *
 * This module is the one owner of the schema, the writer and the validator.
 * It imports only node built-ins, git invocation, and its leaf continuation
 * module, so the runner, the producers and the authority can all hold it.
 */

import {THERMAL_SECTION, coveredThermalStop} from './test-execution-thermal.js';
import fs from 'node:fs';
import path from 'node:path';

import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {
  AUTOMATIC_RERUN_MAX_FILES, AUTOMATIC_RERUNS_PER_FILE, CLEARED_BY_CONTINUATION,
  CONTINUATION_COMMAND_LABEL, CONTINUATION_OUTCOME, CONTINUATION_REFUSAL,
  CONTINUATION_REFUSED_CODE, CONTINUATION_SIDE, CONTINUATION_TRIGGER,
  DELTA_CONTINUATION_COMMAND_LABEL, DELTA_NOT_RECEIPTABLE_CODE, RETRY_FAILED_ONCE_ENABLED,
  RETRY_FAILED_ONCE_ENV, TEST_EXECUTION_OBLIGATION, automaticRunIds, commandObligations,
  continuationOf as admittedContinuation, deltaAutomaticRunIds, deltaContinuationPlan,
  outstandingOf as outstandingOfRuns, settledResultsOf, spentBudget,
  upsertSettledResult,
} from './test-execution-continuation.js';
import {
  nonRetryableFailedFiles, normalizeAttemptRecord, reindexAttempts,
  retriedPassAdmissionProblems,
} from './test-retry-policy.js';
import {
  canonicalPlanSignature, collectInvocationResults, deriveIndependentInvocationPlan,
  formatInvocationLabel,
} from './test-execution-invocation-plan.js';
import {
  collectDeltaInvocationResults, deltaPlanRuns,
} from './test-execution-delta-invocations.js';
import {qualificationStructureProblems} from './release-proof-obligations.js';

const EXECUTION_REPORT_SCHEMA = 'lagrange-test-execution-report/v1';
const EXECUTION_SECTIONS_ENV = 'LAGRANGE_EXECUTION_REPORT';
const EXECUTION_SECTIONS_PATH = 'test-output/reports/execution-sections.ndjson';
const EXECUTION_REPORT_PATH = 'test-output/reports/execution-report.json';
const UTF8 = 'utf8';
const NEWLINE = '\n';
const FULL_SHA = /^[0-9a-f]{40}$/u;
const HEX_DIGEST = /^[0-9a-f]{64}$/u;
const SUMMARY_TOTAL_KEYS = Object.freeze([
  'planned', 'executed', 'assertions', 'runs', 'passedOnRetry',
]);

const TAP_ASSERTIONS_FAILED = 'TAP assertions failed (observed test point)';
// A gate section carries no run: the obligations a gate around a run executed
// itself, typed apart from its command's status (readGateSections).
const SECTION_KIND = Object.freeze({START: 'start', FILE: 'file', END: 'end', GATE: 'gate'});
const GIT_REV_PARSE = 'rev-parse';
// The fields a report cannot be read without, and how a problem names them.
const REPORT_FIELD = Object.freeze({
  CANDIDATE: 'candidate', PRODUCER: 'producer', COMMANDS: 'commands', PLANNED: 'planned',
  RUNS: 'runs', REUSED_PROOFS: 'reusedProofs',
});
const DETAIL = Object.freeze({
  NO_REPORT: 'no execution report',
  NOT_AN_OBJECT: 'the report is not a JSON object',
  EMPTY_PLAN: 'empty planned manifest',
  FIELD_SEPARATOR: ',',
  NO_IDENTITY: 'none',
  UNNAMED_COMMAND: 'command',
  UNKNOWN_HEAD: 'unknown',
});

// How a proof contract treats a file that failed and then passed on its one
// standalone retry. REFUSE: no receipt. ADMIT_QUALIFIED: a receipt that
// carries the qualification and is never a clean pass.
const RETRY_POLICY = Object.freeze({
  REFUSE: 'refuse',
  ADMIT_QUALIFIED: 'admit-qualified',
});

// Typed refusals. Each is a reason a passing receipt may not be minted.
const EXECUTION_PROBLEM = Object.freeze({
  REPORT_ABSENT: 'execution-report-absent',
  REPORT_MALFORMED: 'execution-report-malformed',
  REPORT_SCHEMA: 'execution-report-schema-mismatch',
  REPORT_PARTIAL: 'execution-report-partial',
  CANDIDATE_SHA_MISMATCH: 'execution-report-candidate-sha-mismatch',
  CANDIDATE_TREE_MISMATCH: 'execution-report-candidate-tree-mismatch',
  CANDIDATE_NOT_CLEAN: 'execution-report-candidate-not-clean',
  IDENTITY_MISMATCH: 'execution-report-identity-mismatch',
  COMMAND_FAILED: 'execution-report-command-failed',
  RUN_FAILED: 'execution-report-run-failed',
  RUN_TRUNCATED: 'execution-report-run-truncated',
  RUN_OTHER_CHECKOUT: 'execution-report-run-other-checkout',
  INVOCATION_IDENTITY_MISMATCH: 'execution-report-invocation-identity-mismatch',
  PLANNED_FILE_FAILED: 'execution-report-planned-file-failed',
  PLANNED_FILE_NOT_EXECUTED: 'execution-report-planned-file-not-executed',
  ZERO_ASSERTION_PASS: 'execution-report-zero-assertion-pass',
  PASSED_ON_RETRY: 'execution-report-passed-on-retry',
  RETRY_NOT_ADMISSIBLE: 'execution-report-retry-not-admissible',
  RETRY_BUDGET_EXCEEDED: 'execution-report-retry-budget-exceeded',
  REUSED_PROOF_UNPROVEN: 'execution-report-reused-proof-unproven',
  REUSED_PROOF_NOT_CITABLE: 'execution-report-reused-proof-not-citable',
  CONTINUATION_REFUSED: CONTINUATION_REFUSED_CODE,
  DELTA_NOT_RECEIPTABLE: DELTA_NOT_RECEIPTABLE_CODE,
});

// Structural validation messages for a proof receipt's execution payload.
const RECEIPT_STRUCTURE_PROBLEM = Object.freeze({
  EXECUTION_MISSING: 'receipt execution is missing',
  EXECUTION_DIGEST_INVALID: 'receipt execution is missing a valid reportDigest',
  EXECUTION_PRODUCER_MISSING: 'receipt execution is missing producer identity',
  QUALIFICATION_NOT_ARRAY: 'receipt execution qualification must be an array',
  SUMMARY_MISSING: 'receipt execution summary is missing',
  SUMMARY_TOTALS_MISSING: 'receipt execution summary is missing required execution totals',
  SUMMARY_COMMANDS_MISSING: 'receipt execution summary has no recorded passing commands',
  SUMMARY_REUSED_PROOFS_MISSING: 'receipt execution summary is missing reusedProofs list',
  SUMMARY_EMPTY_PLAN: 'receipt execution summary has no planned tests or reused proofs',
  SUMMARY_INCOMPLETE_RUN: 'receipt execution does not record a complete passing run',
  IDENTITY_REQUIRED: 'receipt identity is required for identity-reusable contract',
});

// --- writing (runner and producers) ----------------------------------------

function gitText(args, cwd) {
  const result = spawnGit(args, {cwd, encoding: UTF8, env: gitProcessEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe']});
  return result.status === 0 ? String(result.stdout).trim() : null;
}

/**
 * The checkout at cwd as a run records it: HEAD, its tree, and whether the
 * tracked bytes outside Solver records are exactly that commit's. The same
 * cleanliness the proof authority's release identity requires.
 * @param {string} cwd
 * @return {{head: string|null, tree: string|null, clean: boolean, root: string|null}}
 */
function describeCheckout(cwd) {
  const head = gitText([GIT_REV_PARSE, 'HEAD'], cwd);
  const root = gitText([GIT_REV_PARSE, '--show-toplevel'], cwd);
  if (!FULL_SHA.test(String(head)) || root === null) {
    return {head: null, tree: null, clean: false, root: null};
  }
  const status = gitText(['status', '--porcelain', '--untracked-files=no', '--', '.',
    ':!solve/'], root);
  return {head, tree: gitText([GIT_REV_PARSE, `${head}^{tree}`], root),
    clean: status === '', root};
}

/**
 * Start an empty sections file, replacing any earlier run's.
 * @param {string} file
 * @return {string}
 */
function openExecutionSections(file) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, '', UTF8);
  return file;
}

/**
 * Append one runner section line.
 * @param {string} file
 * @param {Object} section
 */
function appendExecutionSection(file, section) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.appendFileSync(file, `${JSON.stringify(section)}${NEWLINE}`, UTF8);
}

function attemptRecord(result, attempt) {
  return normalizeAttemptRecord(result, attempt, {retryReason: result?.retryReason ?? null});
}

function fileResultRecord(first, retry = null, invocation = null) {
  const attempts = [attemptRecord(first, 1)];
  if (retry) attempts.push(attemptRecord(retry, 2));
  const decisive = attempts[attempts.length - 1];
  return {
    file: first.file, ok: decisive.ok, assertions: decisive.assertions, attempts,
    ...(invocation ? {invocation} : {}),
  };
}

function readSectionLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, UTF8);
  } catch {
    return [];
  }
  const sections = [];
  for (const line of text.split(NEWLINE)) {
    if (line.trim() === '') continue;
    try {
      sections.push(JSON.parse(line));
    } catch {
      // A half-written line is not a section; its run then has no end.
    }
  }
  return sections;
}

function sectionFields(section, run) {
  if (section.kind === THERMAL_SECTION) return {thermalStop: section};
  if (section.kind === SECTION_KIND.START) {
    return {
      checkout: section.checkout ?? null, argv: section.argv ?? [],
      planned: section.planned ?? [], envelope: section.envelope ?? null,
      ...(section.invocationContext ? {invocationContext: section.invocationContext} : {}),
    };
  }
  if (section.kind === SECTION_KIND.FILE) {
    return {settled: upsertSettledResult(run.settled, section.result)};
  }
  if (section.kind === SECTION_KIND.END) {
    return {results: section.results ?? [], exitStatus: section.exitStatus, complete: true};
  }
  return {};
}

/**
 * Pair every runner's start with its end. A start without an end stays,
 * marked incomplete: it is the evidence of a truncated run, and the files it
 * settled before it was cut short stay with it.
 * @param {string} file
 * @return {Object[]}
 */
function readExecutionRuns(file) {
  const runs = new Map();
  for (const section of readSectionLines(file)) {
    if (typeof section?.runId !== 'string') continue;
    const run = runs.get(section.runId) || {runId: section.runId, complete: false};
    Object.assign(run, sectionFields(section, run));
    runs.set(section.runId, run);
  }
  return [...runs.values()];
}

function readGateSections(file) {
  return readSectionLines(file).filter((section) => section?.kind === SECTION_KIND.GATE);
}

/**
 * The report a producer writes: its candidate, commands, planned manifest,
 * reused proofs and the runs its sections recorded.
 * @param {{candidate: Object, producer: Object, commands: Object[],
 *   planned: string[], runs: Object[], reusedProofs?: Object[],
 *   continuation?: Object|null, deltaContinuation?: Object|null}} input
 * @return {Object}
 */
function buildExecutionReport({candidate, producer, commands, planned, runs,
  reusedProofs = [], continuation = null, deltaContinuation = null}) {
  return {
    schema: EXECUTION_REPORT_SCHEMA,
    candidate,
    producer,
    commands,
    planned: [...planned],
    reusedProofs: [...reusedProofs],
    runs,
    ...(continuation === null ? {} : {continuation}),
    ...(deltaContinuation === null ? {} : {deltaContinuation}),
  };
}

function writeExecutionReport(file, report) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}${NEWLINE}`, UTF8);
  return file;
}

/**
 * A report file that exists but cannot be read as JSON: named apart from an
 * absent one, so a corrupted report is never mistaken for a missing one.
 */
class MalformedExecutionReport {
  constructor(detail) {
    this.detail = detail;
  }
}

/**
 * Read a report file: null when there is no file, a MalformedExecutionReport
 * when it cannot be read or parsed.
 * @param {string} file
 * @return {Object|MalformedExecutionReport|null}
 */
function readExecutionReport(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, UTF8));
  } catch (error) {
    return new MalformedExecutionReport(error.message);
  }
}

// --- validation (the proof authority) --------------------------------------

function problem(code, detail) {
  return {code, detail};
}

function isList(value) {
  return Array.isArray(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isHexDigest(value) {
  return typeof value === 'string' && HEX_DIGEST.test(value);
}

function hasProducerIdentity(producer) {
  return isPlainObject(producer) && isNonEmptyString(producer.kind) &&
    isNonEmptyString(producer.id);
}

function partialFields(report) {
  const missing = [];
  if (!isPlainObject(report.candidate)) missing.push(REPORT_FIELD.CANDIDATE);
  if (!hasProducerIdentity(report.producer)) missing.push(REPORT_FIELD.PRODUCER);
  if (!isList(report.commands) || report.commands.length === 0 ||
      !report.commands.every((command) => isNonEmptyString(command?.label))) {
    missing.push(REPORT_FIELD.COMMANDS);
  }
  if (!isList(report.planned)) missing.push(REPORT_FIELD.PLANNED);
  if (!isList(report.runs)) missing.push(REPORT_FIELD.RUNS);
  if (!isList(report.reusedProofs)) missing.push(REPORT_FIELD.REUSED_PROOFS);
  return missing;
}

function shapeProblems(report) {
  if (report === null || report === undefined) {
    return [problem(EXECUTION_PROBLEM.REPORT_ABSENT, DETAIL.NO_REPORT)];
  }
  if (report instanceof MalformedExecutionReport) {
    return [problem(EXECUTION_PROBLEM.REPORT_MALFORMED, report.detail)];
  }
  if (typeof report !== 'object' || Array.isArray(report)) {
    return [problem(EXECUTION_PROBLEM.REPORT_MALFORMED, DETAIL.NOT_AN_OBJECT)];
  }
  if (report.schema !== EXECUTION_REPORT_SCHEMA) {
    return [problem(EXECUTION_PROBLEM.REPORT_SCHEMA, String(report.schema))];
  }
  const missing = partialFields(report);
  if (missing.length > 0) {
    return [problem(EXECUTION_PROBLEM.REPORT_PARTIAL, missing.join(DETAIL.FIELD_SEPARATOR))];
  }
  if (report.planned.length === 0 && report.reusedProofs.length === 0) {
    return [problem(EXECUTION_PROBLEM.REPORT_PARTIAL, DETAIL.EMPTY_PLAN)];
  }
  return [];
}

function identityProblems(candidate, identity) {
  if (!identity) return [];
  const carried = candidate.identity;
  if (carried?.algorithm === identity.algorithm && carried?.digest === identity.digest) {
    return [];
  }
  return [problem(EXECUTION_PROBLEM.IDENTITY_MISMATCH,
    `${carried?.digest ?? DETAIL.NO_IDENTITY} != ${identity.digest}`)];
}

function candidateProblems(candidate, {sha, tree, identity, requireClean = true}) {
  const problems = [];
  if (!FULL_SHA.test(String(candidate.sha)) || candidate.sha !== sha) {
    problems.push(problem(EXECUTION_PROBLEM.CANDIDATE_SHA_MISMATCH, `${candidate.sha} != ${sha}`));
  }
  if (!tree || candidate.tree !== tree) {
    problems.push(problem(EXECUTION_PROBLEM.CANDIDATE_TREE_MISMATCH,
      `${candidate.tree} != ${tree}`));
  }
  if (requireClean && candidate.clean !== true) {
    problems.push(problem(EXECUTION_PROBLEM.CANDIDATE_NOT_CLEAN, String(candidate.clean)));
  }
  return [...problems, ...identityProblems(candidate, identity)];
}

function commandProblems(commands, continuation) {
  return commands
    .filter((command) => command?.exitStatus !== 0 && !continuation.forgivenCommands.has(command))
    .map((command) => problem(EXECUTION_PROBLEM.COMMAND_FAILED,
      `${command?.label ?? DETAIL.UNNAMED_COMMAND} exited ${command?.exitStatus}`));
}

function runCheckoutProblem(run, sha, tree, requireClean = true) {
  const checkout = run?.checkout;
  const cleanOk = !requireClean || checkout?.clean === true;
  const treeOk = !tree || checkout?.tree === undefined || checkout?.tree === tree;
  if (checkout?.head === sha && cleanOk && treeOk) return [];
  return [problem(EXECUTION_PROBLEM.RUN_OTHER_CHECKOUT,
    `${run.runId} ran in ${checkout?.head ?? DETAIL.UNKNOWN_HEAD} (clean=${checkout?.clean})`)];
}

// Every run, complete or cut short, forgiven or not, is checked for where it
// ran: a forgiven run is forgiven its failure, never its identity.
function runProblems(report, sha, tree, continuation, allowPlacement, requireClean = true) {
  const {runs} = report;
  const problems = [];
  for (const run of runs) {
    if (!continuation.allowedPriorRuns.has(run?.runId)) {
      problems.push(...runCheckoutProblem(run, sha, tree, requireClean));
    }
    if (run?.complete !== true) {
      if (!continuation.forgivenRuns.has(run?.runId) &&
          !(allowPlacement && coveredThermalStop(run, report))) {
        problems.push(problem(EXECUTION_PROBLEM.RUN_TRUNCATED, String(run?.runId)));
      }
      continue;
    }
    if (run.exitStatus !== 0 && !continuation.forgivenRuns.has(run.runId)) {
      problems.push(problem(EXECUTION_PROBLEM.RUN_FAILED,
        `${run.runId} exited ${run.exitStatus}`));
    }
  }
  return problems;
}

function attemptsOf(result) {
  return isList(result?.attempts) ? result.attempts :
    [{ok: result?.ok === true, assertions: Number(result?.assertions) || 0}];
}

function mergedResult(file, results, continued = [], keepEarlierAttempts = true) {
  const deciding = continued.length > 0 ? continued.slice(-1) : results;
  const merged = {
    file,
    ok: deciding.every((result) => result?.ok === true),
    assertions: Math.min(...deciding.map((result) => Number(result?.assertions) || 0)),
    attempts: reindexAttempts(
      (keepEarlierAttempts ? [...results, ...continued] : continued).flatMap(attemptsOf)),
  };
  return continued.length > 0 && keepEarlierAttempts ?
    {...merged, clearedBy: CLEARED_BY_CONTINUATION} : merged;
}

function resolvedInvocationResults(runs, sha, continuation, inSubject) {
  const collected = collectInvocationResults({
    runs, sha, continuation, inSubject, settledResultsOf,
    laterSide: CONTINUATION_SIDE.LATER, earlierSide: CONTINUATION_SIDE.EARLIER,
    mismatchCode: EXECUTION_PROBLEM.INVOCATION_IDENTITY_MISMATCH, merge: mergedResult,
  });
  if (continuation.active && continuation.delta) {
    return {
      byInvocation: collectDeltaInvocationResults({
        runs, sha, continuation, inSubject, settledResultsOf,
        laterSide: CONTINUATION_SIDE.LATER, earlierSide: CONTINUATION_SIDE.EARLIER,
        merge: mergedResult,
      }),
      identityProblems: collected.identityProblems,
    };
  }
  return {
    byInvocation: collected.byInvocation,
    identityProblems: collected.identityProblems,
  };
}

// --- continuation (execution-obligation-continuation) ----------------------

function inSubjectCheckout(sha, tree = null, requireClean = true) {
  return (run) => runCheckoutProblem(run, sha, tree, requireClean).length === 0;
}

function outstandingObligations(report, {sha}) {
  if (report?.deltaContinuation && Array.isArray(report.deltaContinuation.executedFiles)) {
    const rounds = Array.isArray(report.deltaContinuation.rounds) ?
      report.deltaContinuation.rounds : [];
    const deltaPlanned = Array.isArray(report.deltaContinuation.executedInvocations) &&
      report.deltaContinuation.executedInvocations.length > 0 ?
      report.deltaContinuation.executedInvocations :
      report.deltaContinuation.executedFiles;
    return outstandingOfRuns({
      planned: deltaPlanned, runs: report.runs, sha,
      inSubject: inSubjectCheckout(sha),
      automatic: deltaAutomaticRunIds(rounds, {countFirstRound: true}),
      includeStartedRuns: true,
    });
  }
  return outstandingOfRuns({
    planned: report.planned, runs: report.runs, sha,
    inSubject: inSubjectCheckout(sha), automatic: automaticRunIds(report.continuation),
    includeStartedRuns: true,
  });
}

function continuationPlan(report, {sha, tree, planned, allowDelta = false, root = undefined}) {
  const refuse = (reason) => ({outcome: CONTINUATION_OUTCOME.REFUSED, reason});
  if (shapeProblems(report).length > 0) return refuse(CONTINUATION_REFUSAL.UNREADABLE);
  if (candidateProblems(report.candidate, {sha, tree}).length > 0 ||
      canonicalPlanSignature(report.planned, sha) !== canonicalPlanSignature(planned, sha)) {
    return refuse(CONTINUATION_REFUSAL.TREE_CHANGED);
  }
  const inSubject = inSubjectCheckout(sha);
  if (report.deltaContinuation !== undefined) {
    return deltaContinuationPlan(report, {
      sha, inSubject, allowDelta, root, outstanding: outstandingObligations,
    });
  }
  const owed = commandObligations(report, {inSubject});
  if (owed.untyped.length > 0) return refuse(CONTINUATION_REFUSAL.UNTYPED_OUTCOME);
  if (owed.obligations.length > 0) return refuse(CONTINUATION_REFUSAL.OBLIGATION_OUTSTANDING);
  const outstanding = outstandingObligations(report, {sha});
  if (outstanding.files.length === 0) return refuse(CONTINUATION_REFUSAL.COMPLETE);
  const spent = spentBudget(report, outstanding.failed, inSubject,
    {sha, failedInvocations: outstanding.failedInvocations});
  const blocked = nonRetryableFailedFiles(report.runs, outstanding.failed,
    {root, runFilter: inSubject});
  return {
    outcome: outstanding.failed.length > AUTOMATIC_RERUN_MAX_FILES ||
        spent.length > 0 || blocked.length > 0 ?
      CONTINUATION_OUTCOME.INVESTIGATE : CONTINUATION_OUTCOME.CONTINUE,
    ...outstanding, spent, blocked,
  };
}

// Green, yet some attempt in some run was not: a pass that needed a retry.
function retriedPass(result) {
  return result.ok === true && result.attempts.some((attempt) => attempt?.ok !== true);
}

function qualificationOf(result) {
  return {
    file: result.file,
    attempts: result.attempts.map((attempt) => ({...attempt})),
    ...(result.invocation ? {invocation: result.invocation} : {}),
    ...(result.clearedBy === undefined ? {} : {clearedBy: result.clearedBy}),
  };
}

function fileProblems(result, label, policy, qualification, retryOptions = {}) {
  if (!result) return [problem(EXECUTION_PROBLEM.PLANNED_FILE_NOT_EXECUTED, label)];
  if (result.ok !== true) return [problem(EXECUTION_PROBLEM.PLANNED_FILE_FAILED, label)];
  if (!(Number(result.assertions) > 0)) {
    return [problem(EXECUTION_PROBLEM.ZERO_ASSERTION_PASS, label)];
  }
  if (!retriedPass(result)) return [];
  if (policy === RETRY_POLICY.ADMIT_QUALIFIED) {
    const retryIssues = retriedPassAdmissionProblems(result, {
      maxFailedAttempts: retryOptions.maxFailedAttempts ?? AUTOMATIC_RERUNS_PER_FILE,
      root: retryOptions.root,
      dispositions: retryOptions.dispositions,
      retryNotAdmissibleCode: EXECUTION_PROBLEM.RETRY_NOT_ADMISSIBLE,
      retryBudgetExceededCode: EXECUTION_PROBLEM.RETRY_BUDGET_EXCEEDED,
    });
    if (retryIssues.length > 0) return retryIssues;
    qualification.push(qualificationOf(result));
    return [];
  }
  return [problem(EXECUTION_PROBLEM.PASSED_ON_RETRY, label)];
}

function corpusProblems(report, {
  sha, policy, requiredFiles, requiredInvocations, continuation, inSubject, retryOptions = {},
}) {
  const resolved = resolvedInvocationResults(report.runs, sha, continuation, inSubject);
  const planReport = continuation.active && continuation.delta ?
    {...report, runs: deltaPlanRuns(report.runs, continuation, settledResultsOf, report.planned)} :
    report;
  const plan = deriveIndependentInvocationPlan({
    report: planReport, sha, requiredFiles, requiredInvocations,
    includeStartedRuns: true,
  });
  const problems = [...resolved.identityProblems];
  const qualification = [];
  for (const obligation of plan.obligations) {
    const {identity} = obligation;
    const rawResult = resolved.byInvocation.get(identity.invocationId);
    const result = obligation.required && !obligation.planned ? undefined : rawResult;
    problems.push(...fileProblems(
      result, formatInvocationLabel(identity), policy, qualification, retryOptions,
    ));
  }
  const inRunRetriedCount = qualification.filter((entry) =>
    entry.clearedBy !== CLEARED_BY_CONTINUATION).length;
  if (policy === RETRY_POLICY.ADMIT_QUALIFIED &&
      inRunRetriedCount > AUTOMATIC_RERUN_MAX_FILES) {
    problems.push(problem(EXECUTION_PROBLEM.RETRY_BUDGET_EXCEEDED,
      `${inRunRetriedCount} in-run retried files > ${AUTOMATIC_RERUN_MAX_FILES}`));
  }
  return {problems, qualification, plan, resolved};
}

function summaryOf(report, corpus, continuation) {
  const executedMap = corpus.resolved.byInvocation;
  let assertions = 0;
  for (const result of executedMap.values()) assertions += Number(result?.assertions) || 0;
  return {
    planned: corpus.plan.plannedCount,
    executed: executedMap.size,
    assertions,
    runs: report.runs.length,
    invocationLevel: corpus.plan.level,
    commands: report.commands.filter((command) => !continuation.forgivenCommands.has(command))
      .map((command) => ({
        label: command.label,
        ...(Array.isArray(command.argv) ? {argv: [...command.argv]} : {}),
        exitStatus: command.exitStatus,
        ...(Array.isArray(command.children) ? {children: command.children} : {}),
      })),
    reusedProofs: report.reusedProofs.map((proof) => ({...proof})),
    passedOnRetry: corpus.qualification.length,
  };
}

function executionReportProblems(report, {sha, tree, identity = null,
  retryPolicy = RETRY_POLICY.REFUSE, requiredFiles = [], requiredInvocations = [],
  allowDelta = false, allowPlacement = false, requireClean = true,
  root = undefined, dispositions = null} = {}) {
  const shape = shapeProblems(report);
  if (shape.length > 0) return {problems: shape, qualification: [], summary: null};
  const inSubject = inSubjectCheckout(sha, tree, requireClean);
  const continuation = admittedContinuation(report, {inSubject, sha, allowDelta});
  const explicitRounds = continuation.active && Array.isArray(report.continuation?.rounds) ?
    report.continuation.rounds.filter(
      (round) => round?.trigger === CONTINUATION_TRIGGER.EXPLICIT,
    ).length : 0;
  const corpus = corpusProblems(report, {
    sha, policy: retryPolicy, requiredFiles, requiredInvocations, continuation, inSubject,
    retryOptions: {
      root, dispositions, maxFailedAttempts: AUTOMATIC_RERUNS_PER_FILE + explicitRounds,
    },
  });
  return {
    problems: [
      ...candidateProblems(report.candidate, {sha, tree, identity, requireClean}),
      ...commandProblems(report.commands, continuation),
      ...runProblems(report, sha, tree, continuation, allowPlacement, requireClean),
      ...continuation.problems,
      ...corpus.problems,
    ],
    qualification: corpus.qualification,
    summary: summaryOf(report, corpus, continuation),
  };
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function validSummaryCommand(command) {
  return isPlainObject(command) && isNonEmptyString(command.label) &&
    command.exitStatus === 0;
}

function citesContractProof(summary, contract) {
  return Array.isArray(summary?.reusedProofs) &&
    Array.isArray(contract?.citableProofs) &&
    summary.reusedProofs.some((cited) => contract.citableProofs.includes(cited?.proofId));
}

function summaryStructureProblems(summary, contract) {
  if (!isPlainObject(summary)) {
    return [RECEIPT_STRUCTURE_PROBLEM.SUMMARY_MISSING];
  }
  const problems = [];
  const hasTotals = SUMMARY_TOTAL_KEYS.every((key) => isNonNegativeInteger(summary[key]));
  if (!hasTotals) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.SUMMARY_TOTALS_MISSING);
  }
  if (!Array.isArray(summary.commands) || summary.commands.length === 0 ||
      !summary.commands.every(validSummaryCommand)) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.SUMMARY_COMMANDS_MISSING);
  }
  if (!Array.isArray(summary.reusedProofs)) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.SUMMARY_REUSED_PROOFS_MISSING);
  } else if (hasTotals && summary.planned === 0 && summary.reusedProofs.length === 0) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.SUMMARY_EMPTY_PLAN);
  } else if (hasTotals && contract && !citesContractProof(summary, contract) &&
      (summary.planned <= 0 || summary.executed < summary.planned ||
        summary.runs <= 0 || summary.assertions <= 0)) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.SUMMARY_INCOMPLETE_RUN);
  } else if (hasTotals && summary.planned > 0 &&
      (summary.executed < summary.planned || summary.runs <= 0 || summary.assertions <= 0)) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.SUMMARY_INCOMPLETE_RUN);
  }
  return problems;
}

function receiptIdentityProblems({contract, receipt, identity, mismatchMessage}) {
  const carried = receipt?.identity;
  if (contract?.identityReuse) {
    if (!isNonEmptyString(carried?.algorithm) || !isHexDigest(carried?.digest)) {
      return [RECEIPT_STRUCTURE_PROBLEM.IDENTITY_REQUIRED];
    }
    if (identity && (carried.algorithm !== identity.algorithm ||
        carried.digest !== identity.digest)) {
      return [mismatchMessage];
    }
  } else if (identity && carried && (carried.algorithm !== identity.algorithm ||
      carried.digest !== identity.digest)) {
    return [mismatchMessage];
  }
  return [];
}

/**
 * Validate the structural integrity of a proof receipt's `execution` payload
 * and its agreement with the receipt's `outcome` and contract retry policy.
 * @param {{execution: Object|null|undefined, outcome?: string, contract?: Object|null}} [input]
 * @return {string[]}
 */
function receiptExecutionStructureProblems({execution, outcome, contract} = {}) {
  if (!isPlainObject(execution)) {
    return [RECEIPT_STRUCTURE_PROBLEM.EXECUTION_MISSING];
  }
  const problems = [];
  if (!isHexDigest(execution.reportDigest)) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.EXECUTION_DIGEST_INVALID);
  }
  if (!hasProducerIdentity(execution.producer)) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.EXECUTION_PRODUCER_MISSING);
  }
  problems.push(...summaryStructureProblems(execution.summary, contract));
  if (execution.qualification !== undefined && !Array.isArray(execution.qualification)) {
    problems.push(RECEIPT_STRUCTURE_PROBLEM.QUALIFICATION_NOT_ARRAY);
  }
  problems.push(...qualificationStructureProblems({
    summary: execution.summary,
    qualification: execution.qualification,
    inheritedQualification: execution.inheritedQualification,
    outcome,
    contract,
    semanticsVersion: execution.semanticsVersion,
  }));
  return problems;
}

export {
  AUTOMATIC_RERUN_MAX_FILES,
  CONTINUATION_COMMAND_LABEL,
  CONTINUATION_OUTCOME,
  CONTINUATION_REFUSAL,
  CONTINUATION_TRIGGER,
  DELTA_CONTINUATION_COMMAND_LABEL,
  EXECUTION_PROBLEM,
  EXECUTION_REPORT_PATH,
  EXECUTION_REPORT_SCHEMA,
  EXECUTION_SECTIONS_ENV,
  EXECUTION_SECTIONS_PATH,
  RETRY_FAILED_ONCE_ENABLED,
  RETRY_FAILED_ONCE_ENV,
  RETRY_POLICY,
  SECTION_KIND,
  TAP_ASSERTIONS_FAILED,
  TEST_EXECUTION_OBLIGATION,
  appendExecutionSection,
  buildExecutionReport,
  citesContractProof,
  continuationPlan,
  describeCheckout,
  executionReportProblems,
  fileResultRecord,
  hasProducerIdentity,
  isHexDigest,
  isNonEmptyString,
  openExecutionSections,
  outstandingObligations,
  readExecutionReport,
  readExecutionRuns,
  readGateSections,
  receiptExecutionStructureProblems,
  receiptIdentityProblems,
  writeExecutionReport,
};

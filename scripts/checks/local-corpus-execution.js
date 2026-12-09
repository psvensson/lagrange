// The local corpus's execution: the rest of the corpus for one merged head,
// run in a fresh exact checkout through the corpus gate, as one more surface
// of the test-execution keeper (scripts/test-execution-retention.js). A red or
// interrupted run is retained, and the next run for the same head, planned set
// and environment re-runs only what it left outstanding; the authority's
// verdict on the composed report is the status. Its detached worker, state
// records and receipt stay with the publisher (scripts/publish-head.js).

import fs from 'node:fs';
import path from 'node:path';

import {
  SHADOW_PLAN_SCHEMA, SHADOW_RECONCILIATION_SCHEMA,
  planLocalCorpusShadow, reconcileLocalCorpusShadow,
} from '../execution-census/local-corpus-shadow-plan.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {LOCAL_CORPUS_REPORT, LOCAL_CORPUS_SUFFIX, localCorpusPlanned, writeLocalCorpusReport}
  from './local-corpus-observation.js';
import {waitForLoadHeadroomSync} from './wait-for-load-headroom.js';
import {
  EXECUTION_SECTIONS_ENV, TEST_EXECUTION_OBLIGATION, openExecutionSections,
  readExecutionReport, readExecutionRuns, readGateSections,
} from '../test-execution-report.js';
import {executeWithContinuation} from '../test-execution-retention.js';

const stringSplit = Function.call.bind(String.prototype.split);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arraySome = Function.call.bind(Array.prototype.some);
const UTF8 = 'utf8';
const NEWLINE = '\n';
const EMPTY_TEXT = '';
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const INHERIT_STDIO = 'inherit';
const LOCAL_CORPUS_RUNNER = 'scripts/run-classified-test-files.js';
const LOCAL_CORPUS_GATE = 'scripts/checks/push-gate-corpus-worktree.js';
const LOCAL_CORPUS_GATE_FLAG = '--gate';
const LOCAL_CORPUS_RUN_FLAG = '--run';
const LOCAL_CORPUS_SHELL = 'sh';
const LOCAL_CORPUS_SHELL_COMMAND = '-c';
// $1 the file list, $2 this node. The convergence probes follow, observed as
// the hosted canary observed them: their result never decides the verdict.
// The probes run with the execution sections off: observed, they are no part
// of the corpus the receipt rests on.
const LOCAL_CORPUS_RUN_SCRIPT =
  `"$2" ${LOCAL_CORPUS_RUNNER} --stdin < "$1"; status=$?; ` +
  `${EXECUTION_SECTIONS_ENV}= npm run -s test:convergence-probes || ` +
  'echo "local corpus: convergence probes red (observed, never the verdict)"; ' +
  'exit "$status"';
// The outstanding files one continuation round of the local corpus re-runs.
const LOCAL_CORPUS_ROUND_FILES = '.round.files';
// The range a merged head changed: its first parent to it. A continuation
// whose own owners it changed is not used.
const LOCAL_CORPUS_CHANGED = Object.freeze(['diff', '--name-only']);
const FIRST_PARENT = '^1';
const JSON_INDENT = 2;
const PRIOR_REPORT_PATTERN = /^([0-9a-f]{40})\.report\.json$/u;
const SHADOW_ERROR_FLAGS = Object.freeze({
  authoritative: false, mintsReceipt: false, skipsExecution: false,
});
const SHADOW_PLAN_ERROR_PREFIX = 'local corpus: shadow plan failed (ignored): ';
const SHADOW_RECONCILE_ERROR_PREFIX = 'local corpus: shadow reconciliation failed (ignored): ';
const NO_TIMESTAMP = -1;

// What a merged head changed, or null when git cannot say (then any
// continuation is refused as possibly changing its own owners).
function mergedHeadPaths(root, head) {
  const changed = spawnGit([...LOCAL_CORPUS_CHANGED, `${head}${FIRST_PARENT}`, head],
    {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  return changed?.status === EXIT_SUCCESS ?
    arrayFilter(stringSplit(String(changed.stdout), NEWLINE), (line) => line !== EMPTY_TEXT) :
    null;
}

// One run of the given file list in a fresh exact checkout of head, through
// the corpus gate; the last result is kept for the verdict's classification.
function localCorpusGate({root, head, run, attempt, now}, list, env) {
  attempt.args = [LOCAL_CORPUS_GATE, LOCAL_CORPUS_GATE_FLAG, head,
    LOCAL_CORPUS_RUN_FLAG, LOCAL_CORPUS_SHELL, LOCAL_CORPUS_SHELL_COMMAND,
    LOCAL_CORPUS_RUN_SCRIPT, LOCAL_CORPUS_SHELL, list, process.execPath];
  const startedAt = now();
  attempt.gated = run(process.execPath, attempt.args, {cwd: root, stdio: INHERIT_STDIO, env});
  const finishedAt = now();
  attempt.timing = {
    startedAt,
    finishedAt,
    durationMs: Math.max(EXIT_SUCCESS, finishedAt - startedAt),
  };
  return attempt.gated.status ?? EXIT_FAILURE;
}

function commandTiming(attempt) {
  const t = attempt.timing;
  if (!t || !Number.isFinite(t.startedAt) || !Number.isFinite(t.finishedAt) ||
      !Number.isFinite(t.durationMs)) return {};
  return {startedAt: t.startedAt, finishedAt: t.finishedAt, durationMs: t.durationMs};
}

// The commands one gate run executed, each its own obligation: the test
// execution (the runner's status and runs), when it ran, then every check the
// gate made of its exact checkout. A gate that ended without saying what it
// executed, or whose status what it said does not account for, is one command
// naming no obligation: untyped, never settled and never continued.
function gateCommands({status, runs, gate, attempt}) {
  const gated = attempt.gated || {};
  const command = {
    label: LOCAL_CORPUS_REPORT.LABEL,
    argv: [process.execPath, ...attempt.args],
    exitStatus: status,
    signal: gated.signal ?? null,
    errorCode: gated.error ? gated.error.code ?? null : null,
    ...commandTiming(attempt),
  };
  if (!gateAccountsFor(gate, status)) return [command];
  return [
    ...(gate.commandStatus === null ? [] : [{
      ...command,
      exitStatus: gate.commandStatus,
      obligation: TEST_EXECUTION_OBLIGATION,
      runs: Array.from(runs, (run) => run.runId),
    }]),
    ...Array.from(gate.checks, (check) => ({
      label: LOCAL_CORPUS_REPORT.LABEL,
      argv: command.argv,
      exitStatus: check?.ok === true ? EXIT_SUCCESS : EXIT_FAILURE,
      obligation: String(check?.obligation),
    })),
  ];
}

// Whether what the gate said it executed accounts for the status it ended
// with: a failed check fails it, otherwise the command's status is its own.
function gateAccountsFor(gate, status) {
  if (!Array.isArray(gate?.checks)) return false;
  const accounted = arraySome(gate.checks, (check) => check?.ok !== true) ? EXIT_FAILURE :
    gate.commandStatus ?? EXIT_FAILURE;
  return accounted === status;
}

// The local corpus's reported run (the keeper's contract): its sections, and
// the report it writes from them, composed onto a continued report.
function localCorpusReportedRun({root, base, head, coneOwed, attempt}) {
  return ({sectionsFile = `${base}${LOCAL_CORPUS_SUFFIX.SECTIONS}`, continued = null}, runUnit) => {
    const sections = openExecutionSections(sectionsFile);
    const status = runUnit({...process.env, [EXECUTION_SECTIONS_ENV]: sections});
    attempt.runs = readExecutionRuns(sections);
    writeLocalCorpusReport({
      root, base, head, runs: attempt.runs, coneOwed, continued,
      commands: gateCommands({
        status, runs: attempt.runs, gate: readGateSections(sections).at(-1), attempt,
      }),
    });
    return status;
  };
}

function writeShadowJson(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, JSON_INDENT)}${NEWLINE}`, UTF8);
}

function priorReportTimestamp(statePath, reportPath) {
  if (statePath && fs.existsSync(statePath)) {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, UTF8));
      const ts = Number.isFinite(state?.finishedAt) ? state.finishedAt : state?.startedAt;
      if (Number.isFinite(ts)) return ts;
    } catch {
      // Fall through to report mtime when state sidecar is unreadable.
    }
  }
  try {
    const mtime = fs.statSync(reportPath).mtimeMs;
    return Number.isFinite(mtime) ? mtime : NO_TIMESTAMP;
  } catch {
    return NO_TIMESTAMP;
  }
}

function findNewestPriorReport(stateDir, head) {
  if (!fs.existsSync(stateDir)) return null;
  let best = null;
  for (const name of fs.readdirSync(stateDir)) {
    const match = PRIOR_REPORT_PATTERN.exec(name);
    if (!match || match[1] === head) continue;
    const fromSha = match[1];
    const sourceReportPath = path.join(stateDir, name);
    const candidateState = path.join(stateDir, `${fromSha}${LOCAL_CORPUS_SUFFIX.STATE}`);
    const sourceStatePath = fs.existsSync(candidateState) ? candidateState : null;
    const ts = priorReportTimestamp(sourceStatePath, sourceReportPath);
    if (!best || ts > best.ts || (ts === best.ts && fromSha > best.fromSha)) {
      best = {fromSha, sourceReportPath, sourceStatePath, ts};
    }
  }
  return best;
}

function writeShadowPlanSidecar({root, head, base, planned, now}) {
  const sidecarPath = `${base}${LOCAL_CORPUS_SUFFIX.SHADOW_PLAN}`;
  try {
    const prior = findNewestPriorReport(path.dirname(base), head);
    const plan = planLocalCorpusShadow({
      root,
      fromSha: prior ? prior.fromSha : null,
      toSha: head,
      sourceReportPath: prior ? prior.sourceReportPath : null,
      sourceStatePath: prior ? prior.sourceStatePath : null,
      planned: [...planned],
      now: now(),
    });
    writeShadowJson(sidecarPath, plan);
    return plan;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${SHADOW_PLAN_ERROR_PREFIX}${detail}${NEWLINE}`);
    try {
      writeShadowJson(sidecarPath, {
        schema: SHADOW_PLAN_SCHEMA, ...SHADOW_ERROR_FLAGS, fromSha: null, toSha: head,
        error: detail,
      });
    } catch {
      // Sidecar write failure must never block or alter corpus execution.
    }
    return null;
  }
}

function writeShadowReconciliationSidecar({root, head, base, shadowPlan}) {
  const sidecarPath = `${base}${LOCAL_CORPUS_SUFFIX.SHADOW_RECONCILIATION}`;
  try {
    const actualReport = readExecutionReport(`${base}${LOCAL_CORPUS_SUFFIX.REPORT}`);
    const reconciliation = reconcileLocalCorpusShadow({shadowPlan, actualReport, root});
    writeShadowJson(sidecarPath, reconciliation);
    return reconciliation;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${SHADOW_RECONCILE_ERROR_PREFIX}${detail}${NEWLINE}`);
    try {
      writeShadowJson(sidecarPath, {
        schema: SHADOW_RECONCILIATION_SCHEMA, ...SHADOW_ERROR_FLAGS,
        fromSha: shadowPlan?.fromSha ?? null, toSha: head, error: detail,
      });
    } catch {
      // Sidecar write failure must never block or alter corpus execution.
    }
    return null;
  }
}

/**
 * Execute the local corpus of one head through the keeper: continue its
 * retained red when it can be continued (same-SHA only; exact-SHA receipt
 * required), otherwise run the files the publisher handed it whole, and write
 * its report beside its state.
 * @param {{root: string, head: string, base: string, coneOwed: boolean, run: Function,
 *   now: Function, waitForLoad?: Function}} subject
 * @return {{status: number, attempt: {args: string[], gated: Object|null, runs: Object[],
 *   timing: Object|null}}}
 */
export function executeLocalCorpus({root, head, base, coneOwed, run, now,
  waitForLoad = waitForLoadHeadroomSync}) {
  const attempt = {args: [], gated: null, runs: [], timing: null};
  const planned = localCorpusPlanned(base);
  const shadowPlan = writeShadowPlanSidecar({root, head, base, planned, now});
  const gate = (list, env) => localCorpusGate({root, head, run, attempt, now}, list, env);
  const status = executeWithContinuation({
    checkoutRoot: root,
    reportRoot: root,
    reportFile: `${base}${LOCAL_CORPUS_SUFFIX.REPORT}`,
    sha: head,
    prepared: true,
    plan: {changedPaths: mergedHeadPaths(root, head)},
    now,
    waitForLoad,
    log: (line) => process.stdout.write(line),
    runCone: (outstanding, {env}) => {
      fs.writeFileSync(`${base}${LOCAL_CORPUS_ROUND_FILES}`,
        `${arrayJoin(outstanding, NEWLINE)}${NEWLINE}`);
      return gate(`${base}${LOCAL_CORPUS_ROUND_FILES}`, env);
    },
  },
  localCorpusReportedRun({root, base, head, coneOwed, attempt}),
  {
    fullCorpus: true,
    allowDelta: false,
    label: LOCAL_CORPUS_REPORT.LABEL,
    planned,
    run: (env) => gate(`${base}${LOCAL_CORPUS_SUFFIX.FILES}`, env),
    outputs: null,
  });
  writeShadowReconciliationSidecar({root, head, base, shadowPlan});
  return {status, attempt};
}

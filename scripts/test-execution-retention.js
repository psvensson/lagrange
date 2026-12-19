// Resume only outstanding files on the same SHA after all non-test obligations pass.
// Non-receipt units can also rerun affected files on a corrected commit when
// the unaffected results have verified commit, tree, run and digest provenance.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {proofMachineryChanges} from './checks/proof-machinery.js';
import {
  LOAD_HEADROOM_OUTCOME, defaultLoadThreshold,
} from './checks/wait-for-load-headroom.js';
import {
  AUTOMATIC_RERUN_MAX_FILES, CONTINUATION_COMMAND_LABEL, CONTINUATION_OUTCOME,
  CONTINUATION_REFUSAL, CONTINUATION_TRIGGER, EXECUTION_REPORT_PATH, RETRY_FAILED_ONCE_ENV,
  RETRY_POLICY, TEST_EXECUTION_OBLIGATION, buildExecutionReport, continuationPlan,
  executionReportProblems, outstandingObligations, readExecutionReport, readExecutionRuns,
  readGateSections,
} from './test-execution-report.js';
import {describeEnvelope} from './test-execution-sections.js';
import {RETRY_LEDGER_ENV} from './test-retry-policy.js';

export {describeEnvelope};

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const NEWLINE = '\n';
const EMPTY_TEXT = '';
const EXIT_FAILURE = 1;
const EXIT_SUCCESS = 0;
const LOG_PREFIX = '[test-execution-retention]';
const FILE_SEPARATOR = ', ';
const PROC_STAT = Object.freeze({DIR: '/proc', FILE: 'stat', CLOSE: ')',
  STARTTIME_OFFSET: 19, DELIM: /\s+/u});
const RETENTION_DIRECTORY = 'lagrange-corpus-continuation';
const GREEN_CONE_DIRECTORY = 'lagrange-cone-evidence';
const RETENTION_FILE = Object.freeze({STATE: 'state.json', REPORT: 'execution-report.json',
  SECTIONS: 'sections.ndjson', OUTPUTS: 'outputs', RERUN_OUTPUTS: 'rerun-outputs',
  RETRY_LEDGER: 'retry-ledger'});
const RETENTION_KEEP = 20;
const REPLACED_PREFIX = 'replaced-';
const PARENT_DIR_SEGMENT = '..';
const RETENTION_TTL_MS = 24 * 3600000;
const KEY_DIGEST_LENGTH = 16;
const CONTINUATION_HOST_LOADED = 'continuation-host-loaded';
const CONTINUATION_INVESTIGATE = 'continuation-investigate';
const COMMON_DIR_ARGUMENTS = Object.freeze(['rev-parse', '--git-common-dir']);
const TREE_OF = '^{tree}';
const REV_PARSE = 'rev-parse';
const KEY_SEPARATOR = '-';
const RESULTS_DIRECTORY = '.tap/test-results';
const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
const REQUEST_CLEANUP_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);
const SIGNAL_EXIT_BASE = 128;

// Files that decide and carry out a continuation; ranges changing one cannot use it.
const CONTINUATION_OWNERS = Object.freeze([
  'scripts/test-execution-thermal.js', 'scripts/lab/placement-batches.js', 'scripts/lab/placement-deadline-policy.js',
  'scripts/checks/wait-for-thermal-headroom.js', 'scripts/lab/harnessd.js', 'scripts/lab/probe.js',
  'scripts/run-classified-test-files.js', 'scripts/test-execution-report.js',
  'scripts/test-execution-continuation.js', 'scripts/test-execution-retention.js',
  'scripts/test-execution-sections.js', 'scripts/test-execution-delta.js',
  'scripts/test-dispatch-gate.js', 'scripts/run-test-files.js', 'scripts/entrypoint-identity.js',
  'scripts/test-retry-policy.js', 'scripts/test-execution-invocation-plan.js', 'scripts/test-execution-invocation-dispatch.js', 'scripts/test-execution-delta-invocations.js', 'scripts/predecessor-progress-retention.js', 'scripts/predecessor-progress-binding.js', 'scripts/predecessor-progress-constants.js', 'scripts/release-proof-obligations.js', 'scripts/release-tail-evidence.js',
  'scripts/checks/push-gate-change-proof.js', 'scripts/checks/push-gate-effective-plan.js', 'scripts/checks/push-gate-corpus-worktree.js',
  'scripts/checks/proof-machinery.js', 'scripts/checks/proof-machinery-recovery.js', 'scripts/lab/placement-execution-report-relay.js',
  'scripts/lab/placement-worker.js', 'scripts/lab/placement-scheduler.js',
  'scripts/lab/placement-timing.js', 'scripts/lab/placement-subreaper.py',
  'scripts/publish-head.js',
  'scripts/checks/local-corpus-observation.js', 'scripts/checks/local-corpus-execution.js',
]);
const AUTOMATIC_ROUND = Object.freeze({trigger: CONTINUATION_TRIGGER.AUTOMATIC});
const REQUEST_REFUSED = 'continuation-request-refused';
const PRODUCER = Object.freeze({kind: 'retention', id: 'interrupted-execution'});
const ABSENT_STATE = Object.freeze({retainedAt: 0});
const UNREADABLE_STATE = Object.freeze({unreadable: true, retainedAt: 0});
const RETENTION_TEXT = Object.freeze({
  INVESTIGATE: `more than ${AUTOMATIC_RERUN_MAX_FILES} files failed, or a failed file has ` +
    'spent its one automatic re-run: nothing re-ran, the retained evidence is kept; ' +
    'investigate, then ask for the outstanding set explicitly',
  NOT_USED: 'continuation not used',
  UNIT_WHOLE: 'running the unit whole',
  RETAINED: 'retained the red execution for',
  NOT_RETAINED: 'the red execution could not be retained:',
  FINDING: '# finding continued ',
  FAILED_AGAIN: 'failed again on a quiet re-run: repair (new tree); outputs ',
  LOADED: 'the controller stays loaded; the retained evidence is kept and nothing ran',
  NO_FAILURE_LINE: 'no failure line recorded',
  OPERATOR: 'explicit request to re-run the outstanding set, reason: ',
  AUTHORITY_REFUSED: 'the authority refused the continued report: ',
  NO_REASON: 'a request without a reason is no request',
  NO_EVIDENCE: 'no retained evidence to re-run for ',
});

function digestOf(content) {
  return createHash(DIGEST_ALGORITHM).update(content).digest(DIGEST_ENCODING);
}

function gitCommonDir(checkoutRoot, git) {
  const common = git([...COMMON_DIR_ARGUMENTS], {
    cwd: checkoutRoot, encoding: UTF8, env: gitProcessEnvironment(),
  });
  return common?.status === EXIT_SUCCESS ?
    path.resolve(checkoutRoot, stringTrim(String(common.stdout))) : null;
}

function commonSubdirectory(checkoutRoot, subdirectory, git) {
  const common = gitCommonDir(checkoutRoot, git);
  return common === null ? null : path.join(common, subdirectory);
}

function greenConeParent(directory) {
  return path.join(path.dirname(path.dirname(directory)), GREEN_CONE_DIRECTORY);
}

function subjectTree(checkoutRoot, sha) {
  const tree = spawnGit([REV_PARSE, `${sha}${TREE_OF}`], {
    cwd: checkoutRoot, encoding: UTF8, env: gitProcessEnvironment(),
  });
  return tree?.status === EXIT_SUCCESS ? stringTrim(String(tree.stdout)) : null;
}

// Requester and gate share the same UID on the same host; EPERM indicates a
// recycled PID owned by another user and is treated as not alive.
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPidStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const content = fs.readFileSync(path.join(PROC_STAT.DIR, String(pid), PROC_STAT.FILE), UTF8);
    const close = content.lastIndexOf(PROC_STAT.CLOSE);
    if (close < 0) return null;
    const fields = stringTrim(content.slice(close + 1)).split(PROC_STAT.DELIM);
    const value = fields[PROC_STAT.STARTTIME_OFFSET];
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

// An explicit re-run request holds only while its exact requesting process
// (same host, live PID, and matching /proc/<pid>/stat start-time ticks when
// recorded) is still alive.
function activeRerunRequest(state) {
  const request = state?.rerunRequest;
  if (!request || typeof request !== 'object') return null;
  if (typeof request.reason !== 'string' || stringTrim(request.reason) === EMPTY_TEXT) {
    return null;
  }
  if (typeof request.host === 'string' && request.host !== os.hostname()) return null;
  if (!isProcessAlive(request.pid)) return null;
  if (typeof request.pidStartTime === 'string' && request.pidStartTime.length > 0 &&
      readPidStartTime(request.pid) !== request.pidStartTime) {
    return null;
  }
  return request;
}

function keyedDirectory(checkoutRoot, subdirectory, sha, planned,
  {env = process.env, git = spawnGit, prepared = false} = {}) {
  const parent = commonSubdirectory(checkoutRoot, subdirectory, git);
  if (parent === null) return null;
  const key = digestOf(JSON.stringify({
    envelope: describeEnvelope(checkoutRoot, env, {prepared}),
    planned: [...planned].sort(),
  })).slice(0, KEY_DIGEST_LENGTH);
  return path.join(parent, `${sha}${KEY_SEPARATOR}${key}`);
}

export function retentionDirectory(checkoutRoot, sha, planned, options) {
  return keyedDirectory(checkoutRoot, RETENTION_DIRECTORY, sha, planned, options);
}

export function coneEvidenceDirectory(checkoutRoot, sha, planned, options) {
  return keyedDirectory(checkoutRoot, GREEN_CONE_DIRECTORY, sha, planned, options);
}

function isInsideDirectory(candidatePath, directory) {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0) return false;
  const rel = path.relative(path.resolve(directory), path.resolve(candidatePath));
  return rel === '' || (rel !== PARENT_DIR_SEGMENT &&
    !stringStartsWith(rel, `${PARENT_DIR_SEGMENT}${path.sep}`) && !path.isAbsolute(rel));
}

function nextReplacedPath(parent, entry, now) {
  let dest = path.join(parent, `${REPLACED_PREFIX}${entry}${KEY_SEPARATOR}${now}`);
  let suffix = 1;
  while (fs.existsSync(dest)) {
    dest = path.join(parent, `${REPLACED_PREFIX}${entry}${KEY_SEPARATOR}${now}-${suffix}`);
    suffix += 1;
  }
  return dest;
}

function invalidateUnitsInParent(parent, prefix, now, excludePath) {
  if (parent === null || !fs.existsSync(parent)) return [];
  const moved = [];
  for (const entry of fs.readdirSync(parent)) {
    if (!stringStartsWith(entry, prefix)) continue;
    const source = path.join(parent, entry);
    if (isInsideDirectory(excludePath, source)) continue;
    const destination = nextReplacedPath(parent, entry, now);
    fs.renameSync(source, destination);
    moved.push(destination);
  }
  if (moved.length > 0) pruneRetained(parent);
  return moved;
}

// Move aside every retained unit and green cone evidence directory for `sha`.
export function invalidateRetainedUnits(checkoutRoot, sha,
  {now = Date.now(), git = spawnGit, excludePath = ''} = {}) {
  if (typeof sha !== 'string' || sha.length === 0) return [];
  const common = gitCommonDir(checkoutRoot, git);
  if (common === null) return [];
  const prefix = `${sha}${KEY_SEPARATOR}`;
  return [
    ...invalidateUnitsInParent(path.join(common, RETENTION_DIRECTORY), prefix, now, excludePath),
    ...invalidateUnitsInParent(path.join(common, GREEN_CONE_DIRECTORY), prefix, now, excludePath),
  ];
}

export function validateRerunRequest(checkoutRoot, sha, reason) {
  if (reason === undefined) return [];
  if (stringTrim(String(reason ?? EMPTY_TEXT)) === EMPTY_TEXT) {
    throw new Error(`${REQUEST_REFUSED}: ${RETENTION_TEXT.NO_REASON}`);
  }
  const parent = commonSubdirectory(checkoutRoot, RETENTION_DIRECTORY, spawnGit);
  const units = parent === null || !fs.existsSync(parent) ? [] : fs.readdirSync(parent)
    .filter((entry) => stringStartsWith(entry, `${sha}${KEY_SEPARATOR}`))
    .map((entry) => path.join(parent, entry))
    .filter((directory) => !arrayIncludes([ABSENT_STATE, UNREADABLE_STATE], readState(directory)));
  if (units.length === 0) {
    throw new Error(`${REQUEST_REFUSED}: ${RETENTION_TEXT.NO_EVIDENCE}${sha}`);
  }
  return units;
}

function withdrawRerunRequests(units, ownerPid, ownerStartTime) {
  for (const directory of units) {
    const state = readState(directory);
    const request = state.rerunRequest;
    const samePid = request?.pid === undefined || request.pid === ownerPid;
    const sameStart = ownerStartTime === null || request?.pidStartTime === undefined ||
      request.pidStartTime === ownerStartTime;
    if (request !== undefined && samePid && sameStart) {
      const withdrawn = {...state};
      delete withdrawn.rerunRequest;
      writeState(directory, withdrawn);
    }
  }
}

// Operator explicit request bound to one invocation (host, PID, /proc start time).
export function withRerunRequest(checkoutRoot, sha, reason, work, {now = Date.now()} = {}) {
  const units = validateRerunRequest(checkoutRoot, sha, reason);
  const ownerPid = process.pid;
  const ownerStartTime = readPidStartTime(ownerPid);
  const rerunRequest = {
    reason: stringTrim(String(reason)),
    at: now,
    pid: ownerPid,
    host: os.hostname(),
    ...(ownerStartTime === null ? {} : {pidStartTime: ownerStartTime}),
  };
  for (const directory of units) {
    writeState(directory, {...readState(directory), rerunRequest});
  }
  const handlers = [];
  if (units.length > 0) {
    for (const signal of REQUEST_CLEANUP_SIGNALS) {
      const handler = () => {
        withdrawRerunRequests(units, ownerPid, ownerStartTime);
        process.exit(SIGNAL_EXIT_BASE + (os.constants.signals[signal] || 0));
      };
      process.on(signal, handler);
      handlers.push([signal, handler]);
    }
  }
  try {
    return work();
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    withdrawRerunRequests(units, ownerPid, ownerStartTime);
  }
}

function readState(directory) {
  const stateFile = path.join(directory, RETENTION_FILE.STATE);
  if (!fs.existsSync(stateFile)) return ABSENT_STATE;
  try {
    return JSON.parse(fs.readFileSync(stateFile, UTF8));
  } catch {
    return UNREADABLE_STATE;
  }
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, content, UTF8);
  fs.renameSync(tmpPath, filePath);
}

function writeState(dir, state) {
  writeFileAtomic(path.join(dir, RETENTION_FILE.STATE), `${JSON.stringify(state)}${NEWLINE}`);
}

function readRetained(directory) {
  const state = readState(directory);
  if (state === ABSENT_STATE) return null;
  const reportFile = path.join(directory, RETENTION_FILE.REPORT);
  const sectionsFile = path.join(directory, RETENTION_FILE.SECTIONS);
  const text = fs.existsSync(reportFile) ? fs.readFileSync(reportFile, UTF8) : EMPTY_TEXT;
  return {
    state, text, partial: readExecutionRuns(sectionsFile),
    gateSections: readGateSections(sectionsFile),
    report: text === EMPTY_TEXT ? null : readExecutionReport(reportFile),
  };
}

function failedGateCommands(gateSections, label) {
  const commands = [];
  for (const gate of Array.isArray(gateSections) ? gateSections : []) {
    for (const check of Array.isArray(gate?.checks) ? gate.checks : []) {
      if (check?.ok !== true) {
        commands.push({
          label, argv: [], exitStatus: EXIT_FAILURE, obligation: String(check?.obligation),
        });
      }
    }
  }
  return commands;
}

function appendPartialReport(report, {state, partial, addedCommands, text}) {
  const base = {
    ...report,
    commands: [...report.commands, ...addedCommands],
    runs: [...report.runs, ...partial],
  };
  if (partial.length === 0) return base;
  const round = state.round ?? AUTOMATIC_ROUND;
  if (report.deltaContinuation) {
    const rounds = [...report.deltaContinuation.rounds,
      {...round, runs: partial.map((run) => run.runId)}];
    return {...base, deltaContinuation: {...report.deltaContinuation, rounds}};
  }
  return {
    ...base,
    continuation: continuationOfRound(report, {
      runs: partial, round, sha: state.sha, of: state.reportDigest ?? digestOf(text),
    }),
  };
}

// Recover an interrupted execution from sections beside any earlier report.
function recoveredReport({state, report, partial, gateSections = [], text}) {
  const label = report === null ? state.label : CONTINUATION_COMMAND_LABEL;
  const gateFailed = failedGateCommands(gateSections, label);
  if (partial.length === 0 && gateFailed.length === 0) return report;
  const failed = partial.length > 0 ? [{
    label, argv: [], exitStatus: EXIT_FAILURE, obligation: TEST_EXECUTION_OBLIGATION,
    runs: partial.map((run) => run.runId),
  }] : [];
  const addedCommands = [...failed, ...gateFailed];
  if (report === null) {
    return buildExecutionReport({
      candidate: {sha: state.sha, tree: state.tree, clean: true, identity: null},
      producer: PRODUCER, commands: addedCommands, planned: state.planned, runs: partial,
    });
  }
  return appendPartialReport(report, {state, partial, addedCommands, text});
}

function continuationOfRound(report, {runs, round, sha, of}) {
  const earlier = report.continuation;
  const rounds = earlier?.rounds ?? [];
  const named = new Set(rounds.flatMap((entry) => entry.runs));
  const first = report.runs.filter((run) => !named.has(run?.runId));
  return {
    files: outstandingObligations({...report, runs: first}, {sha}).files,
    rounds: [...rounds, {...round, runs: runs.map((run) => run.runId)}],
    of,
  };
}

/**
 * The report input one same-SHA continuation round writes.
 * @param {{commands: Object[], runs: Object[]}} input
 * @param {{report: Object, round: Object, of: string}} continued
 * @param {string} sha
 * @return {Object}
 */
export function continuedReportInput(input, continued, sha) {
  const commands = input.commands.map((command) => ({
    ...command,
    label: CONTINUATION_COMMAND_LABEL,
  }));
  return {
    ...input,
    commands: [...continued.report.commands, ...commands],
    planned: [...continued.report.planned],
    runs: [...continued.report.runs, ...input.runs],
    continuation: continuationOfRound(continued.report, {
      runs: input.runs, round: continued.round, sha, of: continued.of,
    }),
  };
}

function changesOwners(changedPaths) {
  if (!Array.isArray(changedPaths)) return true;
  if (proofMachineryChanges(changedPaths).length > 0) return true;
  for (let index = 0; index < CONTINUATION_OWNERS.length; index += 1) {
    if (arrayIncludes(changedPaths, CONTINUATION_OWNERS[index])) return true;
  }
  return false;
}

function refusedContinuation(reason) {
  return {outcome: CONTINUATION_OUTCOME.REFUSED, reason};
}

function classifyRetained(retained, {
  checkoutRoot, plan, sha, now, planned, env, prepared, allowDelta,
}) {
  const {state} = retained;
  const digestHolds = retained.report === null ? state.reportDigest === null :
    digestOf(retained.text) === state.reportDigest;
  if (state.unreadable === true || !digestHolds) {
    return refusedContinuation(CONTINUATION_REFUSAL.UNREADABLE);
  }
  if (!(now - state.retainedAt < RETENTION_TTL_MS)) {
    return refusedContinuation(CONTINUATION_REFUSAL.EXPIRED);
  }
  const report = recoveredReport(retained);
  if (report === null) return refusedContinuation(CONTINUATION_REFUSAL.UNREADABLE);
  const verdict = continuationPlan(report, {
    sha, tree: subjectTree(checkoutRoot, sha), planned, allowDelta, root: checkoutRoot,
  });
  if (verdict.outcome === CONTINUATION_OUTCOME.REFUSED) return verdict;
  if (JSON.stringify(state.envelope) !==
      JSON.stringify(describeEnvelope(checkoutRoot, env, {prepared}))) {
    return refusedContinuation(CONTINUATION_REFUSAL.ENVELOPE_CHANGED);
  }
  if (changesOwners(plan.changedPaths)) {
    return refusedContinuation(CONTINUATION_REFUSAL.OWNERS_CHANGED);
  }
  const request = activeRerunRequest(state);
  return {
    ...verdict,
    report,
    outcome: request ? CONTINUATION_OUTCOME.CONTINUE : verdict.outcome,
  };
}

function copyOutputs(outputsRoot, files, destination) {
  if (outputsRoot === null) return;
  for (let index = 0; index < files.length; index += 1) {
    const folder = path.dirname(files[index]);
    const source = path.join(outputsRoot, RESULTS_DIRECTORY, folder);
    if (!fs.existsSync(source)) continue;
    const prefix = `${path.basename(files[index])}.`;
    for (const entry of fs.readdirSync(source)) {
      if (!stringStartsWith(entry, prefix)) continue;
      fs.mkdirSync(path.join(destination, folder), {recursive: true});
      fs.copyFileSync(path.join(source, entry), path.join(destination, folder, entry));
    }
  }
}

function pruneRetained(parent) {
  if (!fs.existsSync(parent)) return;
  const kept = [];
  for (const entry of fs.readdirSync(parent)) {
    kept.push({entry, at: Number(readState(path.join(parent, entry))?.retainedAt) || 0});
  }
  kept.sort((left, right) => right.at - left.at);
  for (let index = RETENTION_KEEP; index < kept.length; index += 1) {
    fs.rmSync(path.join(parent, kept[index].entry), {recursive: true, force: true});
  }
}

function firstFailureLine(report, file) {
  for (const run of report.runs) {
    for (const result of run.results ?? run.settled ?? []) {
      if (result?.file === file) {
        return result.attempts?.[0]?.firstFailureLine ??
          result.attempts?.[0]?.reasons?.[0] ?? RETENTION_TEXT.NO_FAILURE_LINE;
      }
    }
  }
  return RETENTION_TEXT.NO_FAILURE_LINE;
}

function controllerIsLoaded(waitForLoad) {
  const threshold = defaultLoadThreshold();
  const waited = waitForLoad({threshold});
  if (waited?.reserved === true ||
      waited?.outcome === LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED ||
      waited?.outcome === LOAD_HEADROOM_OUTCOME.THERMAL_REFUSED) {
    return true;
  }
  return waited.skipped !== true && waited.load >= threshold;
}

function beginRetention({directory, sha, tree, unit, checkoutRoot, env, now, prepared,
  previous = null}) {
  if (previous === null && fs.existsSync(directory)) {
    const moved = nextReplacedPath(path.dirname(directory), path.basename(directory), now);
    fs.renameSync(directory, moved);
  }
  const state = {
    ...(previous ?? {}), sha, tree, label: unit.label, planned: [...unit.planned], retainedAt: now,
    envelope: describeEnvelope(checkoutRoot, env, {prepared}),
    reportDigest: previous?.reportDigest ?? null,
  };
  writeState(directory, state);
  pruneRetained(path.dirname(directory));
  return state;
}

function retainGreenConeEvidence({directory, reportFile, report, state, now}) {
  if (report === null || typeof report !== 'object' || !Array.isArray(report.runs)) return;
  if (report.candidate?.clean !== true) return;
  const {problems} = executionReportProblems(report, {
    sha: state.sha, tree: state.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    allowDelta: true,
  });
  if (problems.length > 0) return;
  const text = fs.readFileSync(reportFile, UTF8);
  const greenParent = greenConeParent(directory);
  const greenDirectory = path.join(greenParent, path.basename(directory));
  fs.mkdirSync(greenDirectory, {recursive: true});
  fs.writeFileSync(path.join(greenDirectory, RETENTION_FILE.REPORT), text, UTF8);
  writeState(greenDirectory, {
    sha: state.sha, tree: state.tree, label: state.label, planned: [...state.planned],
    retainedAt: now, envelope: state.envelope, reportDigest: digestOf(text),
  });
  pruneRetained(greenParent);
}

function settleRetention({directory, allowDelta = false, outputsRoot, reportFile, state, status,
  continued, log, now}) {
  const sections = path.join(directory, RETENTION_FILE.SECTIONS);
  const report = readExecutionReport(reportFile);
  if (allowDelta && status === EXIT_SUCCESS) {
    retainGreenConeEvidence({directory, reportFile, report, state, now});
  }
  if (status === EXIT_SUCCESS && !continued) {
    fs.rmSync(directory, {recursive: true, force: true});
    return;
  }
  if (report === null || typeof report !== 'object' || !Array.isArray(report.runs)) return;
  const text = fs.readFileSync(reportFile, UTF8);
  fs.writeFileSync(path.join(directory, RETENTION_FILE.REPORT), text, UTF8);
  fs.rmSync(sections, {force: true});
  const outstanding = outstandingObligations(report, {sha: state.sha}).files;
  copyOutputs(outputsRoot, outstanding, path.join(directory, RETENTION_FILE.OUTPUTS));
  writeState(directory, {...state, retainedAt: now, reportDigest: digestOf(text)});
  if (status !== EXIT_SUCCESS) {
    log(`${LOG_PREFIX} ${RETENTION_TEXT.RETAINED} ${state.sha}: ${directory}${NEWLINE}`);
  }
}

function settleOrSay(input) {
  try {
    settleRetention(input);
  } catch (error) {
    input.log(`${LOG_PREFIX} ${RETENTION_TEXT.NOT_RETAINED} ${error.message}${NEWLINE}`);
  }
}

function rerunDirectory(directory) {
  let round = 1;
  while (fs.existsSync(path.join(directory, `${RETENTION_FILE.RERUN_OUTPUTS}-${round}`))) {
    round += 1;
  }
  return path.join(directory, `${RETENTION_FILE.RERUN_OUTPUTS}-${round}`);
}

function sayFindings(log, files, status, {report, reportFile, sha}, directory) {
  const again = status === EXIT_SUCCESS ? [] :
    outstandingObligations(readExecutionReport(reportFile), {sha}).files;
  for (let index = 0; index < files.length; index += 1) {
    if (status === EXIT_SUCCESS) {
      log(`${RETENTION_TEXT.FINDING}${files[index]}: ` +
        `${firstFailureLine(report, files[index])}; outputs ${directory}${NEWLINE}`);
    } else if (arrayIncludes(again, files[index])) {
      log(`${LOG_PREFIX} ${files[index]} ${RETENTION_TEXT.FAILED_AGAIN}${directory}${NEWLINE}`);
    }
  }
}

function roundEnvironment(env, ledgerPath) {
  const round = {...env, ...(ledgerPath ? {[RETRY_LEDGER_ENV]: ledgerPath} : {})};
  delete round[RETRY_FAILED_ONCE_ENV];
  return round;
}

function retryLedgerPath(directory, sha) {
  return directory === null ? null :
    path.join(path.dirname(directory), `${RETENTION_FILE.RETRY_LEDGER}-${sha}.json`);
}

function admittedStatus(status, {reportFile, sha, tree, log, allowDelta = false}) {
  const {problems} = executionReportProblems(readExecutionReport(reportFile),
    {sha, tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta});
  if (problems.length === 0) return status;
  log(`${LOG_PREFIX} ${RETENTION_TEXT.AUTHORITY_REFUSED}${arrayJoin(problems.map((entry) =>
    `${entry.code} (${entry.detail})`), FILE_SEPARATOR)}${NEWLINE}`);
  return EXIT_FAILURE;
}

function foldRetainedPartial(directory, retained, verdict, kept) {
  const hasPartial = retained.partial.length > 0 || retained.report === null;
  const folded = hasPartial && Boolean(verdict.report);
  const text = folded ? `${JSON.stringify(verdict.report)}${NEWLINE}` : retained.text;
  if (folded) {
    writeFileAtomic(path.join(directory, RETENTION_FILE.REPORT), text);
    kept.reportDigest = digestOf(text);
  }
  return {folded, text};
}

function roundConeOptions(runEnv, directory, sha, invocations) {
  return {env: roundEnvironment(runEnv, retryLedgerPath(directory, sha)),
    ...(invocations ? {invocations} : {})};
}

function continueRetained(ops, reportedRun, unit, directory, verdict, retained) {
  const {checkoutRoot, plan, sha, runCone, log, now, env} = ops;
  if (controllerIsLoaded(ops.waitForLoad)) {
    log(`${LOG_PREFIX} ${CONTINUATION_HOST_LOADED}: ${RETENTION_TEXT.LOADED}${NEWLINE}`);
    return EXIT_FAILURE;
  }
  const files = verdict.files;
  const request = activeRerunRequest(retained.state);
  const round = request === null ? AUTOMATIC_ROUND :
    {trigger: CONTINUATION_TRIGGER.EXPLICIT, reason: request.reason};
  if (request !== null) log(`${LOG_PREFIX} ${RETENTION_TEXT.OPERATOR}${request.reason}${NEWLINE}`);
  const kept = {...retained.state};
  delete kept.rerunRequest;
  const sectionsFile = path.join(directory, RETENTION_FILE.SECTIONS);
  const {folded, text: persistedText} = foldRetainedPartial(directory, retained, verdict, kept);
  const state = beginRetention({directory, sha, tree: retained.state.tree, unit, checkoutRoot, env,
    now: now(), prepared: ops.prepared, previous: {...kept, round}});
  if (folded) fs.rmSync(sectionsFile, {force: true});
  log(`${LOG_PREFIX} continuing ${arrayJoin(files, FILE_SEPARATOR)} of ${sha}${NEWLINE}`);
  const isDeltaFollowUp = verdict.delta === true;
  const ofDigest = kept.reportDigest ?? digestOf(persistedText);
  const deltaContinued = isDeltaFollowUp ?
    {report: verdict.report, round, of: ofDigest, planned: unit.planned} : null;
  const continued = isDeltaFollowUp ? null : {report: verdict.report, files, round, of: ofDigest};
  const status = admittedStatus(reportedRun({checkoutRoot, reportRoot: ops.reportRoot,
    fullCorpus: unit.fullCorpus, plan, sha, sectionsFile, continued, deltaContinued},
  (runEnv) => runCone(files, roundConeOptions(
    runEnv, directory, sha, verdict.invocations ?? verdict.executedInvocations ?? null))),
  {reportFile: ops.reportFile, sha, tree: retained.state.tree, log, allowDelta: isDeltaFollowUp});
  copyOutputs(unit.outputs, files, rerunDirectory(directory));
  settleOrSay({directory, allowDelta: unit.allowDelta === true, outputsRoot: unit.outputs,
    reportFile: ops.reportFile, state, status, continued: continued ?? deltaContinued, log,
    now: now()});
  sayFindings(log, files, status, {report: verdict.report, reportFile: ops.reportFile, sha},
    directory);
  return status;
}

function continueDelta(ops, reportedRun, unit, directory, verdict, prior) {
  const {checkoutRoot, plan, sha, runCone, log, now, env} = ops;
  if (controllerIsLoaded(ops.waitForLoad)) {
    log(`${LOG_PREFIX} ${CONTINUATION_HOST_LOADED}: ${RETENTION_TEXT.LOADED}${NEWLINE}`);
    return EXIT_FAILURE;
  }
  const files = verdict.files;
  const toTree = subjectTree(checkoutRoot, sha);
  const round = AUTOMATIC_ROUND;
  const state = beginRetention({directory, sha, tree: toTree, unit, checkoutRoot, env,
    now: now(), prepared: ops.prepared});
  log(`${LOG_PREFIX} delta continuing ${arrayJoin(files, FILE_SEPARATOR)} of ${sha} ` +
    `(reusing ${verdict.reusedFiles.length} unaffected test(s) from ${verdict.fromSha})${NEWLINE}`);
  const deltaContinued = {
    report: verdict.report, round, fromSha: verdict.fromSha, fromTree: verdict.fromTree,
    ...(verdict.priorCommits ? {priorCommits: verdict.priorCommits} : {}),
    ...(verdict.mergeParents ? {mergeParents: verdict.mergeParents} : {}),
    of: verdict.of ?? prior.retained.state.reportDigest ?? digestOf(prior.retained.text),
    changedPaths: verdict.changedPaths, invalidatedFiles: verdict.invalidatedFiles,
    reusedFiles: verdict.reusedFiles, executedFiles: files, planned: unit.planned,
    ...(verdict.executedInvocations ? {executedInvocations: verdict.executedInvocations} : {}),
  };
  const status = admittedStatus(reportedRun({
    checkoutRoot, reportRoot: ops.reportRoot, fullCorpus: unit.fullCorpus, plan, sha,
    sectionsFile: path.join(directory, RETENTION_FILE.SECTIONS), deltaContinued,
  }, (runEnv) => runCone(files, roundConeOptions(
    runEnv, directory, sha, verdict.executedInvocations ?? null))),
  {reportFile: ops.reportFile, sha, tree: toTree, log, allowDelta: true});
  copyOutputs(unit.outputs, files, rerunDirectory(directory));
  settleOrSay({directory, allowDelta: unit.allowDelta === true, outputsRoot: unit.outputs,
    reportFile: ops.reportFile, state, status, continued: deltaContinued, log, now: now()});
  return status;
}

function runUnitWhole(ops, reportedRun, unit, directory, env) {
  const {checkoutRoot, reportRoot, plan, sha, log} = ops;
  const input = {checkoutRoot, reportRoot, fullCorpus: unit.fullCorpus, plan, sha};
  if (directory === null) return reportedRun(input, unit.run);
  const state = beginRetention({
    directory, sha, tree: subjectTree(checkoutRoot, sha), unit, checkoutRoot, env,
    now: ops.now(), prepared: ops.prepared,
  });
  const ledger = retryLedgerPath(directory, sha);
  const status = reportedRun({
    ...input,
    sectionsFile: path.join(directory, RETENTION_FILE.SECTIONS),
  }, (runEnv) => unit.run(ledger ? {...runEnv, [RETRY_LEDGER_ENV]: ledger} : runEnv));
  settleOrSay({
    directory, allowDelta: unit.allowDelta === true, outputsRoot: unit.outputs,
    reportFile: ops.reportFile, state, status, continued: null, log, now: ops.now(),
  });
  return status;
}

function investigate(log, verdict, directory) {
  log(`${LOG_PREFIX} ${CONTINUATION_INVESTIGATE}: ${RETENTION_TEXT.INVESTIGATE}` +
    ` (${arrayJoin(verdict.files, FILE_SEPARATOR)}); outputs ${directory}${NEWLINE}`);
  return EXIT_FAILURE;
}

function executeDeltaIfEligible(settled, reportedRun, unit, directory) {
  const {checkoutRoot, plan, sha, log, env, prepared, classifyDelta = null} = settled;
  if (directory === null || unit.allowDelta !== true || classifyDelta === null) return null;
  const delta = classifyDelta({
    checkoutRoot, parent: path.dirname(directory), greenParent: greenConeParent(directory),
    plan, sha, unit, env, prepared, now: settled.now(), ttlMs: RETENTION_TTL_MS,
    replacedPrefix: REPLACED_PREFIX, keySeparator: KEY_SEPARATOR,
    continuationOwners: CONTINUATION_OWNERS, readRetained, recoveredReport, subjectTree,
    changesOwners, digestOf,
  });
  if (delta === null) return null;
  if (delta.verdict.outcome === CONTINUATION_OUTCOME.CONTINUE) {
    return continueDelta(settled, reportedRun, unit, directory, delta.verdict, delta.prior);
  }
  if (delta.verdict.outcome === CONTINUATION_OUTCOME.INVESTIGATE) {
    return investigate(log, delta.verdict, delta.prior.directory);
  }
  log(`${LOG_PREFIX} ${RETENTION_TEXT.NOT_USED} (${delta.verdict.reason}): ` +
    `${RETENTION_TEXT.UNIT_WHOLE}${NEWLINE}`);
  return null;
}

export function executeWithContinuation(ops, reportedRun, unit) {
  const {checkoutRoot, plan, sha, log} = ops;
  const env = ops.env ?? process.env;
  const prepared = ops.prepared === true;
  const settled = {
    ...ops, env, prepared,
    reportFile: ops.reportFile ?? path.join(ops.reportRoot, EXECUTION_REPORT_PATH),
  };
  const directory = retentionDirectory(checkoutRoot, sha, unit.planned, {env, prepared});
  const retained = directory === null ? null : readRetained(directory);
  if (retained !== null) {
    const verdict = classifyRetained(retained, {
      checkoutRoot, plan, sha, now: ops.now(), planned: unit.planned, env, prepared,
      allowDelta: unit.allowDelta === true,
    });
    if (verdict.outcome === CONTINUATION_OUTCOME.CONTINUE) {
      return continueRetained(settled, reportedRun, unit, directory, verdict, retained);
    }
    if (verdict.outcome === CONTINUATION_OUTCOME.INVESTIGATE) {
      return investigate(log, verdict, directory);
    }
    log(`${LOG_PREFIX} ${RETENTION_TEXT.NOT_USED} (${verdict.reason}): ` +
      `${RETENTION_TEXT.UNIT_WHOLE}${NEWLINE}`);
    return runUnitWhole(settled, reportedRun, unit, directory, env);
  }
  const deltaStatus = executeDeltaIfEligible(settled, reportedRun, unit, directory);
  return deltaStatus === null ? runUnitWhole(settled, reportedRun, unit, directory, env) :
    deltaStatus;
}

/**
 * Remote-shard LAGRANGE_EXECUTION_REPORT relay helpers for scripts/lab/probe.js.
 *
 * When the controller is recording an execution report under
 * `LAGRANGE_EXECUTION_REPORT`, placed remote shards write their runner sections
 * inside their detached worktree (`$wt/$exec_report`) and stream them back
 * prefixed with `PLACEMENT_EXECUTION_REPORT_PREFIX` before worktree cleanup.
 * The controller validates each relayed JSON section and appends only intact
 * `start`/`end` records to its own sections file, never fabricating a section
 * when a remote line is malformed or truncated.
 */

import path from 'node:path';

import {relayedLine} from '../run-test-files.js';
import {
  EXECUTION_SECTIONS_ENV,
  EXECUTION_SECTIONS_PATH,
  SECTION_KIND,
  appendExecutionSection,
} from '../test-execution-report.js';

const EMPTY = '';
const PLACEMENT_LINE = /\r?\n/u;
const PLACEMENT_RESULTS_PREFIX = 'placement-results=';
const PLACEMENT_EXECUTION_REPORT_PREFIX = '__lagrange_exec_report__:';

const PLACEMENT_EXECUTION_REPORT_SETUP_LINE =
  'if [ -n "$exec_report" ]; then ' +
  'mkdir -p "$(dirname "$wt/$exec_report")" && ' +
  `export ${EXECUTION_SECTIONS_ENV}="$wt/$exec_report"; ` +
  `else unset ${EXECUTION_SECTIONS_ENV}; fi`;

const PLACEMENT_EXECUTION_REPORT_RELAY_LINE =
  'if [ -n "$exec_report" ] && [ -f "$wt/$exec_report" ]; then ' +
  `printf '\\n'; sed 's/^/${PLACEMENT_EXECUTION_REPORT_PREFIX}/' "$wt/$exec_report"; fi`;

function executionReportFileOf(env, root = EMPTY) {
  const configured = env[EXECUTION_SECTIONS_ENV] || EMPTY;
  if (!configured) return EMPTY;
  return root ? path.resolve(root, configured) : configured;
}

function executionReportOption(executionReportFile) {
  return executionReportFile ? {executionReport: EXECUTION_SECTIONS_PATH} : {};
}

function isRelayedMetadataLine(line) {
  return line.startsWith(PLACEMENT_RESULTS_PREFIX) ||
    line.startsWith(PLACEMENT_EXECUTION_REPORT_PREFIX);
}

function relayShardLines(shard, outcome, write) {
  for (const stream of [outcome.log, outcome.errors]) {
    for (const line of String(stream || EMPTY).split(PLACEMENT_LINE)) {
      if (line && !isRelayedMetadataLine(line)) write(relayedLine(shard.machine.name, line));
    }
  }
}

function isValidRelayedExecutionSection(section) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return false;
  if (typeof section.runId !== 'string' || section.runId.length === 0) return false;
  if (section.kind === SECTION_KIND.START) {
    return Boolean(section.checkout && typeof section.checkout === 'object' &&
      !Array.isArray(section.checkout) && Array.isArray(section.planned));
  }
  if (section.kind === SECTION_KIND.END) {
    return Array.isArray(section.results) && Number.isInteger(section.exitStatus);
  }
  return false;
}

function parseRelayedExecutionSection(line) {
  if (!line.startsWith(PLACEMENT_EXECUTION_REPORT_PREFIX)) return null;
  try {
    const parsed = JSON.parse(line.slice(PLACEMENT_EXECUTION_REPORT_PREFIX.length));
    return isValidRelayedExecutionSection(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function completeRelayedFiles(log) {
  const started = new Set();
  const endedByRun = new Map();
  for (const line of String(log || EMPTY).split(PLACEMENT_LINE)) {
    const section = parseRelayedExecutionSection(line);
    if (section === null) continue;
    if (section.kind === SECTION_KIND.START) started.add(section.runId);
    else if (section.kind === SECTION_KIND.END) endedByRun.set(section.runId, section.results);
  }
  const covered = new Set();
  for (const [runId, results] of endedByRun) {
    if (!started.has(runId)) continue;
    for (const entry of results) {
      if (typeof entry?.file === 'string' && entry.file.length > 0) covered.add(entry.file);
    }
  }
  return covered;
}

/**
 * When execution-report recording is active, a remote shard file that only
 * printed stdout `ok` without a complete relayed `start`+`end` section is
 * treated as unreported fallback rather than trusted from stdout prose alone.
 * @param {Object} shard
 * @param {Object} outcome
 * @param {{red: string[], fallback: string[]}} verdicts
 * @param {string} executionReportFile
 * @return {{red: string[], fallback: string[]}}
 */
function settleRelayedShardVerdicts(shard, outcome, verdicts, executionReportFile) {
  if (!executionReportFile) return verdicts;
  const covered = completeRelayedFiles(outcome.log);
  const redSet = new Set(verdicts.red);
  const fallbackSet = new Set(verdicts.fallback);
  const fallback = [...verdicts.fallback];
  for (const file of shard.files) {
    if (!redSet.has(file) && !fallbackSet.has(file) && !covered.has(file)) {
      fallback.push(file);
    }
  }
  return {red: verdicts.red, fallback};
}

/**
 * Append validated execution-report sections relayed from a remote shard into
 * the controller's sections file. Malformed or truncated lines are ignored
 * without fabricating a section.
 * @param {Iterable<string>} lines
 * @param {string} destinationFile
 * @return {number} Number of valid sections appended.
 */
function relayExecutionReportLines(lines, destinationFile) {
  if (!destinationFile) return 0;
  let appended = 0;
  for (const line of lines) {
    const section = parseRelayedExecutionSection(line);
    if (section === null) continue;
    appendExecutionSection(destinationFile, section);
    appended += 1;
  }
  return appended;
}

function relayOutcomeExecutionReport(outcome, executionReportFile) {
  if (executionReportFile) {
    relayExecutionReportLines(String(outcome.log || EMPTY).split(PLACEMENT_LINE),
      executionReportFile);
  }
}

function relayRemoteShareExecutionReport(share, executionReportFile, root = EMPTY) {
  if (executionReportFile && !share.machine.controller) {
    const destination = root ? path.resolve(root, executionReportFile) : executionReportFile;
    relayExecutionReportLines(share.lines, destination);
  }
}

export {
  PLACEMENT_EXECUTION_REPORT_PREFIX,
  PLACEMENT_EXECUTION_REPORT_RELAY_LINE,
  PLACEMENT_EXECUTION_REPORT_SETUP_LINE,
  PLACEMENT_RESULTS_PREFIX,
  executionReportFileOf,
  executionReportOption,
  isRelayedMetadataLine,
  relayExecutionReportLines,
  relayOutcomeExecutionReport,
  relayRemoteShareExecutionReport,
  relayShardLines,
  settleRelayedShardVerdicts,
};

/**
 * Remote-shard LAGRANGE_EXECUTION_REPORT relay helpers for scripts/lab/probe.js.
 *
 * When the controller is recording an execution report under
 * `LAGRANGE_EXECUTION_REPORT`, placed remote shards write their runner sections
 * inside their detached worktree (`$wt/$exec_report`) and stream them back
 * prefixed with `PLACEMENT_EXECUTION_REPORT_PREFIX` before worktree cleanup.
 * The controller validates each relayed JSON section and appends only intact
 * `start`/`file`/`end` records to its own sections file, never fabricating a
 * section when a remote line is malformed or truncated.
 */

import path from 'node:path';

import {relayedLine} from '../run-test-files.js';
import {
  EXECUTION_SECTIONS_ENV,
  EXECUTION_SECTIONS_PATH,
  SECTION_KIND,
  appendExecutionSection,
} from '../test-execution-report.js';
import {
  ATTEMPT_TRIGGER,
  EXECUTION_CONTEXT_ENV,
  EXECUTION_RUNNER_KIND_ENV,
  RUNNER_KIND,
  describeInvocationContext,
  serializeInvocationContext,
} from '../test-execution-sections.js';

const EMPTY = '';
const PLACEMENT_LINE = /\r?\n/u;
const PLACEMENT_RESULTS_PREFIX = 'placement-results=';
const PLACEMENT_EXECUTION_REPORT_PREFIX = '__lagrange_exec_report__:';

const PLACEMENT_EXECUTION_REPORT_SETUP_LINE =
  `export ${EXECUTION_RUNNER_KIND_ENV}=${RUNNER_KIND.LAB_SSH}; ` +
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

function isOptionalDuration(value) {
  return value === undefined || value === null ||
    (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function isOptionalLabel(value) {
  return value === undefined || value === null ||
    (typeof value === 'string' && value.trim().length > 0);
}

function isValidRelayedAttempt(attempt) {
  return Boolean(attempt && typeof attempt === 'object' && !Array.isArray(attempt) &&
    isOptionalDuration(attempt.durationMs) && isOptionalDuration(attempt.cpuUserMs) &&
    isOptionalDuration(attempt.cpuSystemMs) && isOptionalLabel(attempt.startedAt) &&
    isOptionalLabel(attempt.finishedAt) && isOptionalLabel(attempt.trigger));
}

function isValidRelayedFileResult(result) {
  return Boolean(result && typeof result === 'object' && !Array.isArray(result) &&
    typeof result.file === 'string' && result.file.length > 0 &&
    typeof result.ok === 'boolean' &&
    Array.isArray(result.attempts) && result.attempts.length > 0 &&
    result.attempts.every(isValidRelayedAttempt));
}

function isValidRelayedStartSection(section) {
  return Boolean(section.checkout && typeof section.checkout === 'object' &&
    Array.isArray(section.planned) && isOptionalLabel(section.startedAt));
}

function isValidRelayedEndSection(section) {
  return Array.isArray(section.results) && Number.isInteger(section.exitStatus) &&
    section.results.every(isValidRelayedFileResult) &&
    isOptionalDuration(section.durationMs) && isOptionalLabel(section.finishedAt);
}

function isValidRelayedExecutionSection(section) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return false;
  if (typeof section.runId !== 'string' || section.runId.length === 0) return false;
  if (section.kind === SECTION_KIND.START) return isValidRelayedStartSection(section);
  if (section.kind === SECTION_KIND.FILE) return isValidRelayedFileResult(section.result);
  if (section.kind === SECTION_KIND.END) return isValidRelayedEndSection(section);
  return false;
}

function normalizeRelayedSection(section) {
  if (section.kind === SECTION_KIND.START && section.envelope &&
      typeof section.envelope === 'object' && !Array.isArray(section.envelope)) {
    return {
      ...section,
      envelope: {
        ...section.envelope,
        runnerKind: section.envelope.runnerKind ?? RUNNER_KIND.LAB_SSH,
      },
    };
  }
  return section;
}

function parseRelayedExecutionSection(line) {
  if (!line.startsWith(PLACEMENT_EXECUTION_REPORT_PREFIX)) return null;
  try {
    const parsed = JSON.parse(line.slice(PLACEMENT_EXECUTION_REPORT_PREFIX.length));
    return isValidRelayedExecutionSection(parsed) ? normalizeRelayedSection(parsed) : null;
  } catch {
    return null;
  }
}

function failoverEnv(env = process.env) {
  return {
    ...env,
    [EXECUTION_CONTEXT_ENV]: serializeInvocationContext(
      describeInvocationContext({trigger: ATTEMPT_TRIGGER.LAB_FAILOVER}, env)),
  };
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
  failoverEnv,
  isRelayedMetadataLine,
  relayExecutionReportLines,
  relayOutcomeExecutionReport,
  relayRemoteShareExecutionReport,
  relayShardLines,
};

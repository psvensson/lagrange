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

import {THERMAL_REFUSAL_EXIT} from
  '../checks/wait-for-thermal-headroom.js';
import {THERMAL_SECTION, measuredAbort, thermalBinding} from '../test-execution-thermal.js';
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
const EXECUTION_REPORT_CONFLICT_ERROR = 'EXECUTION_REPORT_CONFLICTING_DUPLICATE';
const KEY_SEP = '\0';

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

function isValidRelayedAttempt(attempt) {
  return Boolean(attempt && typeof attempt === 'object' && !Array.isArray(attempt) &&
    typeof attempt.ok === 'boolean' &&
    Number.isInteger(attempt.assertions) && attempt.assertions >= 0 &&
    Array.isArray(attempt.reasons));
}

function isValidRelayedFileResult(result) {
  return Boolean(result && typeof result === 'object' && !Array.isArray(result) &&
    typeof result.file === 'string' && result.file.length > 0 &&
    typeof result.ok === 'boolean' &&
    Array.isArray(result.attempts) && result.attempts.length > 0 &&
    result.attempts.every(isValidRelayedAttempt));
}

function isValidRelayedExecutionSection(section) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return false;
  if (typeof section.runId !== 'string' || section.runId.length === 0) return false;
  if (section.kind === SECTION_KIND.START) {
    return Boolean(section.checkout && typeof section.checkout === 'object' &&
      Array.isArray(section.planned));
  }
  if (section.kind === SECTION_KIND.FILE) {
    return isValidRelayedFileResult(section.result);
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

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalValue(value[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalSectionJson(section) {
  return JSON.stringify(canonicalValue(section));
}

function sectionIdentityKey(section) {
  if (section.kind === SECTION_KIND.FILE) {
    return [section.runId, section.kind, section.result.file,
      section.result.attempts.length].join(KEY_SEP);
  }
  return [section.runId, section.kind].join(KEY_SEP);
}

/**
 * Create a live, conflict-checked execution-report relay that appends each
 * valid relayed section once, deduplicates only canonically identical replay,
 * and throws `EXECUTION_REPORT_CONFLICTING_DUPLICATE` on any conflicting
 * duplicate `start`, `file`, or `end` payload.
 * @param {string} destinationFile
 * @return {{onLine: Function, flushLines: Function, count: Function}}
 */
function createLiveExecutionReportRelay(destinationFile) {
  const seen = new Map();
  const seenAttemptsByFile = new Map();
  let appended = 0;
  const checkAttemptPrefix = (section) => {
    if (section.kind !== SECTION_KIND.FILE) return;
    const fileKey = [section.runId, section.result.file].join(KEY_SEP);
    const currentAttempts = section.result.attempts.map((attempt) =>
      JSON.stringify(canonicalValue(attempt)));
    const priorAttempts = seenAttemptsByFile.get(fileKey);
    if (priorAttempts) {
      const overlap = Math.min(priorAttempts.length, currentAttempts.length);
      for (let index = 0; index < overlap; index += 1) {
        if (priorAttempts[index] !== currentAttempts[index]) {
          throw new Error(
            `${EXECUTION_REPORT_CONFLICT_ERROR}: attempt-${index + 1} mutated for ` +
            `${section.result.file} (${section.runId})`,
          );
        }
      }
      if (currentAttempts.length > priorAttempts.length) {
        seenAttemptsByFile.set(fileKey, currentAttempts);
      }
      return;
    }
    seenAttemptsByFile.set(fileKey, currentAttempts);
  };
  const acceptLine = (line) => {
    if (!destinationFile) return false;
    const section = parseRelayedExecutionSection(String(line || EMPTY));
    if (section === null) return false;
    const key = sectionIdentityKey(section);
    const canonical = canonicalSectionJson(section);
    if (seen.has(key)) {
      if (seen.get(key) === canonical) return false;
      throw new Error(`${EXECUTION_REPORT_CONFLICT_ERROR}: ${section.kind} (${section.runId})`);
    }
    checkAttemptPrefix(section);
    seen.set(key, canonical);
    appendExecutionSection(destinationFile, section);
    appended += 1;
    return true;
  };
  return {
    onLine: (line) => acceptLine(line),
    flushLines: (lines) => {
      let added = 0;
      for (const line of lines) {
        if (acceptLine(line)) added += 1;
      }
      return added;
    },
    count: () => appended,
  };
}

/**
 * Append validated execution-report sections relayed from a remote shard into
 * the controller's sections file. Malformed or truncated lines are ignored
 * without fabricating a section; genuinely identical replays are deduplicated
 * while conflicting duplicate payloads are rejected explicitly.
 * @param {Iterable<string>} lines
 * @param {string} destinationFile
 * @param {{flushLines: Function}|null} [relay]
 * @return {number} Number of valid sections appended.
 */
function relayExecutionReportLines(lines, destinationFile, relay = null) {
  if (!destinationFile) return 0;
  const target = relay ?? createLiveExecutionReportRelay(destinationFile);
  return target.flushLines(lines);
}

function upsertSettledResult(settled, result) {
  const index = settled.findIndex((entry) => entry.file === result.file);
  if (index === -1) {
    settled.push(result);
  } else {
    settled[index] = result;
  }
}

// The worker cannot send an interruption section. Only the controller,
// after the wrapper exits with the thermal status, can record it. A bad
// frame, duplicate or unaccounted verdict leaves the run truncated.
function recordThermalStop(lines, destination, assigned) {
  const reasons = lines.filter(measuredAbort);
  if (reasons.length !== 1) return;
  const [reason] = reasons;
  const open = new Map();
  for (const line of lines) {
    if (!line.startsWith(PLACEMENT_EXECUTION_REPORT_PREFIX)) continue;
    const frame = parseRelayedExecutionSection(line);
    if (!frame) return;
    if (frame.kind === SECTION_KIND.START) {
      if (open.has(frame.runId) || !frame.planned.every((file) => assigned.includes(file))) return;
      open.set(frame.runId, {...frame, settled: []});
    } else if (frame.kind === SECTION_KIND.END) {
      open.delete(frame.runId);
    } else {
      if (!open.has(frame.runId)) return;
      upsertSettledResult(open.get(frame.runId).settled, frame.result);
    }
  }
  if (open.size !== 1) return;
  const [run] = open.values();
  appendExecutionSection(destination, {kind: THERMAL_SECTION, runId: run.runId,
    status: THERMAL_REFUSAL_EXIT, reason, binding: thermalBinding(run, reason)});
}

function relayOutcomeExecutionReport(outcome, executionReportFile, assigned, relay = null) {
  if (executionReportFile) {
    const lines = String(outcome.log || EMPTY).split(PLACEMENT_LINE);
    relayExecutionReportLines(lines, executionReportFile, relay);
    if (outcome.status === THERMAL_REFUSAL_EXIT && assigned) {
      recordThermalStop(lines, executionReportFile, assigned);
    }
  }
}

function relayRemoteShareExecutionReport(share, executionReportFile, root = EMPTY) {
  if (executionReportFile && !share.machine.controller) {
    const destination = root ? path.resolve(root, executionReportFile) : executionReportFile;
    relayExecutionReportLines(share.lines, destination);
  }
}

export {
  EXECUTION_REPORT_CONFLICT_ERROR,
  PLACEMENT_EXECUTION_REPORT_PREFIX,
  PLACEMENT_EXECUTION_REPORT_RELAY_LINE,
  PLACEMENT_EXECUTION_REPORT_SETUP_LINE,
  PLACEMENT_RESULTS_PREFIX,
  createLiveExecutionReportRelay,
  executionReportFileOf,
  executionReportOption,
  isRelayedMetadataLine,
  relayExecutionReportLines,
  relayOutcomeExecutionReport,
  relayRemoteShareExecutionReport,
  relayShardLines,
};

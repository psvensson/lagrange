#!/usr/bin/env node
/**
 * Independent missing-night status reader for Lagrange nightly coverage.
 * Evaluates expected Europe/Stockholm nights up to `now` directly from calendar
 * dates and retained admission/observation/custody files — completely
 * independent of whether the systemd timer or scheduler ever woke.
 *
 * Enforces:
 * - explicit surfacing of every missed night (`missed-admission`), separated
 *   from `unavailable-staff`, `failed-execution`, `delivery-failure`,
 *   `valid-reuse`, and `verified` nights;
 * - 24-hour early warning whenever behavior-changing work on main has gone
 *   unverified for >= 24 hours;
 * - two-missed-night investigation requirement whenever >= 2 consecutive
 *   closed expected nights lack comprehensive verification.
 */
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {isDirectExecution} from '../entrypoint-identity.js';
import {NIGHTLY_ADMISSIONS_DIRECTORY, stockholmDate} from '../nightly-lab-admission.js';
import {NIGHTLY_OBSERVATIONS_DIRECTORY} from '../nightly-lab-observation.js';
import {
  NIGHTLY_COVERAGE_STATUS_SCHEMA, NIGHTLY_DEFAULT_LOOKBACK_NIGHTS, NIGHTLY_DELIVERY_DISPOSITION,
  NIGHTLY_DISPOSITION, NIGHTLY_EARLY_WARNING_HOURS, NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
  NIGHTLY_FRESHNESS_STATE, NIGHTLY_INVESTIGATION_MISSED_NIGHTS, NIGHTLY_INVESTIGATION_REASON,
  NIGHTLY_PHYSICAL_HOSTS_DEFAULT, NIGHTLY_WARNING_REASON, NIGHTLY_WINDOW_CLOSE_HOUR,
} from './nightly-coverage-constants.js';
import {
  buildNightlySummary, formatNightlySummary,
} from './nightly-coverage-summary.js';
import {formatNightlyActionSummary} from './nightly-coverage-guidance.js';
import {
  resolveGitHeadSha, summarizeOutstandingChanges, summarizeProofFreshness,
} from './nightly-proof-freshness.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const DATE_SEPARATOR = '-';
const PAD_WIDTH_2 = 2;
const PAD_WIDTH_4 = 4;
const PAD_ZERO = '0';
const STOCKHOLM_HOUR_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Stockholm',
  hour: '2-digit',
  hourCycle: 'h23',
});
const MAX_LOOKBACK_NIGHTS = 90;
const INVALID_RANGE_ERROR = 'invalid expected Stockholm date range';
const NEWLINE = '\n';
const COMMA_SPACE = ', ';
const LABEL_NONE = 'none';
const LABEL_UNKNOWN = 'unknown';
const FLAG_JSON = '--json';
const FLAG_SINCE = '--since';
const FLAG_LOOKBACK = '--lookback';
const FLAG_ADMISSIONS = '--admissions';
const FLAG_OBSERVATIONS = '--observations';
const FLAG_CUSTODY = '--custody';
const FLAG_REPO = '--repo';
const FLAG_HEAD = '--head';
const JSON_INDENT = 2;
const NO_EARLY_WARNING_REASON = null;
const EARLY_WARNING_RULES = Object.freeze([
  {
    matches: ({effectiveAge}) => effectiveAge === null,
    reason: NIGHTLY_WARNING_REASON.UNKNOWN_PROOF_AGE_WITH_BEHAVIORAL_CHANGES,
  },
  {
    matches: ({effectiveAge}) => effectiveAge >= NIGHTLY_EARLY_WARNING_HOURS,
    reason: NIGHTLY_WARNING_REASON.BEHAVIORAL_UNVERIFIED_24H,
  },
]);

function toInstantDate(now) {
  if (now instanceof Date) return now;
  if (typeof now === 'number' || typeof now === 'string') return new Date(now);
  return now();
}

function stockholmHour(instant) {
  return Number(STOCKHOLM_HOUR_FORMAT.format(instant));
}

function parseDateParts(dateString) {
  if (typeof dateString !== 'string' || !DATE_PATTERN.test(dateString)) return null;
  const [year, month, day] = dateString.split(DATE_SEPARATOR).map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 ||
      utc.getUTCDate() !== day) {
    return null;
  }
  return {year, month, day};
}

function formatUtcDate(utc) {
  const year = String(utc.getUTCFullYear()).padStart(PAD_WIDTH_4, PAD_ZERO);
  const month = String(utc.getUTCMonth() + 1).padStart(PAD_WIDTH_2, PAD_ZERO);
  const day = String(utc.getUTCDate()).padStart(PAD_WIDTH_2, PAD_ZERO);
  return `${year}${DATE_SEPARATOR}${month}${DATE_SEPARATOR}${day}`;
}

function shiftCalendarDate(dateString, deltaDays) {
  const parts = parseDateParts(dateString);
  if (!parts) throw new Error(INVALID_RANGE_ERROR);
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return formatUtcDate(utc);
}

function resolveRangeStart(today, sinceDate, lookbackNights) {
  if (sinceDate !== null && sinceDate !== undefined) {
    if (!parseDateParts(sinceDate) || sinceDate > today) throw new Error(INVALID_RANGE_ERROR);
    return sinceDate;
  }
  if (!Number.isSafeInteger(lookbackNights) || lookbackNights < 1 ||
      lookbackNights > MAX_LOOKBACK_NIGHTS) {
    throw new Error(INVALID_RANGE_ERROR);
  }
  return shiftCalendarDate(today, -(lookbackNights - 1));
}

/**
 * Return the ordered list of expected Stockholm nightly dates up to `now`
 * purely from Gregorian calendar arithmetic (DST-safe and independent of
 * systemd timer history).
 * @param {{now?: Date|Function|string|number, sinceDate?: string|null,
 *   lookbackNights?: number}} [options]
 * @return {string[]}
 */
export function expectedStockholmDates(options = {}) {
  const {
    now = () => new Date(),
    sinceDate = null,
    lookbackNights = NIGHTLY_DEFAULT_LOOKBACK_NIGHTS,
  } = options;
  const today = stockholmDate(toInstantDate(now));
  const dates = [];
  let current = resolveRangeStart(today, sinceDate, lookbackNights);
  while (current <= today) {
    dates.push(current);
    if (dates.length > MAX_LOOKBACK_NIGHTS) throw new Error(INVALID_RANGE_ERROR);
    current = shiftCalendarDate(current, 1);
  }
  return dates;
}

function isComprehensivelyVerified(summary) {
  return summary.disposition === NIGHTLY_DISPOSITION.VERIFIED ||
    summary.disposition === NIGHTLY_DISPOSITION.VALID_REUSE;
}

function countByDisposition(nights) {
  const counts = {
    total: nights.length,
    verified: 0,
    validReuse: 0,
    missedAdmission: 0,
    unavailableStaff: 0,
    failedExecution: 0,
    deliveryFailure: 0,
    inProgress: 0,
  };
  for (const night of nights) {
    if (night.disposition === NIGHTLY_DISPOSITION.VERIFIED) counts.verified += 1;
    else if (night.disposition === NIGHTLY_DISPOSITION.VALID_REUSE) counts.validReuse += 1;
    else if (night.disposition === NIGHTLY_DISPOSITION.MISSED_ADMISSION) {
      counts.missedAdmission += 1;
    } else if (night.disposition === NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF) {
      counts.unavailableStaff += 1;
    } else if (night.disposition === NIGHTLY_DISPOSITION.FAILED_EXECUTION) {
      counts.failedExecution += 1;
    } else if (night.disposition === NIGHTLY_DISPOSITION.DELIVERY_FAILURE) {
      counts.deliveryFailure += 1;
    } else if (night.disposition === NIGHTLY_DISPOSITION.IN_PROGRESS) {
      counts.inProgress += 1;
    }
  }
  return counts;
}

function trailingUnverifiedStreak(nights, stockholmToday, windowOpen) {
  const closedNights = nights.filter((night) => night.date < stockholmToday || !windowOpen);
  const unverifiedDates = [];
  for (let index = closedNights.length - 1; index >= 0; index -= 1) {
    const night = closedNights[index];
    if (isComprehensivelyVerified(night)) break;
    unverifiedDates.unshift(night.date);
  }
  let consecutiveMissedAdmissions = 0;
  for (let index = closedNights.length - 1; index >= 0; index -= 1) {
    if (closedNights[index].disposition !== NIGHTLY_DISPOSITION.MISSED_ADMISSION) break;
    consecutiveMissedAdmissions += 1;
  }
  return {
    consecutiveUnverifiedNights: unverifiedDates.length,
    consecutiveMissedAdmissionNights: consecutiveMissedAdmissions,
    investigationDates: unverifiedDates,
  };
}

function evaluateEarlyWarning({outstandingChanges, proofFreshness}) {
  const isUnknown = outstandingChanges.state !== NIGHTLY_FRESHNESS_STATE.KNOWN ||
    outstandingChanges.hasBehavioralChanges === null;
  let earlyWarningReason = NO_EARLY_WARNING_REASON;
  if (isUnknown) {
    earlyWarningReason = NIGHTLY_WARNING_REASON.UNKNOWN_CHANGE_HISTORY;
  } else if (outstandingChanges.hasBehavioralChanges) {
    const changeAge = outstandingChanges.unverifiedBehavioralChangeAgeHours;
    const proofAge = proofFreshness.lastCleanProofAgeHours;
    const effectiveAge = changeAge !== null ? changeAge : proofAge;
    const matched = EARLY_WARNING_RULES.find((rule) => rule.matches({effectiveAge}));
    earlyWarningReason = matched ? matched.reason : NO_EARLY_WARNING_REASON;
  }
  return {
    earlyWarning: earlyWarningReason !== NO_EARLY_WARNING_REASON,
    earlyWarningReason,
  };
}

const COVERAGE_STATUS_DEFAULTS = Object.freeze({
  now: () => new Date(),
  sinceDate: null,
  lookbackNights: NIGHTLY_DEFAULT_LOOKBACK_NIGHTS,
  admissionDirectory: NIGHTLY_ADMISSIONS_DIRECTORY,
  observationsDirectory: NIGHTLY_OBSERVATIONS_DIRECTORY,
  custodyDirectory: NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
  checkCustody: true,
  workers: null,
  physicalHostsRequired: NIGHTLY_PHYSICAL_HOSTS_DEFAULT,
  repoRoot: REPO_ROOT,
  proofReceipts: null,
  readGitProofs: false,
  headSha: null,
  changedCommits: null,
  changedPaths: null,
});

function coverageStatusOptions(options) {
  const uid = process.getuid();
  return {
    ...COVERAGE_STATUS_DEFAULTS,
    admissionUid: uid,
    observerUid: uid,
    evidenceUid: uid,
    ...options,
  };
}

function datesMatchingDisposition(nights, disposition) {
  return nights.filter((night) => night.disposition === disposition).map((night) => night.date);
}

function statusChangeResolver({repoRoot, changedCommits, changedPaths, git}, now) {
  const resultsByBase = new Map();
  return (baseProofSha, head) => {
    const headSha = head ?? null;
    let resultsByHead = resultsByBase.get(baseProofSha);
    if (!resultsByHead) {
      resultsByHead = new Map();
      resultsByBase.set(baseProofSha, resultsByHead);
    }
    const previous = resultsByHead.get(headSha);
    if (previous !== undefined) return structuredClone(previous);
    const changes = summarizeOutstandingChanges({
      repoRoot, baseProofSha, headSha, changedCommits, changedPaths, now, git,
    });
    resultsByHead.set(headSha, changes);
    return changes;
  };
}

/**
 * Independently inspect nightly coverage across all expected Stockholm dates up
 * to `now`. Does not query or trust systemd timer logs.
 * @param {Object} [options]
 * @return {Object}
 */
export function readNightlyCoverageStatus(options = {}) {
  const opts = coverageStatusOptions(options);
  const nowDate = toInstantDate(opts.now);
  const stockholmToday = stockholmDate(nowDate);
  const windowOpen = stockholmHour(nowDate) < NIGHTLY_WINDOW_CLOSE_HOUR;
  const dates = expectedStockholmDates({
    now: nowDate, sinceDate: opts.sinceDate, lookbackNights: opts.lookbackNights,
  });
  const proofFreshness = summarizeProofFreshness({
    now: nowDate, proofReceipts: opts.proofReceipts, repoRoot: opts.repoRoot,
    readGitProofs: opts.readGitProofs, git: opts.git,
  });
  const resolveChanges = statusChangeResolver(opts, nowDate);
  const outstandingChanges = resolveChanges(proofFreshness.lastCleanProofSha, opts.headSha);
  const proofContext = {proofFreshness, resolveChanges};
  const nights = dates.map((date) =>
    buildNightlySummary({...opts, date, now: nowDate}, proofContext));
  const streak = trailingUnverifiedStreak(nights, stockholmToday, windowOpen);
  const investigationRequired =
    streak.consecutiveUnverifiedNights >= NIGHTLY_INVESTIGATION_MISSED_NIGHTS;
  const warning = evaluateEarlyWarning({outstandingChanges, proofFreshness});
  const todayNight = nights.find((night) => night.date === stockholmToday);
  const latestNight = nights.length > 0 ? nights[nights.length - 1] : null;
  return {
    schema: NIGHTLY_COVERAGE_STATUS_SCHEMA,
    evaluatedAt: nowDate.toISOString(),
    stockholmToday,
    windowOpen,
    expectedDates: dates,
    nights,
    counts: countByDisposition(nights),
    missedAdmissions: datesMatchingDisposition(nights, NIGHTLY_DISPOSITION.MISSED_ADMISSION),
    unavailableStaffNights: datesMatchingDisposition(nights, NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF),
    failedExecutionNights: datesMatchingDisposition(nights, NIGHTLY_DISPOSITION.FAILED_EXECUTION),
    deliveryFailureNights: nights
      .filter((night) =>
        night.delivery.disposition === NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE)
      .map((night) => night.date),
    completeNights: nights.filter(isComprehensivelyVerified).map((night) => night.date),
    lastCleanProofAgeHours: proofFreshness.lastCleanProofAgeHours,
    lastQualifiedProofAgeHours: proofFreshness.lastQualifiedProofAgeHours,
    staleCleanProof: proofFreshness.staleCleanProof,
    staleQualifiedProof: proofFreshness.staleQualifiedProof,
    proofFreshness,
    outstandingChanges,
    deferredWitnesses: latestNight ? latestNight.deferredWitnesses : null,
    earlyWarning: warning.earlyWarning,
    earlyWarningReason: warning.earlyWarningReason,
    consecutiveUnverifiedNights: streak.consecutiveUnverifiedNights,
    consecutiveMissedAdmissionNights: streak.consecutiveMissedAdmissionNights,
    investigationRequired,
    investigationReason: investigationRequired ?
      NIGHTLY_INVESTIGATION_REASON.CONSECUTIVE_UNVERIFIED_NIGHTS : null,
    investigationDates: investigationRequired ? streak.investigationDates : [],
    catchUpEligible: Boolean(windowOpen &&
      todayNight?.disposition === NIGHTLY_DISPOSITION.MISSED_ADMISSION),
  };
}

function formatOutstandingChangesSummary(changes) {
  if (!changes || changes.state !== NIGHTLY_FRESHNESS_STATE.KNOWN) {
    return `${LABEL_UNKNOWN}(${changes?.reason ?? LABEL_UNKNOWN})`;
  }
  return `known(behavioral=${changes.hasBehavioralChanges},paths=${changes.behavioralPathCount})`;
}

/**
 * Format a concise human-readable coverage status report across expected nights.
 * @param {Object} report
 * @return {string}
 */
export function formatNightlyCoverageStatus(report) {
  const cleanAge = report.lastCleanProofAgeHours === null ? LABEL_UNKNOWN :
    `${report.lastCleanProofAgeHours}h`;
  const qualifiedAge = report.lastQualifiedProofAgeHours === null ? LABEL_UNKNOWN :
    `${report.lastQualifiedProofAgeHours}h`;
  const warningSuffix = report.earlyWarningReason ? `(${report.earlyWarningReason})` : '';
  const changesText = formatOutstandingChangesSummary(report.outstandingChanges);
  const lines = [
    `Nightly coverage as of ${report.evaluatedAt} (Stockholm ${report.stockholmToday}, ` +
      `windowOpen=${report.windowOpen}, catchUpEligible=${report.catchUpEligible})`,
    `  proofAge: clean=${cleanAge} qualified=${qualifiedAge} ` +
      `outstandingChanges=${changesText} ` +
      `earlyWarning=${report.earlyWarning}${warningSuffix} ` +
      `investigationRequired=${report.investigationRequired} ` +
      `consecutiveUnverified=${report.consecutiveUnverifiedNights}`,
    `  missedAdmissions: ${report.missedAdmissions.join(COMMA_SPACE) || LABEL_NONE}`,
    `  unavailableStaff: ${report.unavailableStaffNights.join(COMMA_SPACE) || LABEL_NONE}`,
    `  failedExecution: ${report.failedExecutionNights.join(COMMA_SPACE) || LABEL_NONE}`,
    `  deliveryFailure: ${report.deliveryFailureNights.join(COMMA_SPACE) || LABEL_NONE}`,
    `  complete: ${report.completeNights.join(COMMA_SPACE) || LABEL_NONE}`,
  ];
  for (const night of report.nights) {
    lines.push(formatNightlySummary(night).trimEnd());
  }
  return formatNightlyActionSummary(report) + lines.join(NEWLINE) + NEWLINE;
}

function parseCliArgs(argv) {
  const parsed = {json: false, options: {}};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === FLAG_JSON) parsed.json = true;
    else if (arg === FLAG_SINCE) parsed.options.sinceDate = argv[++index];
    else if (arg === FLAG_LOOKBACK) parsed.options.lookbackNights = Number(argv[++index]);
    else if (arg === FLAG_ADMISSIONS) parsed.options.admissionDirectory = argv[++index];
    else if (arg === FLAG_OBSERVATIONS) parsed.options.observationsDirectory = argv[++index];
    else if (arg === FLAG_CUSTODY) parsed.options.custodyDirectory = argv[++index];
    else if (arg === FLAG_REPO) parsed.options.repoRoot = argv[++index];
    else if (arg === FLAG_HEAD) parsed.options.headSha = argv[++index];
  }
  return parsed;
}

/**
 * Evaluate nightly coverage status with CLI defaults: verified Git proof
 * history (`readGitProofs: true`) and canonical `HEAD` resolved from `repoRoot`.
 * @param {string[]} [argv]
 * @param {Object} [overrides]
 * @return {{report: Object, output: string, json: boolean}}
 */
export function runNightlyCoverageStatusCli(argv = process.argv.slice(2), overrides = {}) {
  const {json, options} = parseCliArgs(argv);
  const repoRoot = overrides.repoRoot ?? options.repoRoot ?? REPO_ROOT;
  const headSha = overrides.headSha !== undefined ?
    overrides.headSha :
    (options.headSha ?? resolveGitHeadSha({repoRoot, git: overrides.git}));
  const readGitProofs = overrides.readGitProofs !== undefined ? overrides.readGitProofs : true;
  const report = readNightlyCoverageStatus({
    ...options,
    ...overrides,
    repoRoot,
    readGitProofs,
    headSha,
  });
  const output = json ? JSON.stringify(report, null, JSON_INDENT) + NEWLINE :
    formatNightlyCoverageStatus(report);
  return {report, output, json};
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const {output} = runNightlyCoverageStatusCli(process.argv.slice(2));
  process.stdout.write(output);
}

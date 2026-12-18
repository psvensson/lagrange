// Aligned deadline budget, worker-closure confirmation, and diagnostic
// classification for placed lab shards.

import process from 'node:process';

import {
  CONTROLLER_RESERVATION_REFUSAL_EXIT,
  CONTROLLER_RESERVATION_REFUSAL_LINE,
} from './controller-reservation.js';
import {
  THERMAL_REFUSAL_EXIT,
  THERMAL_REFUSAL_LINE,
} from '../checks/wait-for-thermal-headroom.js';
import {
  DEADLINE_BUDGET_EXHAUSTED,
  DEADLINE_EXIT_CODE,
  DEFAULT_DRAIN_RESERVE_MS,
  DRAIN_RESERVE_MS_ENV,
  MIN_SHARD_DEADLINE_MS,
  PARENT_DEADLINE_AT_MS_ENV,
  PLACEMENT_BUSY_EXIT,
  PLACEMENT_DIAGNOSTIC,
} from '../predecessor-progress-constants.js';

export {
  DEADLINE_BUDGET_EXHAUSTED,
  DEADLINE_EXIT_CODE,
  DEFAULT_DRAIN_RESERVE_MS,
  DRAIN_RESERVE_MS_ENV,
  MIN_SHARD_DEADLINE_MS,
  PARENT_DEADLINE_AT_MS_ENV,
  PLACEMENT_BUSY_EXIT,
  PLACEMENT_DIAGNOSTIC,
};

const arrayJoin = Function.call.bind(Array.prototype.join);
const regExpTest = Function.call.bind(RegExp.prototype.test);
const numberParseInt = Number.parseInt;
const mathMax = Math.max;
const mathMin = Math.min;

const POSITIVE_INT = /^[1-9]\d*$/u;
const RADIX = 10;
const NEWLINE = '\n';
const REFUSAL_TOO_HOT = 'too hot to run';
const REFUSAL_BUSY = 'held by another agent';
const REFUSAL_BUSY_SHORT = 'busy';
const NO_BUDGET_REASON = null;

const MACHINE_LOCK_BUSY_LINE = /^machine-lock-busy=/mu;
const THERMAL_WATCHDOG_LINE = /^thermal:\s*(?:refus|watchdog abort)/imu;
const TELEMETRY_LINE =
  /(?:^|\n)(?:Harnessd\s+\S+\s+unavailable:|Harnessd response unavailable|lost telemetry|telemetry unavailable|ECONNRESET|socket hang up)/iu;
const DEADLINE_PATTERN = /deadline|timed out|budget-exhausted/iu;
const TAP_ASSERTION_FAILURE_LINE = /^# TAP assertions failed|^not ok /mu;

function parseEnvInt(env, key) {
  const raw = env?.[key];
  if (typeof raw !== 'string' || !regExpTest(POSITIVE_INT, raw)) return null;
  return numberParseInt(raw, RADIX);
}

/**
 * Bound a shard's deadline against the parent's remaining budget minus cleanup
 * drain reserve. Refuses starting a new shard once the reserve is reached.
 * @param {{baseDeadlineMs: number, env?: Object, now?: Function}} input
 * @return {{allowed: boolean, deadlineMs: number, remainingMs: number|null, reason: string|null}}
 */
export function alignedShardDeadlineMs({
  baseDeadlineMs,
  env = process.env,
  now = Date.now,
}) {
  const parentDeadlineAtMs = parseEnvInt(env, PARENT_DEADLINE_AT_MS_ENV);
  if (parentDeadlineAtMs === null) {
    return {
      allowed: true, deadlineMs: baseDeadlineMs, remainingMs: null, reason: NO_BUDGET_REASON,
    };
  }
  const reserveMs = parseEnvInt(env, DRAIN_RESERVE_MS_ENV) ?? DEFAULT_DRAIN_RESERVE_MS;
  const remainingMs = parentDeadlineAtMs - now() - reserveMs;
  return remainingMs <= 0 ?
    {
      allowed: false,
      deadlineMs: 0,
      remainingMs: mathMax(0, parentDeadlineAtMs - now()),
      reason: DEADLINE_BUDGET_EXHAUSTED,
    } :
    {
      allowed: true,
      deadlineMs: mathMin(baseDeadlineMs, mathMax(MIN_SHARD_DEADLINE_MS, remainingMs)),
      remainingMs,
      reason: NO_BUDGET_REASON,
    };
}

/**
 * Whether a remote worker has a confirmed exit/closure so its unstarted files
 * may safely be reassigned without risking duplicate live execution.
 * @param {Object} outcome
 * @return {boolean}
 */
export function isConfirmedWorkerClosed(outcome) {
  if (!outcome || typeof outcome !== 'object') return false;
  if (outcome.confirmedClosed === false) return false;
  if (outcome.reason === PLACEMENT_DIAGNOSTIC.UNRESOLVED_WORKER) return false;
  return Number.isInteger(outcome.status);
}

/**
 * Classify a shard outcome cleanly so thermal holds, lock waits, lost
 * telemetry, deadline drains, unresolved workers, and genuine test failures
 * stay distinct.
 * @param {{outcome: Object, lines?: string[], refusal?: string|null}} input
 * @return {string}
 */
export function classifyPlacementDiagnostic({outcome, lines = [], refusal = null}) {
  if (!isConfirmedWorkerClosed(outcome)) return PLACEMENT_DIAGNOSTIC.UNRESOLVED_WORKER;
  if (outcome.status === 0 && !outcome.reason) return PLACEMENT_DIAGNOSTIC.OK;
  const text = `${outcome.reason ?? ''}${NEWLINE}${arrayJoin(lines, NEWLINE)}`;
  if (refusal === REFUSAL_BUSY || refusal === REFUSAL_BUSY_SHORT ||
      outcome.status === PLACEMENT_BUSY_EXIT ||
      regExpTest(MACHINE_LOCK_BUSY_LINE, text) ||
      regExpTest(CONTROLLER_RESERVATION_REFUSAL_LINE, text)) {
    return PLACEMENT_DIAGNOSTIC.LOCK_WAIT;
  }
  if (refusal === REFUSAL_TOO_HOT ||
      outcome.status === THERMAL_REFUSAL_EXIT ||
      outcome.status === CONTROLLER_RESERVATION_REFUSAL_EXIT ||
      regExpTest(THERMAL_REFUSAL_LINE, text) ||
      regExpTest(THERMAL_WATCHDOG_LINE, text)) {
    return PLACEMENT_DIAGNOSTIC.THERMAL_HOLD;
  }
  if (regExpTest(DEADLINE_PATTERN, text) || outcome.status === DEADLINE_EXIT_CODE) {
    return PLACEMENT_DIAGNOSTIC.DEADLINE_DRAIN;
  }
  if (regExpTest(TELEMETRY_LINE, text) && !regExpTest(TAP_ASSERTION_FAILURE_LINE, text)) {
    return PLACEMENT_DIAGNOSTIC.LOST_TELEMETRY;
  }
  return PLACEMENT_DIAGNOSTIC.TEST_FAILURE;
}

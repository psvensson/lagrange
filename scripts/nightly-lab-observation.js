import {isDeepStrictEqual} from 'node:util';
import {validNightlyCheckProgress} from './checks/nightly-static-models.js';
import {assertNightlyDirectory, persistNightlyRecord, readNightlyFile}
  from './nightly-lab-admission.js';

const DIRECTORY = '/var/lib/lagrange-local-corpus/nightly-observations';
const SCHEMA = 'nightly-lab-observation/1';
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const SHA = /^[0-9a-f]{40}$/u;
const NOTHING_ADMITTED = 'nothing-admitted';
const COMPLETE_OUTCOME = 'complete';
const FAILURE_OUTCOME = 'failure';
const FRESH_PHASES = Object.freeze(['static', 'models', 'physical']);
const EXECUTION_PHASES = Object.freeze(['corpus', ...FRESH_PHASES]);
const RECORD_SUFFIX = '.json';
const RECORD_LIMIT = 4096;
const PHASE_LIMIT = 64 * 1024;
const PHASE_FILE = '-phase.json';
const MALFORMED_NIGHTLY_PHASE = 'invalid-nightly-phase-record';
const CHECK_PHASES = new Set(['static', 'models']);
const PROGRESS = 'progress';
const PHASE_RECORD_KEYS = ['sha', 'verdict', 'cleanup', 'elapsedMs'];
const RECORD_KEYS = Object.freeze(['schema', 'date', 'sha', 'observedAt', 'phases']);
const PHASE_KEYS = Object.freeze(['outcome', 'reason']);
const CLEANUP = 'cleanup';
const PHASES = Object.freeze([...EXECUTION_PHASES, CLEANUP]);
const UNSTAFFED_REASON = 'no-commissioned-workers';
const INSUFFICIENT_HOSTS_REASON = 'insufficient-independent-hosts';
const OUTSTANDING = Object.freeze([UNSTAFFED_REASON, 'window-closed',
  'not-admitted', 'source-object-unavailable', INSUFFICIENT_HOSTS_REASON, 'trusted-observer-unavailable']);
const ERROR = Object.freeze(['source-unavailable', 'worker-unavailable', 'worker-busy', 'worker-thermal',
  'execution-interrupted', 'invalid-evidence', 'evidence-unreadable', 'cleanup-unconfirmed', 'worker-refused']);
const CORPUS_PROOF_UNAVAILABLE = Object.freeze({outcome: 'error',
  reason: 'corpus-proof-unavailable'});
const UNCLASSIFIED_PHYSICAL_FAILURE = 'unclassified-physical-failure';
const PHASE_ERRORS = Object.freeze({
  corpus: [...ERROR, 'movielens-dataset-missing', CORPUS_PROOF_UNAVAILABLE.reason],
  physical: [...ERROR, UNCLASSIFIED_PHYSICAL_FAILURE],
  static: ERROR,
  models: ERROR,
  cleanup: ERROR,
});
const VALIDATED_EXECUTION = 'validated-corpus-execution';
const ADMITTED_WORK_REASONS = Object.freeze([UNCLASSIFIED_PHYSICAL_FAILURE, VALIDATED_EXECUTION]);
const COMPLETE = Object.freeze({corpus: ['validated-corpus-proof', VALIDATED_EXECUTION],
  static: ['validated-static-evidence'], models: ['validated-model-evidence'],
  physical: ['validated-physical-evidence'], cleanup: [NOTHING_ADMITTED, 'resources-released']});
const FAILURE = Object.freeze({corpus: ['observed-test-failure'], static: ['observed-static-failure'],
  models: ['observed-model-failure'], physical: ['observed-physical-failure'], cleanup: []});
const INVALID = 'invalid-nightly-lab-observation';
const CONFLICT = 'conflicting-nightly-lab-observation';

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validPhase(name, result) {
  if (!exactKeys(result, PHASE_KEYS)) return false;
  const outcomes = {outstanding: OUTSTANDING, error: PHASE_ERRORS[name], complete: COMPLETE[name],
    failure: FAILURE[name]};
  return typeof result.outcome === 'string' && Object.hasOwn(outcomes, result.outcome) &&
    outcomes[result.outcome].includes(result.reason);
}

function consistentPhaseCleanup(phase, row) {
  const {outcome, reason} = row.verdict ?? {};
  return row.cleanup.reason !== NOTHING_ADMITTED ||
    (!row.runs?.length && !row.progress && outcome !== FAILURE_OUTCOME &&
      !ADMITTED_WORK_REASONS.includes(reason) &&
      !(FRESH_PHASES.includes(phase) && outcome === COMPLETE_OUTCOME));
}

function validDate(value) {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) && instant.toISOString().startsWith(value);
}

function malformedObservationHeader(record, date, sha) {
  return !validDate(date) || typeof sha !== 'string' || !SHA.test(sha) ||
    !exactKeys(record, RECORD_KEYS) ||
    record.schema !== SCHEMA || record.date !== date || record.sha !== sha;
}

function malformedObservationPhases(record) {
  const instant = new Date(record.observedAt);
  return !Number.isFinite(instant.getTime()) || instant.toISOString() !== record.observedAt ||
    !exactKeys(record.phases, PHASES) ||
    !PHASES.every((name) => validPhase(name, record.phases[name]));
}

function validateNightlyObservation(record, date, sha) {
  if (malformedObservationHeader(record, date, sha)) throw new Error(INVALID);
  if (malformedObservationPhases(record)) throw new Error(INVALID);
  const {phases} = record;
  if (!EXECUTION_PHASES.every((phase) => consistentPhaseCleanup(phase,
    {verdict: phases[phase], cleanup: phases.cleanup}))) throw new Error(INVALID);
  return record;
}

function readNightlyObservation({directory = DIRECTORY, date, sha, ownerUid}) {
  if (!validDate(date)) throw new Error(INVALID);
  const raw = readNightlyFile(directory, date + RECORD_SUFFIX, ownerUid, RECORD_LIMIT);
  return validateNightlyObservation(JSON.parse(raw), date, sha);
}

function malformedProtectedRow(row, keys, phase, sha) {
  return !exactKeys(row, keys) || row.sha !== sha || !Number.isSafeInteger(row.elapsedMs) ||
    row.elapsedMs < 0 || !validPhase(phase, row.verdict) || !validPhase(CLEANUP, row.cleanup) ||
    !consistentPhaseCleanup(phase, row);
}

function validProtectedPhase(row, phase, sha) {
  const progress = row && Object.hasOwn(row, PROGRESS);
  const keys = progress ? [...PHASE_RECORD_KEYS, PROGRESS] : PHASE_RECORD_KEYS;
  if (malformedProtectedRow(row, keys, phase, sha)) return false;
  if (progress) {
    return CHECK_PHASES.has(phase) &&
      validNightlyCheckProgress(row.progress, {phase, sha}, row.verdict);
  }
  return !CHECK_PHASES.has(phase) ||
    (row.verdict.outcome !== COMPLETE_OUTCOME && row.verdict.outcome !== FAILURE_OUTCOME);
}

function readProtectedPhase(directory, phase, ownerUid, sha) {
  if (!EXECUTION_PHASES.includes(phase) || !SHA.test(sha)) throw new Error(INVALID);
  const raw = readNightlyFile(directory, phase + PHASE_FILE, ownerUid, PHASE_LIMIT);
  try {
    const row = JSON.parse(raw);
    if (validProtectedPhase(row, phase, sha)) return row;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw Object.assign(new Error(MALFORMED_NIGHTLY_PHASE), {code: MALFORMED_NIGHTLY_PHASE});
}

function closeNightlyObservation({directory = DIRECTORY, admission, ownerUid, observedAt, phases}) {
  const {date, sha} = admission;
  if (Date.parse(observedAt) < Date.parse(admission.admittedAt)) throw new Error(INVALID);
  const record = validateNightlyObservation({schema: SCHEMA, date, sha, observedAt, phases},
    date, sha);
  assertNightlyDirectory(directory, ownerUid);
  persistNightlyRecord(directory, record, () => true);
  const closed = readNightlyObservation({directory, date, sha, ownerUid});
  if (!isDeepStrictEqual(closed, record)) throw new Error(CONFLICT);
  return closed;
}

export {DIRECTORY as NIGHTLY_OBSERVATIONS_DIRECTORY, PHASES as NIGHTLY_PHASES,
  CORPUS_PROOF_UNAVAILABLE, MALFORMED_NIGHTLY_PHASE, closeNightlyObservation,
  EXECUTION_PHASES as NIGHTLY_EXECUTION_PHASES,
  INSUFFICIENT_HOSTS_REASON as NIGHTLY_INSUFFICIENT_HOSTS_REASON,
  UNSTAFFED_REASON as NIGHTLY_UNSTAFFED_REASON, consistentPhaseCleanup, readNightlyObservation, readProtectedPhase,
  validateNightlyObservation, validPhase};

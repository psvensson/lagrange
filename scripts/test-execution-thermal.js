// Only the automatic push gate can accept a measured interruption. The
// original run remains incomplete and its settled evidence remains visible.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {IMPORT_GRAPH_PATH} from './checks/impact-proof-cone-constants.js';
import {MOVIELENS_DATA_RELATIVE_PATH} from './checks/change-selection-constants.js';
import {THERMAL_REFUSAL_EXIT, THERMAL_THRESHOLDS} from './checks/wait-for-thermal-headroom.js';

const THERMAL_SECTION = 'placement-thermal-interruption';
const DIGEST = /^[a-f0-9]{64}$/u;
const NODE = /^v\d+\.\d+\.\d+$/u;
const ABORT = new Map([
  ['CPU package', THERMAL_THRESHOLDS.CPU_ABORT_C],
  ['NVMe Composite', THERMAL_THRESHOLDS.NVME_COMPOSITE_ABORT_C],
  ['NVMe', THERMAL_THRESHOLDS.NVME_AUX_ABORT_C],
]);
const HASH = 'sha256';
const HEX = 'hex';
const PUSH = new Set(['push-gate', 'push-gate-predecessor']);
const FACTOR = 'LAGRANGE_TEST_MACHINE_FACTOR';
const POLICY = ['TAP_TIMEOUT', 'TAP_TIMEOUT_FLOOR', 'LAGRANGE_TEST_MAX_OLD_SPACE_MB',
  'NODE_OPTIONS', 'CI', 'GITHUB_ACTIONS'];
const INPUTS = [IMPORT_GRAPH_PATH, MOVIELENS_DATA_RELATIVE_PATH];
const MEASURED_ABORT =
  /^thermal: thermal-headroom-exhausted - (CPU package|NVMe Composite|NVMe) (\d+)C >= (\d+)C abort$/u;

function measuredAbort(line) {
  const match = MEASURED_ABORT.exec(line);
  if (!match) return false;
  const [, sensor, value, limit] = match;
  return Number(value) >= Number(limit) && ABORT.get(sensor) === Number(limit);
}

function thermalBinding(run, reason) {
  return createHash(HASH).update(JSON.stringify([
    run.runId, run.checkout, run.envelope, run.planned, run.settled, reason,
  ])).digest(HEX);
}

function digest(value) {
  return typeof value === 'string' && DIGEST.test(value);
}

function measuredRun(run, candidate) {
  const {checkout, envelope} = run;
  const {inputs, env, host, node, lockInstalledDigest} = envelope ?? {};
  return checkout?.clean === true && checkout.head === candidate.sha &&
    checkout.tree === candidate.tree && typeof host === 'string' && host.length > 0 &&
    typeof node === 'string' && NODE.test(node) && digest(lockInstalledDigest) &&
    inputs && !Array.isArray(inputs) && Object.keys(inputs).length === INPUTS.length &&
    INPUTS.every((key) => digest(inputs[key])) &&
    env && Object.keys(env).length === POLICY.length + 1 &&
    (env[FACTOR] === null || (typeof env[FACTOR] === 'string' &&
     Number.isFinite(Number(env[FACTOR])) && Number(env[FACTOR]) >= 1)) &&
    POLICY.every((key) => env[key] === null || typeof env[key] === 'string');
}

function firstPass(result) {
  const attempt = result?.attempts?.[0];
  return result?.ok === true && Number.isSafeInteger(result.assertions) &&
    result.assertions > 0 && Array.isArray(result.attempts) && result.attempts.length === 1 &&
    attempt?.attempt === 1 && attempt.ok === true && attempt.assertions === result.assertions;
}

function validPartial(run, report) {
  const stop = run?.thermalStop;
  if (stop?.kind !== THERMAL_SECTION || stop.runId !== run.runId ||
      run.complete !== false || stop.status !== THERMAL_REFUSAL_EXIT ||
      !measuredAbort(stop.reason) ||
      !measuredRun(run, report.candidate) || stop.binding !== thermalBinding(run, stop.reason) ||
      !Array.isArray(run.planned) || !Array.isArray(run.settled) ||
      run.settled.length === 0 || run.settled.length >= run.planned.length) return false;
  const planned = new Set(run.planned);
  return planned.size === run.planned.length &&
    run.planned.every((file) => report.planned.includes(file)) &&
    run.settled.every((result) => firstPass(result) && planned.delete(result.file));
}

function replacement(other, run, report, result) {
  if (other.complete !== true || other.exitStatus !== 0 || !firstPass(result) ||
      !Array.isArray(other.planned) || !other.planned.includes(result.file) ||
      !measuredRun(other, report.candidate) || !Array.isArray(other.settled)) return false;
  const records = other.settled.filter((entry) => entry?.file === result.file);
  const a = run.envelope;
  const b = other.envelope;
  return records.length === 1 && isDeepStrictEqual(records[0], result) &&
    a.node === b.node && isDeepStrictEqual(a.inputs, b.inputs) &&
    (a.host !== b.host || a.lockInstalledDigest === b.lockInstalledDigest) &&
    POLICY.every((key) => a.env[key] === b.env[key]);
}

// Never let an END omit or replace a FILE verdict for this plan.
function consistentResults(other, needed) {
  if (!Array.isArray(other.settled)) return false;
  if (!other.complete) return true;
  return Array.isArray(other.results) && other.settled.every((entry) =>
    !needed.has(entry?.file) || other.results.some((result) => isDeepStrictEqual(result, entry)));
}

function coveredThermalStop(run, report) {
  if (!PUSH.has(report.producer?.kind) || !validPartial(run, report) ||
      report.deltaContinuation || report.continuation || report.reusedProofs?.length) return false;
  const needed = new Set(run.planned);
  const covered = new Set(run.settled.map((result) => result.file));
  let later = false;
  for (const other of report.runs) {
    if (other === run) {
      later = true;
      continue;
    }
    if (!other?.runId || other.runId === run.runId) return false;
    const results = other.complete ? other.results : other.settled;
    if (!consistentResults(other, needed)) return false;
    for (const result of results) {
      if (!needed.has(result?.file)) continue;
      if (!later || covered.has(result.file) ||
          !replacement(other, run, report, result)) return false;
      covered.add(result.file);
    }
  }
  return covered.size === needed.size;
}

export {THERMAL_SECTION, coveredThermalStop, measuredAbort, thermalBinding};

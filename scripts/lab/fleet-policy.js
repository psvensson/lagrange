// Canonical fleet-only placement policy, Harnessd native request bounds,
// and typed refusal/outstanding-obligation shapes for Lagrange.

import {Buffer} from 'node:buffer';
import {NATIVE_MAX_BUNDLE_BYTES} from './placement-scheduler.js';

const PLACEMENT_ENV = 'LAGRANGE_PLACEMENT';
const PLACEMENT_MODE = Object.freeze({
  AUTO: 'auto',
  LOCAL: 'local',
  FLEET: 'fleet',
});

// Exact bounds enforced by ~/.local/share/harnessd/native-work-v1/src/native-lab-work.js:
// - each argv string <= 65536 bytes and contains no NUL byte
// - total framed spec.argv (including wrapper + host/worker/requestId) <= 1 MiB
// - raw bundle <= 720 KiB (NATIVE_MAX_BUNDLE_BYTES)
const HARNESSD_LIMITS = Object.freeze({
  MAX_BUNDLE_BYTES: NATIVE_MAX_BUNDLE_BYTES,
  MAX_ARG_BYTES: 65536,
  MAX_TOTAL_ARGV_BYTES: 1024 * 1024,
  ARG_FRAMING_OVERHEAD_BYTES: 9,
  WRAPPER_OVERHEAD_BYTES: 4096,
});

const FLEET_REFUSAL_CODE = Object.freeze({
  INVALID_PLACEMENT_MODE: 'fleet-invalid-placement-mode',
  LOCAL_FORBIDDEN: 'fleet-local-execution-forbidden',
  NO_ELIGIBLE_HOST: 'fleet-no-eligible-host',
  HOST_LOST_NO_PEER: 'fleet-host-lost-no-peer',
  DIRTY_CHECKOUT: 'fleet-dirty-checkout-refused',
  CHECK_BASE_UNRESOLVED: 'fleet-check-base-unresolved',
  FAIL_FAST_UNSUPPORTED: 'fleet-fail-fast-unsupported',
  SEMANTIC_LOCAL_FORBIDDEN: 'fleet-semantic-local-forbidden',
  PREDECESSOR_CLOSURE_UNPLACEABLE: 'fleet-predecessor-closure-unplaceable',
  REQUEST_BOUNDS_EXCEEDED: 'fleet-native-request-bounds-exceeded',
  BUNDLE_TOO_LARGE: 'fleet-bundle-exceeds-native-limit',
  UNRESOLVED_NATIVE_REQUEST: 'fleet-unresolved-native-request',
  PREPARATION_FAILED: 'fleet-worker-preparation-failed',
  OFFLINE_DEPS_MISSING: 'fleet-offline-dependencies-missing',
  NATIVE_ADDON_INCOMPATIBLE: 'fleet-native-addon-incompatible',
  TOOL_MISSING: 'fleet-required-tool-missing',
  THERMAL_UNFIT: 'fleet-worker-thermal-unfit',
  TRACKED_MUTATION: 'fleet-worker-tracked-mutation',
  ACCOUNTING_INVALID: 'fleet-accounting-invalid',
});

const FLEET_REFUSAL_EXIT = 1;
const FLEET_PRIORITY_HOSTS = Object.freeze([
  'adam-laptop',
  'tv-dator',
  'adams-gamla',
  'lenovo-laptop',
]);
const FLEET_ACCOUNTING_PATH_ENV = 'LAGRANGE_FLEET_ACCOUNTING_PATH';
const FLEET_ATTEMPT_ID_ENV = 'LAGRANGE_FLEET_ATTEMPT_ID';
const FLEET_SESSION_CACHE_ENV = 'LAGRANGE_FLEET_SESSION_CACHE_PATH';
const FLEET_BASE_CACHE_DIR = '.cache/lagrange-fleet-base';
const FLEET_ALLOW_UNMEASURABLE_ENV = 'LAGRANGE_FLEET_ALLOW_UNMEASURABLE';
const PUSH_ON_RED_ENV = 'LAGRANGE_PUSH_ON_RED';
const GATE_RED_MAIN_CHECKED_ENV = 'LAGRANGE_GATE_RED_MAIN_CHECKED';
const PRIVATE_TMP_CAPABILITY = 'privateTmpOwnership';
const DOCKER_UNAVAILABLE_REASON = 'native-sandbox-no-docker-socket';
const EXCLUDED_FLEET_HOSTS = Object.freeze(['local-workstation']);
const FLEET_FORBIDDEN_AMBIENT_ENVS = Object.freeze([
  'LAGRANGE_FLEET_ACCOUNTING_PATH',
  'LAGRANGE_FLEET_ATTEMPT_ID',
  'LAGRANGE_FLEET_PLAN_DIGEST',
  'LAGRANGE_FLEET_EXPECTATIONS_PATH',
  'LAGRANGE_PUSH_SKIP_TESTS',
  'LAGRANGE_GATE_ALREADY_PROVED_SHA',
  PUSH_ON_RED_ENV,
  GATE_RED_MAIN_CHECKED_ENV,
  'LAGRANGE_EXECUTION_REPORT',
  'LAGRANGE_SKIP_PRECOMMIT',
  'LAGRANGE_SKIP_THERMAL_GATE',
  'LAGRANGE_FLEET_ALLOW_UNMEASURABLE',
]);
const FLEET_ERROR_NAME = 'FleetOnlyRefusalError';
const DEFAULT_OBLIGATION_LABEL = 'obligation';
const UTF8_ENCODING = 'utf8';
const ENABLED_VALUE = '1';
const EMPTY = '';
const NEWLINE = '\n';
const NUL_CHAR = '\0';

const PLACEMENT_MODE_LOOKUP = Object.freeze({
  [EMPTY]: PLACEMENT_MODE.AUTO,
  [PLACEMENT_MODE.AUTO]: PLACEMENT_MODE.AUTO,
  [PLACEMENT_MODE.LOCAL]: PLACEMENT_MODE.LOCAL,
  [PLACEMENT_MODE.FLEET]: PLACEMENT_MODE.FLEET,
  'fleet-only': PLACEMENT_MODE.FLEET,
});

function resolvePlacementMode(env = process.env) {
  const raw = env?.[PLACEMENT_ENV];
  const normalized = raw === undefined || raw === null ?
    EMPTY : String(raw).trim().toLowerCase();
  if (Object.hasOwn(PLACEMENT_MODE_LOOKUP, normalized)) {
    return PLACEMENT_MODE_LOOKUP[normalized];
  }
  throw new FleetOnlyRefusalError(
    FLEET_REFUSAL_CODE.INVALID_PLACEMENT_MODE,
    `unsupported ${PLACEMENT_ENV} mode: ${String(raw)}`,
  );
}

function isFleetOnlyMode(env = process.env) {
  return resolvePlacementMode(env) === PLACEMENT_MODE.FLEET;
}

function allowUnmeasurableWorkers(env = process.env) {
  return env?.[FLEET_ALLOW_UNMEASURABLE_ENV] === ENABLED_VALUE;
}

class FleetOnlyRefusalError extends Error {
  constructor(code, message, {outstanding = [], details = null} = {}) {
    super(message);
    this.name = FLEET_ERROR_NAME;
    this.code = code;
    this.outstanding = Array.isArray(outstanding) ? [...outstanding] : [];
    this.details = details;
    this.exitCode = FLEET_REFUSAL_EXIT;
  }
}

function formatOutstandingObligations(errorOrRefusal) {
  const code = errorOrRefusal?.code || FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST;
  const message = errorOrRefusal?.message || String(errorOrRefusal);
  const outstanding = Array.isArray(errorOrRefusal?.outstanding) ?
    errorOrRefusal.outstanding : [];
  const lines = [`fleet-only refusal (${code}): ${message}`];
  for (const item of outstanding) {
    if (typeof item === 'string') {
      lines.push(`  outstanding: ${item}`);
    } else if (item && typeof item === 'object') {
      const label = item.file || item.id || item.stage || DEFAULT_OBLIGATION_LABEL;
      const reason = item.reason ? ` (${item.reason})` : EMPTY;
      lines.push(`  outstanding: ${label}${reason}`);
    }
  }
  return lines.join(NEWLINE);
}

function validateNativeRequestBounds({
  argv,
  bundleBytes = 0,
  maxBundleBytes = HARNESSD_LIMITS.MAX_BUNDLE_BYTES,
  maxArgBytes = HARNESSD_LIMITS.MAX_ARG_BYTES,
  maxTotalRequestBytes = HARNESSD_LIMITS.MAX_TOTAL_ARGV_BYTES,
  wrapperOverheadBytes = HARNESSD_LIMITS.WRAPPER_OVERHEAD_BYTES,
}) {
  const violations = [];
  const validBundle = Number.isFinite(bundleBytes) && bundleBytes >= 0 &&
    bundleBytes <= maxBundleBytes;
  if (!validBundle) {
    violations.push(
      `${FLEET_REFUSAL_CODE.BUNDLE_TOO_LARGE}: ${bundleBytes} > ${maxBundleBytes} bytes`,
    );
  }
  let totalRequestBytes = wrapperOverheadBytes;
  if (!Array.isArray(argv) || argv.length === 0) {
    violations.push(`${FLEET_REFUSAL_CODE.REQUEST_BOUNDS_EXCEEDED}: argv must be a non-empty array`);
  } else {
    for (let idx = 0; idx < argv.length; idx += 1) {
      const entry = argv[idx];
      if (typeof entry !== 'string' || entry.includes(NUL_CHAR)) {
        violations.push(`${FLEET_REFUSAL_CODE.REQUEST_BOUNDS_EXCEEDED}: invalid argv[${idx}]`);
        continue;
      }
      const argBytes = Buffer.byteLength(entry, UTF8_ENCODING);
      if (argBytes > maxArgBytes) {
        violations.push(
          `${FLEET_REFUSAL_CODE.REQUEST_BOUNDS_EXCEEDED}: argv[${idx}] ` +
          `${argBytes} > ${maxArgBytes} bytes`,
        );
      }
      totalRequestBytes += argBytes + HARNESSD_LIMITS.ARG_FRAMING_OVERHEAD_BYTES;
    }
    if (totalRequestBytes > maxTotalRequestBytes) {
      violations.push(
        `${FLEET_REFUSAL_CODE.REQUEST_BOUNDS_EXCEEDED}: total request ` +
        `${totalRequestBytes} > ${maxTotalRequestBytes} bytes`,
      );
    }
  }
  return {
    ok: violations.length === 0,
    bundleBytes,
    totalRequestBytes,
    maxBundleBytes,
    maxTotalRequestBytes,
    reasons: violations,
  };
}

function hostPriorityRank(hostName) {
  const index = FLEET_PRIORITY_HOSTS.indexOf(hostName);
  return index >= 0 ? index : FLEET_PRIORITY_HOSTS.length;
}

function findForbiddenFleetAmbientEnvs(env = process.env) {
  if (!env || typeof env !== 'object') return [];
  const present = [];
  for (const name of FLEET_FORBIDDEN_AMBIENT_ENVS) {
    const value = env[name];
    if (typeof value === 'string' && value.trim().length > 0) {
      present.push(name);
    }
  }
  return present;
}

function compareHostPriority(left, right) {
  const rankDiff = hostPriorityRank(left) - hostPriorityRank(right);
  if (rankDiff !== 0) return rankDiff;
  return left < right ? -1 : (left > right ? 1 : 0);
}

export {
  DOCKER_UNAVAILABLE_REASON,
  EXCLUDED_FLEET_HOSTS,
  FLEET_ACCOUNTING_PATH_ENV,
  FLEET_ATTEMPT_ID_ENV,
  FLEET_BASE_CACHE_DIR,
  FLEET_FORBIDDEN_AMBIENT_ENVS,
  FLEET_PRIORITY_HOSTS,
  FLEET_REFUSAL_CODE,
  FLEET_SESSION_CACHE_ENV,
  FleetOnlyRefusalError,
  GATE_RED_MAIN_CHECKED_ENV,
  HARNESSD_LIMITS,
  PLACEMENT_ENV,
  PLACEMENT_MODE,
  PRIVATE_TMP_CAPABILITY,
  PUSH_ON_RED_ENV,
  allowUnmeasurableWorkers,
  compareHostPriority,
  findForbiddenFleetAmbientEnvs,
  formatOutstandingObligations,
  hostPriorityRank,
  isFleetOnlyMode,
  resolvePlacementMode,
  validateNativeRequestBounds,
};

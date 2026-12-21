/**
 * Canonical Node.js runtime support contract and semver range evaluator.
 *
 * Pure, zero-external-dependency, safe for single-executable builds. Enforces
 * both the supported Node.js 22 LTS range (`>=22.20.0 <23.0.0`) and presence
 * of required runtime worker CPU-accounting APIs (`process.threadCpuUsage` and
 * `Worker.prototype.cpuUsage`).
 */

import {Worker} from 'node:worker_threads';

const SUPPORTED_NODE_ENGINE = '>=22.20.0 <23.0.0';
const SUPPORTED_NODE_FLOOR = '22.20.0';

const NODE_RUNTIME_ERROR_CODE = 'ERR_UNSUPPORTED_NODE_RUNTIME';
const NODE_RUNTIME_ERROR_NAME = 'NodeRuntimeSupportError';

const EMPTY_TEXT = '';
const SPACE = ' ';
const COMMA_SEPARATOR = ', ';
const VERSION_SEPARATOR = '.';
const RANGE_OR_SEPARATOR = '||';
const FIRST_CAPTURE_GROUP = '$1';
const OPERATOR_SPACE_PATTERN = /(>=|<=|>|<|=|\^)\s+/gu;
const WHITESPACE_PATTERN = /\s+/u;
const SEMVER_TRIPLET_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)$/u;
const COMPARATOR_TOKEN_PATTERN = /^(>=|<=|>|<|=|\^)?v?(\d+)\.(\d+)\.(\d+)$/u;
const ZERO_MAJOR_OR_MINOR = 0;
const PATCH_INCREMENT = 1;

const COMPARATOR_OP = Object.freeze({
  CARET: '^',
  EQ: '=',
  GT: '>',
  GTE: '>=',
  LT: '<',
  LTE: '<=',
});

const REQUIRED_API = Object.freeze({
  THREAD_CPU_USAGE: 'process.threadCpuUsage',
  WORKER_CPU_USAGE: 'Worker.prototype.cpuUsage',
});

const RANGE_INVALID_REASON = Object.freeze({
  EMPTY_BRANCH: 'empty_branch',
  EMPTY_RANGE: 'empty_range',
  MALFORMED_COMPARATOR: 'malformed_comparator',
  MISSING_FLOOR: 'missing_floor',
  NOT_A_STRING: 'not_a_string',
  UNSATISFIABLE_BRANCH: 'unsatisfiable_branch',
});

const REQUIRED_API_KEY = Object.freeze({
  THREAD_CPU_USAGE: 'threadCpuUsage',
  WORKER_CPU_USAGE: 'cpuUsage',
});

const SUPPORT_REFUSAL_REASON = Object.freeze({
  MISSING_REQUIRED_APIS: 'missing_required_apis',
  SUPPORTED: 'supported',
  UNPARSEABLE_NODE_VERSION: 'unparseable_node_version',
  VERSION_OUT_OF_RANGE: 'version_out_of_range',
});

const UNKNOWN_VERSION_LABEL = 'unknown';
const RUNTIME_RATIONALE =
  'Lagrange requires Node.js 22 LTS (22.20.0 <= version < 23.0.0) because ' +
  'process.threadCpuUsage and Worker.prototype.cpuUsage (WASI worker CPU ' +
  'enforcement) arrived in Node 22.19.0, @napi-rs/lzma requires ^22.20, and ' +
  'better-sqlite3@11 targets Node 22 LTS.';
const REMEDIATION_HINT =
  'Install Node.js 22.20.0 or a newer 22.x LTS release (for example via nvm ' +
  'or nodejs.org) and retry.';

const EMPTY_BRANCHES = Object.freeze([]);
const EMPTY_APIS = Object.freeze([]);

function invalidRangeResult(reason, range = EMPTY_TEXT) {
  return Object.freeze({
    branches: EMPTY_BRANCHES,
    floor: null,
    range,
    reason,
    valid: false,
  });
}

function buildTriplet(majorText, minorText, patchText) {
  const major = Number(majorText);
  const minor = Number(minorText);
  const patch = Number(patchText);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) ||
      !Number.isSafeInteger(patch)) {
    return null;
  }
  return Object.freeze([major, minor, patch]);
}

function formatTriplet(triplet) {
  return `${triplet[0]}${VERSION_SEPARATOR}${triplet[1]}` +
    `${VERSION_SEPARATOR}${triplet[2]}`;
}

function compareTriplets(left, right) {
  if (left[0] !== right[0]) return left[0] - right[0];
  if (left[1] !== right[1]) return left[1] - right[1];
  return left[2] - right[2];
}

function parseSemverTriplet(raw) {
  if (typeof raw !== 'string') return null;
  const match = SEMVER_TRIPLET_PATTERN.exec(raw.trim());
  if (!match) return null;
  const [, majorText, minorText, patchText] = match;
  return buildTriplet(majorText, minorText, patchText);
}

function caretUpperBound(triplet) {
  const [major, minor, patch] = triplet;
  if (major > ZERO_MAJOR_OR_MINOR) {
    return Object.freeze([major + PATCH_INCREMENT, ZERO_MAJOR_OR_MINOR, ZERO_MAJOR_OR_MINOR]);
  }
  if (minor > ZERO_MAJOR_OR_MINOR) {
    return Object.freeze([ZERO_MAJOR_OR_MINOR, minor + PATCH_INCREMENT, ZERO_MAJOR_OR_MINOR]);
  }
  return Object.freeze([ZERO_MAJOR_OR_MINOR, ZERO_MAJOR_OR_MINOR, patch + PATCH_INCREMENT]);
}

function expandComparatorToken(token) {
  const match = COMPARATOR_TOKEN_PATTERN.exec(token);
  if (!match) return null;
  const [, rawOp, majorText, minorText, patchText] = match;
  const op = rawOp || COMPARATOR_OP.EQ;
  const version = buildTriplet(majorText, minorText, patchText);
  if (!version) return null;
  if (op === COMPARATOR_OP.CARET) {
    return [
      Object.freeze({op: COMPARATOR_OP.GTE, version}),
      Object.freeze({op: COMPARATOR_OP.LT, version: caretUpperBound(version)}),
    ];
  }
  return [Object.freeze({op, version})];
}

function comparatorLowerFloor(comparator) {
  if (comparator.op === COMPARATOR_OP.GTE || comparator.op === COMPARATOR_OP.EQ) {
    return comparator.version;
  }
  if (comparator.op === COMPARATOR_OP.GT) {
    return Object.freeze([
      comparator.version[0],
      comparator.version[1],
      comparator.version[2] + PATCH_INCREMENT,
    ]);
  }
  return null;
}

function matchesComparator(version, comparator) {
  const delta = compareTriplets(version, comparator.version);
  if (comparator.op === COMPARATOR_OP.GTE) return delta >= 0;
  if (comparator.op === COMPARATOR_OP.GT) return delta > 0;
  if (comparator.op === COMPARATOR_OP.LTE) return delta <= 0;
  if (comparator.op === COMPARATOR_OP.LT) return delta < 0;
  return delta === 0;
}

function higherFloor(currentFloor, comparator) {
  const candidateFloor = comparatorLowerFloor(comparator);
  if (!candidateFloor) return currentFloor;
  if (!currentFloor || compareTriplets(candidateFloor, currentFloor) > 0) {
    return candidateFloor;
  }
  return currentFloor;
}

function parseRangeBranch(rawBranch) {
  const trimmed = rawBranch.trim();
  if (trimmed.length === 0) {
    return {error: RANGE_INVALID_REASON.EMPTY_BRANCH};
  }
  const tokens = trimmed
    .replace(OPERATOR_SPACE_PATTERN, FIRST_CAPTURE_GROUP)
    .split(WHITESPACE_PATTERN);
  const comparators = [];
  let branchFloor = null;
  for (const token of tokens) {
    const expanded = expandComparatorToken(token);
    if (!expanded) {
      return {error: RANGE_INVALID_REASON.MALFORMED_COMPARATOR};
    }
    for (const comparator of expanded) {
      comparators.push(comparator);
      branchFloor = higherFloor(branchFloor, comparator);
    }
  }
  if (!branchFloor) {
    return {error: RANGE_INVALID_REASON.MISSING_FLOOR};
  }
  const floorSatisfiesAll = comparators.every(
    (comparator) => matchesComparator(branchFloor, comparator),
  );
  if (!floorSatisfiesAll) {
    return {error: RANGE_INVALID_REASON.UNSATISFIABLE_BRANCH};
  }
  return {
    comparators: Object.freeze(comparators),
    floor: branchFloor,
  };
}

function parseNodeEngineRange(rangeExpression) {
  if (typeof rangeExpression !== 'string') {
    return invalidRangeResult(RANGE_INVALID_REASON.NOT_A_STRING);
  }
  const normalized = rangeExpression.trim();
  if (normalized.length === 0) {
    return invalidRangeResult(RANGE_INVALID_REASON.EMPTY_RANGE);
  }
  const rawBranches = normalized.split(RANGE_OR_SEPARATOR);
  const branches = [];
  let lowestFloor = null;
  for (const rawBranch of rawBranches) {
    const parsedBranch = parseRangeBranch(rawBranch);
    if (parsedBranch.error) {
      return invalidRangeResult(parsedBranch.error, normalized);
    }
    branches.push(parsedBranch.comparators);
    if (!lowestFloor || compareTriplets(parsedBranch.floor, lowestFloor) < 0) {
      lowestFloor = parsedBranch.floor;
    }
  }
  return Object.freeze({
    branches: Object.freeze(branches),
    floor: formatTriplet(lowestFloor),
    range: normalized,
    reason: null,
    valid: true,
  });
}

function nodeVersionSatisfiesRange(version, rangeExpression) {
  const parsedVersion = parseSemverTriplet(version);
  if (!parsedVersion) return false;
  const parsedRange = parseNodeEngineRange(rangeExpression);
  if (!parsedRange.valid) return false;
  return parsedRange.branches.some((branch) =>
    branch.every((comparator) => matchesComparator(parsedVersion, comparator)),
  );
}

class NodeRuntimeSupportError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = NODE_RUNTIME_ERROR_NAME;
    this.code = NODE_RUNTIME_ERROR_CODE;
    this.details = Object.freeze({...details});
  }
}

function hasCallableMember(target, key) {
  return target !== null && target !== undefined && Reflect.get(target, key) instanceof Function;
}

function detectMissingRuntimeApis(overrides) {
  const hasThreadCpuUsage = overrides.hasThreadCpuUsage === undefined ?
    hasCallableMember(process, REQUIRED_API_KEY.THREAD_CPU_USAGE) :
    Boolean(overrides.hasThreadCpuUsage);
  const hasWorkerCpuUsage = overrides.hasWorkerCpuUsage === undefined ?
    hasCallableMember(Worker?.prototype, REQUIRED_API_KEY.WORKER_CPU_USAGE) :
    Boolean(overrides.hasWorkerCpuUsage);
  const missing = [];
  if (!hasThreadCpuUsage) missing.push(REQUIRED_API.THREAD_CPU_USAGE);
  if (!hasWorkerCpuUsage) missing.push(REQUIRED_API.WORKER_CPU_USAGE);
  return missing.length === 0 ? EMPTY_APIS : Object.freeze(missing);
}

function resolveSupportOutcome(parsedVersion, versionInRange, missingApis) {
  if (!parsedVersion) return SUPPORT_REFUSAL_REASON.UNPARSEABLE_NODE_VERSION;
  else if (!versionInRange) return SUPPORT_REFUSAL_REASON.VERSION_OUT_OF_RANGE;
  else if (missingApis.length > 0) return SUPPORT_REFUSAL_REASON.MISSING_REQUIRED_APIS;
  else return SUPPORT_REFUSAL_REASON.SUPPORTED;
}

function evaluateNodeRuntimeSupport(overrides = {}) {
  const nodeVersion = overrides.nodeVersion === undefined ?
    process.version :
    overrides.nodeVersion;
  const parsedVersion = parseSemverTriplet(nodeVersion);
  const versionInRange = parsedVersion !== null &&
    nodeVersionSatisfiesRange(nodeVersion, SUPPORTED_NODE_ENGINE);
  const missingApis = detectMissingRuntimeApis(overrides);
  const outcome = resolveSupportOutcome(parsedVersion, versionInRange, missingApis);
  const supported = outcome === SUPPORT_REFUSAL_REASON.SUPPORTED;
  return Object.freeze({
    code: supported ? null : NODE_RUNTIME_ERROR_CODE,
    floor: SUPPORTED_NODE_FLOOR,
    missingApis,
    nodeVersion,
    reason: supported ? null : outcome,
    supported,
    supportedRange: SUPPORTED_NODE_ENGINE,
  });
}

function formatUnsupportedRuntimeMessage(assessment) {
  const detected = typeof assessment.nodeVersion === 'string' &&
    assessment.nodeVersion.trim().length > 0 ?
    assessment.nodeVersion.trim() :
    UNKNOWN_VERSION_LABEL;
  const apiDetail = assessment.missingApis.length > 0 ?
    ` Missing required runtime API(s): ${assessment.missingApis.join(COMMA_SEPARATOR)}.` :
    EMPTY_TEXT;
  return `[${NODE_RUNTIME_ERROR_CODE}] Unsupported Node.js runtime ${detected}; ` +
    `supported range is ${assessment.supportedRange}.${apiDetail}${SPACE}` +
    `${RUNTIME_RATIONALE}${SPACE}${REMEDIATION_HINT}`;
}

function assertSupportedNodeRuntime(overrides = {}) {
  const assessment = evaluateNodeRuntimeSupport(overrides);
  if (!assessment.supported) {
    throw new NodeRuntimeSupportError(
      formatUnsupportedRuntimeMessage(assessment),
      assessment,
    );
  }
  return assessment;
}

export {
  NodeRuntimeSupportError,
  SUPPORTED_NODE_ENGINE,
  SUPPORTED_NODE_FLOOR,
  assertSupportedNodeRuntime,
  evaluateNodeRuntimeSupport,
  nodeVersionSatisfiesRange,
  parseNodeEngineRange,
  parseSemverTriplet,
};

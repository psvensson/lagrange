// Pure AST WHERE-predicate evaluator for StatementWriteFootprintRecord.
// Extracts bounded exact full-PK tuples and contiguous leading PK-prefix spans
// (1 <= k < pkCols.length) across =, IN, AND, and OR, failing closed on
// non-leading, range-only, nullable, non-canonical, or over-bound (>64) clauses.

import {
  normalizePkScalar,
} from './partition-locking-read-command-constants.js';

const NUM_ZERO = 0;
const NUM_ONE = 1;
const TYPE_STRING = 'string';
const TYPE_NUMBER = 'number';
const TYPE_BIGINT = 'bigint';
const TYPE_OBJECT = 'object';
const SQLITE_INT64_BITS = 64;
const SQLITE_NUMERIC_TEXT_RE = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/u;

const NODE_TYPE_LITERAL = 'literal';
const NODE_TYPE_UNARY = 'unary';
const NODE_TYPE_PARAMETER = 'parameter';
const NODE_TYPE_COLUMN = 'column';
const NODE_TYPE_COLUMN_REF = 'column_ref';
const NODE_TYPE_BINARY = 'binary';
const NODE_TYPE_IN = 'in';

const OP_EQUALS = '=';
const OP_AND = 'AND';
const OP_OR = 'OR';
const OP_PLUS = '+';
const OP_MINUS = '-';

const CARTESIAN_KIND_NONE = 'none';
const CARTESIAN_KIND_OVERFLOW = 'overflow';
const CARTESIAN_KIND_EXACT = 'exact';
const CARTESIAN_KIND_PREFIX = 'prefix';

const ALLOWED_COLUMN_NODE_TYPES = Object.freeze([
  NODE_TYPE_COLUMN,
  NODE_TYPE_COLUMN_REF,
  '',
]);

const UNSCOPED_WHERE_EVAL = Object.freeze({
  scoped: false,
  colMap: null,
  exactTuples: null,
  prefixTuples: null,
});

function isCanonicalPkScalar(value) {
  if (typeof value === TYPE_NUMBER) return Number.isSafeInteger(value);
  if (typeof value === TYPE_BIGINT) return BigInt.asIntN(SQLITE_INT64_BITS, value) === value;
  if (typeof value !== TYPE_STRING || value.length === NUM_ZERO) return false;
  if (!SQLITE_NUMERIC_TEXT_RE.test(value)) return true;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && String(parsed) === value;
}

function encodeCanonicalPkTupleKey(tuple) {
  const items = Array.isArray(tuple) ? tuple : [tuple];
  if (items.length === NUM_ZERO) return '';
  const parts = items.map((item) => String(normalizePkScalar(item)));
  return parts.length === NUM_ONE ? parts[NUM_ZERO] : JSON.stringify(parts);
}

function resolveParameterValue(node, params, ast) {
  const rawIdx = typeof node.index === TYPE_NUMBER ? node.index : -NUM_ONE;
  if (rawIdx < NUM_ZERO || !Array.isArray(params)) return undefined;
  const mapping = ast?._paramMapping;
  const paramIdx = Array.isArray(mapping) && rawIdx < mapping.length ?
    Number(mapping[rawIdx]) - NUM_ONE : rawIdx;
  return paramIdx >= NUM_ZERO && paramIdx < params.length ? params[paramIdx] : undefined;
}

function resolveParameterScalar(node, params, ast) {
  const val = resolveParameterValue(node, params, ast);
  return isCanonicalPkScalar(val) ? normalizePkScalar(val) : undefined;
}

function isExplicitNullNode(node, params, ast) {
  if (!node || typeof node !== TYPE_OBJECT) return false;
  const nodeType = String(node.type ?? '').toLowerCase();
  if (nodeType === NODE_TYPE_LITERAL) return node.value === null;
  if (nodeType === NODE_TYPE_PARAMETER) return resolveParameterValue(node, params, ast) === null;
  return false;
}

function resolveUnaryScalar(node) {
  const op = String(node.operator ?? '');
  if (op !== OP_MINUS && op !== OP_PLUS) return undefined;
  const inner = node.operand ?? node.expr;
  const innerType = String(inner?.type ?? '').toLowerCase();
  if (innerType !== NODE_TYPE_LITERAL ||
      typeof inner.value !== TYPE_NUMBER ||
      !Number.isFinite(inner.value)) {
    return undefined;
  }
  const rawVal = op === OP_MINUS ? -inner.value : inner.value;
  return isCanonicalPkScalar(rawVal) ? normalizePkScalar(rawVal) : undefined;
}

function extractScalarValueFromNode(node, params, ast) {
  if (!node || typeof node !== TYPE_OBJECT) return undefined;
  const nodeType = String(node.type ?? '').toLowerCase();
  if (nodeType === NODE_TYPE_LITERAL) {
    return isCanonicalPkScalar(node.value) ? normalizePkScalar(node.value) : undefined;
  }
  if (nodeType === NODE_TYPE_UNARY) return resolveUnaryScalar(node);
  if (nodeType === NODE_TYPE_PARAMETER) return resolveParameterScalar(node, params, ast);
  return undefined;
}

const COLUMN_QUALIFIER_SEPARATOR = '.';

function extractColumnIdentifierFromNode(node) {
  if (!node || typeof node !== TYPE_OBJECT) return null;
  const nodeType = String(node.type || '').toLowerCase();
  if (!ALLOWED_COLUMN_NODE_TYPES.includes(nodeType)) return null;
  const raw = node.column || node.name;
  if (typeof raw !== TYPE_STRING || raw.length === NUM_ZERO) return null;
  const parts = raw.split(COLUMN_QUALIFIER_SEPARATOR);
  const stripped = parts[parts.length - NUM_ONE];
  const cleaned = stripped.trim().replace(/^["'`]|["'`]$/gu, '').toLowerCase();
  return cleaned.length > NUM_ZERO ? cleaned : null;
}

function deduplicateScalars(values) {
  const seen = new Set();
  const out = [];
  for (let i = NUM_ZERO; i < values.length; i += NUM_ONE) {
    const v = values[i];
    const key = String(v);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(v);
    }
  }
  return out;
}

function normalizedTupleParts(tuple) {
  return tuple.map((item) => String(normalizePkScalar(item)));
}

function tupleMatchesPrefix(tuple, prefix) {
  if (tuple.length < prefix.length) return false;
  for (let i = NUM_ZERO; i < prefix.length; i += NUM_ONE) {
    if (String(normalizePkScalar(tuple[i])) !== String(normalizePkScalar(prefix[i]))) {
      return false;
    }
  }
  return true;
}

function prefixTuplesShareLeading(left, right) {
  const minLen = Math.min(left.length, right.length);
  for (let i = NUM_ZERO; i < minLen; i += NUM_ONE) {
    if (String(normalizePkScalar(left[i])) !== String(normalizePkScalar(right[i]))) {
      return false;
    }
  }
  return true;
}

function minimizePrefixTuples(prefixTuples) {
  if (!Array.isArray(prefixTuples) || prefixTuples.length === NUM_ZERO) return [];
  const entries = prefixTuples.map((tuple) => ({
    tuple,
    key: JSON.stringify(normalizedTupleParts(tuple)),
  }));
  entries.sort((a, b) => a.tuple.length - b.tuple.length || (a.key < b.key ? -NUM_ONE : NUM_ONE));
  const kept = [];
  const seen = new Set();
  for (let i = NUM_ZERO; i < entries.length; i += NUM_ONE) {
    const {tuple, key} = entries[i];
    if (seen.has(key) || kept.some((shorter) => tupleMatchesPrefix(tuple, shorter))) continue;
    seen.add(key);
    kept.push(tuple);
  }
  return kept;
}

function deduplicateAndFilterExactTuples(exactTuples, keptPrefixes) {
  if (!Array.isArray(exactTuples) || exactTuples.length === NUM_ZERO) return [];
  const seen = new Set();
  const out = [];
  for (let i = NUM_ZERO; i < exactTuples.length; i += NUM_ONE) {
    const tuple = exactTuples[i];
    const key = encodeCanonicalPkTupleKey(tuple);
    if (seen.has(key)) continue;
    if (keptPrefixes.some((prefix) => tupleMatchesPrefix(tuple, prefix))) continue;
    seen.add(key);
    out.push(tuple);
  }
  return out;
}

function wrapScopedTupleResult(exactTuples, prefixTuples, colMap, maxTuples) {
  const keptPrefixes = minimizePrefixTuples(prefixTuples);
  const keptExact = deduplicateAndFilterExactTuples(exactTuples, keptPrefixes);
  const total = keptExact.length + keptPrefixes.length;
  if (total === NUM_ZERO || total > maxTuples) {
    return UNSCOPED_WHERE_EVAL;
  }
  return {
    scoped: true,
    colMap,
    exactTuples: keptExact,
    prefixTuples: keptPrefixes,
  };
}

function leadingPrefixLengthOf(pkCols, colMap) {
  let len = NUM_ZERO;
  while (len < pkCols.length) {
    const vals = colMap.get(pkCols[len]);
    if (!vals || vals.length === NUM_ZERO) break;
    len += NUM_ONE;
  }
  return len;
}

const CARTESIAN_NONE = Object.freeze({kind: CARTESIAN_KIND_NONE});
const CARTESIAN_OVERFLOW = Object.freeze({kind: CARTESIAN_KIND_OVERFLOW});

function expandPrefixCartesianTuples(pkCols, colMap, prefixLen) {
  let acc = [[]];
  for (let i = NUM_ZERO; i < prefixLen; i += NUM_ONE) {
    const colValues = colMap.get(pkCols[i]);
    const next = [];
    for (let a = NUM_ZERO; a < acc.length; a += NUM_ONE) {
      for (let v = NUM_ZERO; v < colValues.length; v += NUM_ONE) {
        next.push([...acc[a], colValues[v]]);
      }
    }
    acc = next;
  }
  return acc;
}

function buildLeadingPrefixCartesian(pkCols, colMap, maxTuples) {
  const prefixLen = colMap ? leadingPrefixLengthOf(pkCols, colMap) : NUM_ZERO;
  if (prefixLen === NUM_ZERO) return CARTESIAN_NONE;
  let expectedCount = NUM_ONE;
  for (let i = NUM_ZERO; i < prefixLen; i += NUM_ONE) {
    expectedCount *= colMap.get(pkCols[i]).length;
    if (expectedCount > maxTuples) return CARTESIAN_OVERFLOW;
  }
  const acc = expandPrefixCartesianTuples(pkCols, colMap, prefixLen);
  return prefixLen === pkCols.length ?
    {kind: CARTESIAN_KIND_EXACT, exactTuples: acc, prefixTuples: []} :
    {kind: CARTESIAN_KIND_PREFIX, exactTuples: [], prefixTuples: acc};
}

function makeSingleColEval(col, values, pkCols, maxTuples) {
  const deduped = deduplicateScalars(values);
  if (deduped.length === NUM_ZERO || !pkCols.includes(col)) {
    return UNSCOPED_WHERE_EVAL;
  }
  const colMap = new Map([[col, deduped]]);
  const cartesian = buildLeadingPrefixCartesian(pkCols, colMap, maxTuples);
  if (cartesian.kind === CARTESIAN_KIND_OVERFLOW) {
    return UNSCOPED_WHERE_EVAL;
  }
  if (cartesian.kind === CARTESIAN_KIND_EXACT || cartesian.kind === CARTESIAN_KIND_PREFIX) {
    return {
      scoped: true,
      colMap,
      exactTuples: cartesian.exactTuples,
      prefixTuples: cartesian.prefixTuples,
    };
  }
  return {scoped: false, colMap, exactTuples: null, prefixTuples: null};
}

function evaluateEqualityNode(node, params, pkCols, ast, maxTuples) {
  const leftCol = extractColumnIdentifierFromNode(node.left);
  const rightCol = extractColumnIdentifierFromNode(node.right);
  if (leftCol !== null && rightCol === null) {
    const val = extractScalarValueFromNode(node.right, params, ast);
    return val !== undefined ?
      makeSingleColEval(leftCol, [val], pkCols, maxTuples) :
      UNSCOPED_WHERE_EVAL;
  }
  if (rightCol !== null && leftCol === null) {
    const val = extractScalarValueFromNode(node.left, params, ast);
    return val !== undefined ?
      makeSingleColEval(rightCol, [val], pkCols, maxTuples) :
      UNSCOPED_WHERE_EVAL;
  }
  return UNSCOPED_WHERE_EVAL;
}

function evaluateInNode(node, params, pkCols, ast, maxTuples) {
  if (node.negated || node.subquery || !Array.isArray(node.values) ||
      node.values.length === NUM_ZERO) {
    return UNSCOPED_WHERE_EVAL;
  }
  const col = extractColumnIdentifierFromNode(node.expression ?? node.expr ?? node.left);
  if (col === null) return UNSCOPED_WHERE_EVAL;
  const scalars = [];
  for (let i = NUM_ZERO; i < node.values.length; i += NUM_ONE) {
    const val = extractScalarValueFromNode(node.values[i], params, ast);
    if (val === undefined) return UNSCOPED_WHERE_EVAL;
    scalars.push(val);
  }
  return makeSingleColEval(col, scalars, pkCols, maxTuples);
}

function mergeAndColMaps(leftMap, rightMap) {
  if (!leftMap && !rightMap) return {contradiction: false, colMap: null};
  const merged = new Map();
  if (leftMap) {
    for (const [col, vals] of leftMap.entries()) merged.set(col, [...vals]);
  }
  if (rightMap) {
    for (const [col, rightVals] of rightMap.entries()) {
      if (!merged.has(col)) {
        merged.set(col, [...rightVals]);
      } else {
        const rightKeySet = new Set(rightVals.map(String));
        const intersected = merged.get(col).filter((v) => rightKeySet.has(String(v)));
        if (intersected.length === NUM_ZERO) return {contradiction: true, colMap: null};
        merged.set(col, intersected);
      }
    }
  }
  return {contradiction: false, colMap: merged};
}

// Loop only over `tuple.length` (not `pkCols.length`) so prefix tuples shorter
// than `pkCols.length` are filtered strictly by their bound leading coordinates.
function filterTuplesByColMap(tuples, pkCols, colMap) {
  if (!Array.isArray(tuples) || tuples.length === NUM_ZERO) return [];
  if (!colMap) return tuples;
  return tuples.filter((tuple) => {
    for (let i = NUM_ZERO; i < tuple.length; i += NUM_ONE) {
      const allowed = colMap.get(pkCols[i]);
      if (allowed && !allowed.some((v) => String(v) === String(tuple[i]))) return false;
    }
    return true;
  });
}

function hasScopedResult(evalResult) {
  if (!evalResult?.scoped) return false;
  const exactCount = Array.isArray(evalResult.exactTuples) ? evalResult.exactTuples.length : 0;
  const prefixCount = Array.isArray(evalResult.prefixTuples) ? evalResult.prefixTuples.length : 0;
  return exactCount + prefixCount > NUM_ZERO;
}

function intersectExactTuples(leftExact, rightExact, leftPrefix, rightPrefix) {
  const rightExactKeys = new Set(rightExact.map(encodeCanonicalPkTupleKey));
  const outExact = [];
  for (let i = NUM_ZERO; i < leftExact.length; i += NUM_ONE) {
    const tuple = leftExact[i];
    if (rightExactKeys.has(encodeCanonicalPkTupleKey(tuple)) ||
        rightPrefix.some((span) => tupleMatchesPrefix(tuple, span))) {
      outExact.push(tuple);
    }
  }
  for (let i = NUM_ZERO; i < rightExact.length; i += NUM_ONE) {
    const tuple = rightExact[i];
    if (leftPrefix.some((span) => tupleMatchesPrefix(tuple, span))) outExact.push(tuple);
  }
  return outExact;
}

function intersectPrefixTuples(leftPrefix, rightPrefix) {
  const outPrefix = [];
  for (let i = NUM_ZERO; i < leftPrefix.length; i += NUM_ONE) {
    for (let j = NUM_ZERO; j < rightPrefix.length; j += NUM_ONE) {
      if (prefixTuplesShareLeading(leftPrefix[i], rightPrefix[j])) {
        outPrefix.push(
          leftPrefix[i].length >= rightPrefix[j].length ? leftPrefix[i] : rightPrefix[j],
        );
      }
    }
  }
  return outPrefix;
}

function intersectScopedBranches(leftEval, rightEval, colMap, maxTuples) {
  const leftExact = leftEval.exactTuples ?? [];
  const rightExact = rightEval.exactTuples ?? [];
  const leftPrefix = leftEval.prefixTuples ?? [];
  const rightPrefix = rightEval.prefixTuples ?? [];
  const outExact = intersectExactTuples(leftExact, rightExact, leftPrefix, rightPrefix);
  const outPrefix = intersectPrefixTuples(leftPrefix, rightPrefix);
  return wrapScopedTupleResult(outExact, outPrefix, colMap, maxTuples);
}

function filterScopedBranchByColMap(branch, pkCols, otherColMap, mergedColMap, maxTuples) {
  const filteredExact = filterTuplesByColMap(branch.exactTuples, pkCols, otherColMap);
  const filteredPrefix = filterTuplesByColMap(branch.prefixTuples, pkCols, otherColMap);
  return wrapScopedTupleResult(filteredExact, filteredPrefix, mergedColMap, maxTuples);
}

function evaluateAndNode(leftEval, rightEval, pkCols, maxTuples) {
  const {contradiction, colMap} = mergeAndColMaps(leftEval.colMap, rightEval.colMap);
  if (contradiction) return UNSCOPED_WHERE_EVAL;
  const cartesian = buildLeadingPrefixCartesian(pkCols, colMap, maxTuples);
  if (cartesian.kind === CARTESIAN_KIND_OVERFLOW) {
    return UNSCOPED_WHERE_EVAL;
  }
  if (cartesian.kind === CARTESIAN_KIND_EXACT || cartesian.kind === CARTESIAN_KIND_PREFIX) {
    return {
      scoped: true,
      colMap,
      exactTuples: cartesian.exactTuples,
      prefixTuples: cartesian.prefixTuples,
    };
  }
  if (hasScopedResult(leftEval) && hasScopedResult(rightEval)) {
    return intersectScopedBranches(leftEval, rightEval, colMap, maxTuples);
  }
  if (hasScopedResult(leftEval)) {
    return filterScopedBranchByColMap(leftEval, pkCols, rightEval.colMap, colMap, maxTuples);
  }
  if (hasScopedResult(rightEval)) {
    return filterScopedBranchByColMap(rightEval, pkCols, leftEval.colMap, colMap, maxTuples);
  }
  return {scoped: false, colMap, exactTuples: null, prefixTuples: null};
}

function buildSharedOrColMap(leftMap, rightMap) {
  const sharedColMap = new Map();
  if (!leftMap || !rightMap) return sharedColMap;
  for (const [col, leftVals] of leftMap.entries()) {
    const rightVals = rightMap.get(col);
    if (rightVals) {
      sharedColMap.set(col, deduplicateScalars([...leftVals, ...rightVals]));
    }
  }
  return sharedColMap;
}

function evaluateOrNode(leftEval, rightEval, pkCols, maxTuples) {
  if (hasScopedResult(leftEval) && hasScopedResult(rightEval)) {
    return wrapScopedTupleResult(
      [...(leftEval.exactTuples ?? []), ...(rightEval.exactTuples ?? [])],
      [...(leftEval.prefixTuples ?? []), ...(rightEval.prefixTuples ?? [])],
      null,
      maxTuples,
    );
  }
  const sharedColMap = buildSharedOrColMap(leftEval.colMap, rightEval.colMap);
  if (sharedColMap.size > NUM_ZERO) {
    const cartesian = buildLeadingPrefixCartesian(pkCols, sharedColMap, maxTuples);
    if (cartesian.kind === CARTESIAN_KIND_EXACT || cartesian.kind === CARTESIAN_KIND_PREFIX) {
      return {
        scoped: true,
        colMap: sharedColMap,
        exactTuples: cartesian.exactTuples,
        prefixTuples: cartesian.prefixTuples,
      };
    }
    if (cartesian.kind === CARTESIAN_KIND_NONE) {
      return {scoped: false, colMap: sharedColMap, exactTuples: null, prefixTuples: null};
    }
  }
  return UNSCOPED_WHERE_EVAL;
}

function evaluateWhereNode(node, params, pkCols, ast, maxTuples) {
  if (!node || typeof node !== TYPE_OBJECT) return UNSCOPED_WHERE_EVAL;
  const nodeType = String(node.type ?? '').toLowerCase();
  if (nodeType === NODE_TYPE_IN) return evaluateInNode(node, params, pkCols, ast, maxTuples);
  if (nodeType !== NODE_TYPE_BINARY) return UNSCOPED_WHERE_EVAL;
  const op = String(node.operator ?? '').toUpperCase();
  if (op === OP_EQUALS) return evaluateEqualityNode(node, params, pkCols, ast, maxTuples);
  if (op === OP_AND) {
    return evaluateAndNode(
      evaluateWhereNode(node.left, params, pkCols, ast, maxTuples),
      evaluateWhereNode(node.right, params, pkCols, ast, maxTuples),
      pkCols,
      maxTuples,
    );
  }
  if (op === OP_OR) {
    return evaluateOrNode(
      evaluateWhereNode(node.left, params, pkCols, ast, maxTuples),
      evaluateWhereNode(node.right, params, pkCols, ast, maxTuples),
      pkCols,
      maxTuples,
    );
  }
  return UNSCOPED_WHERE_EVAL;
}

export {
  encodeCanonicalPkTupleKey,
  evaluateWhereNode,
  extractScalarValueFromNode,
  isExplicitNullNode,
};

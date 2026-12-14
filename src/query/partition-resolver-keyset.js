/**
 * Composite-PK keyset pagination disjunction pruning.
 *
 * Recognizes canonical lexicographic keyset predicates on a prefix
 * (k0, k1, ..., k_{m-1}) of a composite primary key:
 *   (k0 > v0) OR (k0 = v0 AND k1 > v1) [OR ...]       (ascending > / >=)
 *   (k0 < v0) OR (k0 = v0 AND k1 < v1) [OR ...]       (descending < / <=)
 *
 * Branches may appear in any order, operands may appear on either side of a
 * comparison, and individual branches may carry additional AND filters (which
 * only narrow the branch). Any unconstrained OR branch, mismatched cursor
 * value, explicit COLLATE, NULL operand, or cross-type operand declines
 * pruning cleanly (SCATTER) while keeping unbound parameters and NaN
 * fail-closed.
 */

import {DISTRIBUTED_PREDICATE_SHAPE as PREDICATE_SHAPE} from
  './distributed/distributed-query-plan-constants.js';
import {
  extractConditionValue,
  isNil,
} from './partition-resolver-key-conditions.js';
import {QUERY_AST_NODE, QUERY_OPERATOR} from './query-constants.js';
import {decodePartitionBoundaryValue} from
  '../partition/partition-boundary-representation.js';
import {compareRoutingKeys} from '../partition/split-key-comparator.js';

const LOCAL_AST_BINARY_EXPR = 'binary_expr';
const KEYSET_DIRECTION = Object.freeze({
  GT: 'gt',
  LT: 'lt',
});
const VALUE_COERCE_STATUS = Object.freeze({
  COERCED: 'coerced',
  TYPE_MISMATCH: 'type_mismatch',
});
const COMPARE_STATUS = Object.freeze({
  COMPARABLE: 'comparable',
  INCOMPARABLE: 'incomparable',
});
const BOUND_MATCH_STATUS = Object.freeze({
  MATCH: 'match',
  PRUNE: 'prune',
  INCOMPARABLE: 'incomparable',
});
const ZERO = 0;
const ONE = 1;
const MIN_COMPOSITE_COLUMNS = 2;

function isBinaryNode(node) {
  return Boolean(
    node && (node.type === QUERY_AST_NODE.BINARY || node.type === LOCAL_AST_BINARY_EXPR),
  );
}

function flattenBinaryByOperator(expr, operator, out = []) {
  if (isBinaryNode(expr) && expr.operator === operator) {
    flattenBinaryByOperator(expr.left, operator, out);
    flattenBinaryByOperator(expr.right, operator, out);
    return out;
  }
  if (expr) {
    out.push(expr);
  }
  return out;
}

function safeCompareRoutingKeys(left, right) {
  let cmp = ZERO;
  let compareError = null;
  try {
    cmp = compareRoutingKeys(left, right);
  } catch (error) {
    compareError = error;
  }
  return compareError === null ?
    {status: COMPARE_STATUS.COMPARABLE, cmp} :
    {status: COMPARE_STATUS.INCOMPARABLE, error: compareError};
}

function coerceKeysetValue(rawValue, colType) {
  if (!colType) {
    return {status: VALUE_COERCE_STATUS.COERCED, value: rawValue};
  }
  let normalized = rawValue;
  if (normalized instanceof Uint8Array && !Buffer.isBuffer(normalized)) {
    normalized = Buffer.from(
      normalized.buffer,
      normalized.byteOffset,
      normalized.byteLength,
    );
  }
  let coerced = null;
  let coerceError = null;
  try {
    coerced = decodePartitionBoundaryValue(normalized, colType);
  } catch (error) {
    coerceError = error;
  }
  return coerceError === null ?
    {status: VALUE_COERCE_STATUS.COERCED, value: coerced} :
    {status: VALUE_COERCE_STATUS.TYPE_MISMATCH, error: coerceError};
}

function compareTupleAgainstPrefix(boundTuple, cursor) {
  const sharedLength = Math.min(boundTuple.length, cursor.length);
  for (let i = ZERO; i < sharedLength; i += ONE) {
    const compared = safeCompareRoutingKeys(boundTuple[i], cursor[i]);
    if (compared.status !== COMPARE_STATUS.COMPARABLE) {
      return compared;
    }
    if (compared.cmp !== ZERO) {
      return compared;
    }
  }
  return {
    status: COMPARE_STATUS.COMPARABLE,
    cmp: boundTuple.length < cursor.length ? -ONE : ZERO,
  };
}

function extractBranchKeyComparison(
  node,
  keyColumns,
  columnTypes,
  resolutionContext,
  resolver,
) {
  if (!isBinaryNode(node)) {
    return null;
  }
  const {operator, left, right} = node;
  if (operator === QUERY_OPERATOR.AND || operator === QUERY_OPERATOR.OR) {
    return null;
  }
  for (let colIdx = ZERO; colIdx < keyColumns.length; colIdx += ONE) {
    const colName = keyColumns[colIdx];
    const leftIsKey = resolver.isKeyColumn(left, colName, resolutionContext);
    const rightIsKey = !leftIsKey && resolver.isKeyColumn(right, colName, resolutionContext);
    if (!leftIsKey && !rightIsKey) {
      continue;
    }
    const rawOp = leftIsKey ? operator : resolver.invertComparisonOperator(operator);
    const valueExpr = leftIsKey ? right : left;
    // Extract without key-type coercion first so unbound parameters and NaN
    // stay fail-closed while cross-type SQLite literals cleanly decline pruning.
    const rawValue = extractConditionValue(valueExpr, resolutionContext, null);
    if (isNil(rawValue)) {
      return null;
    }
    const coerced = coerceKeysetValue(rawValue, columnTypes[colIdx]);
    if (coerced.status !== VALUE_COERCE_STATUS.COERCED) {
      return null;
    }
    return {colIdx, operator: rawOp, value: coerced.value};
  }
  return null;
}

function classifyRangeOperator(operator) {
  if (operator === QUERY_OPERATOR.GREATER_THAN) {
    return {direction: KEYSET_DIRECTION.GT, inclusive: false};
  }
  if (operator === QUERY_OPERATOR.GREATER_THAN_OR_EQUAL) {
    return {direction: KEYSET_DIRECTION.GT, inclusive: true};
  }
  if (operator === QUERY_OPERATOR.LESS_THAN) {
    return {direction: KEYSET_DIRECTION.LT, inclusive: false};
  }
  if (operator === QUERY_OPERATOR.LESS_THAN_OR_EQUAL) {
    return {direction: KEYSET_DIRECTION.LT, inclusive: true};
  }
  return null;
}

function recordBranchEquality(equalsByCol, colIdx, value) {
  const existing = equalsByCol.get(colIdx);
  if (existing !== undefined) {
    const compared = safeCompareRoutingKeys(existing, value);
    if (compared.status !== COMPARE_STATUS.COMPARABLE || compared.cmp !== ZERO) {
      return false;
    }
  }
  equalsByCol.set(colIdx, value);
  return true;
}

function parseKeysetBranch(branch, keyColumns, columnTypes, resolutionContext, resolver) {
  const atoms = flattenBinaryByOperator(branch, QUERY_OPERATOR.AND);
  const equalsByCol = new Map();
  let rangeAtom = null;
  for (const atom of atoms) {
    const cmp = extractBranchKeyComparison(
      atom, keyColumns, columnTypes, resolutionContext, resolver,
    );
    if (!cmp) {
      continue;
    }
    if (cmp.operator === QUERY_OPERATOR.EQUALS) {
      if (!recordBranchEquality(equalsByCol, cmp.colIdx, cmp.value)) {
        return null;
      }
      continue;
    }
    const rangeInfo = classifyRangeOperator(cmp.operator);
    if (!rangeInfo || rangeAtom !== null) {
      return null;
    }
    rangeAtom = {...cmp, ...rangeInfo};
  }
  if (!rangeAtom) {
    return null;
  }
  const depth = rangeAtom.colIdx;
  const prefixEquals = [];
  for (let i = ZERO; i < depth; i += ONE) {
    if (!equalsByCol.has(i)) {
      return null;
    }
    prefixEquals.push(equalsByCol.get(i));
  }
  return {
    depth,
    direction: rangeAtom.direction,
    inclusive: rangeAtom.inclusive,
    rangeValue: rangeAtom.value,
    prefixEquals,
  };
}

function resolveUniformDirectionAndDepth(parsedBranches) {
  const direction = parsedBranches[ZERO].direction;
  let maxDepth = ZERO;
  for (const branch of parsedBranches) {
    if (branch.direction !== direction) {
      return null;
    }
    if (branch.depth > maxDepth) {
      maxDepth = branch.depth;
    }
  }
  const prefixLen = maxDepth + ONE;
  return prefixLen >= MIN_COMPOSITE_COLUMNS ? {direction, maxDepth, prefixLen} : null;
}

function assignCursorSlot(cursor, index, value) {
  if (cursor[index] === undefined) {
    cursor[index] = value;
    return true;
  }
  const compared = safeCompareRoutingKeys(cursor[index], value);
  return compared.status === COMPARE_STATUS.COMPARABLE && compared.cmp === ZERO;
}

function applyBranchToCursor(branch, maxDepth, cursor, coveredDepths) {
  if (branch.depth !== maxDepth && branch.inclusive) {
    return false;
  }
  coveredDepths.add(branch.depth);
  for (let i = ZERO; i < branch.depth; i += ONE) {
    if (!assignCursorSlot(cursor, i, branch.prefixEquals[i])) {
      return false;
    }
  }
  return assignCursorSlot(cursor, branch.depth, branch.rangeValue);
}

function assembleKeysetCursor(parsedBranches) {
  const shape = resolveUniformDirectionAndDepth(parsedBranches);
  if (!shape) {
    return null;
  }
  const cursor = new Array(shape.prefixLen).fill(undefined);
  const coveredDepths = new Set();
  let lastLevelInclusive = false;
  for (const branch of parsedBranches) {
    if (!applyBranchToCursor(branch, shape.maxDepth, cursor, coveredDepths)) {
      return null;
    }
    if (branch.depth === shape.maxDepth && branch.inclusive) {
      lastLevelInclusive = true;
    }
  }
  if (coveredDepths.size !== shape.prefixLen || cursor.some((val) => isNil(val))) {
    return null;
  }
  return {direction: shape.direction, inclusive: lastLevelInclusive, cursor};
}

function extractKeysetDisjunctionFromOrExpr(
  orExpr,
  keyColumns,
  columnTypes,
  resolutionContext,
  resolver,
) {
  const branches = flattenBinaryByOperator(orExpr, QUERY_OPERATOR.OR);
  if (branches.length < MIN_COMPOSITE_COLUMNS) {
    return null;
  }
  const parsedBranches = [];
  for (const branch of branches) {
    const parsed = parseKeysetBranch(
      branch, keyColumns, columnTypes, resolutionContext, resolver,
    );
    if (!parsed) {
      return null;
    }
    parsedBranches.push(parsed);
  }
  return assembleKeysetCursor(parsedBranches);
}

function extractCompositeKeysetBounds(
  whereClause,
  keyColumns,
  columnTypes,
  resolutionContext,
  resolver,
) {
  if (!whereClause || keyColumns.length < MIN_COMPOSITE_COLUMNS) {
    return [];
  }
  const conjuncts = flattenBinaryByOperator(whereClause, QUERY_OPERATOR.AND);
  const bounds = [];
  for (const conjunct of conjuncts) {
    if (!isBinaryNode(conjunct) || conjunct.operator !== QUERY_OPERATOR.OR) {
      continue;
    }
    const extracted = extractKeysetDisjunctionFromOrExpr(
      conjunct, keyColumns, columnTypes, resolutionContext, resolver,
    );
    if (extracted) {
      bounds.push(extracted);
    }
  }
  return bounds;
}

function evaluateCompositeKeysetBound(startTuple, endTuple, bound, totalColumns) {
  const {direction, inclusive, cursor} = bound;
  const boundTuple = direction === KEYSET_DIRECTION.GT ? endTuple : startTuple;
  if (!boundTuple) {
    return BOUND_MATCH_STATUS.MATCH;
  }
  const compared = compareTupleAgainstPrefix(boundTuple, cursor);
  if (compared.status !== COMPARE_STATUS.COMPARABLE) {
    return BOUND_MATCH_STATUS.INCOMPARABLE;
  }
  if (direction === KEYSET_DIRECTION.GT) {
    const pruned = compared.cmp < ZERO ||
      (compared.cmp === ZERO && (!inclusive || cursor.length === totalColumns));
    return pruned ? BOUND_MATCH_STATUS.PRUNE : BOUND_MATCH_STATUS.MATCH;
  }
  const pruned = compared.cmp > ZERO || (compared.cmp === ZERO && !inclusive);
  return pruned ? BOUND_MATCH_STATUS.PRUNE : BOUND_MATCH_STATUS.MATCH;
}

function evaluatePartitionEntryAgainstBounds(entry, bounds, totalColumns) {
  for (const bound of bounds) {
    const status = evaluateCompositeKeysetBound(
      entry.startTuple, entry.endTuple, bound, totalColumns,
    );
    if (status !== BOUND_MATCH_STATUS.MATCH) {
      return status;
    }
  }
  return BOUND_MATCH_STATUS.MATCH;
}

/**
 * Prune composite-key partitions using any canonical keyset pagination
 * disjunctions present in `whereClause`.
 *
 * @param {Object} options - Pruning options.
 * @param {Object|null} options.whereClause - WHERE AST.
 * @param {string[]} options.keyColumns - Composite primary-key column names.
 * @param {Array<string|null>} options.columnTypes - Normalized key types per column.
 * @param {Array<{partition: Object, startTuple: Array|null, endTuple: Array|null}>}
 *   options.decodedBounds - Decoded composite partition bounds.
 * @param {Object} options.resolutionContext - PartitionResolver context.
 * @param {Object} options.resolver - PartitionResolver instance.
 * @return {{matchedBounds: Array, predicateShape: string}|null}
 */
function hasContradictoryKeysetBounds(bounds) {
  const lowerBounds = bounds.filter((b) => b.direction === KEYSET_DIRECTION.GT);
  const upperBounds = bounds.filter((b) => b.direction === KEYSET_DIRECTION.LT);
  for (const lower of lowerBounds) {
    for (const upper of upperBounds) {
      const len = Math.min(lower.cursor.length, upper.cursor.length);
      const compared = compareTupleAgainstPrefix(
        lower.cursor.slice(ZERO, len), upper.cursor.slice(ZERO, len),
      );
      if (compared.status !== COMPARE_STATUS.COMPARABLE) continue;
      if (compared.cmp > ZERO) return true;
      if (compared.cmp === ZERO &&
          lower.cursor.length === upper.cursor.length &&
          (!lower.inclusive || !upper.inclusive)) {
        return true;
      }
    }
  }
  return false;
}

function pruneCompositePartitionsByKeysetDisjunction({
  whereClause,
  keyColumns,
  columnTypes,
  decodedBounds,
  resolutionContext,
  resolver,
}) {
  if (!whereClause || !decodedBounds || !resolver) {
    return null;
  }
  const bounds = extractCompositeKeysetBounds(
    whereClause,
    keyColumns,
    columnTypes,
    resolutionContext,
    resolver,
  );
  if (bounds.length === ZERO) {
    return null;
  }
  if (hasContradictoryKeysetBounds(bounds)) {
    return {
      matchedBounds: [],
      predicateShape: PREDICATE_SHAPE.RANGE,
      contradiction: true,
    };
  }
  const totalColumns = keyColumns.length;
  const matchedBounds = [];
  for (const entry of decodedBounds) {
    const status = evaluatePartitionEntryAgainstBounds(entry, bounds, totalColumns);
    if (status === BOUND_MATCH_STATUS.INCOMPARABLE) {
      return null;
    }
    if (status === BOUND_MATCH_STATUS.MATCH) {
      matchedBounds.push(entry);
    }
  }
  return {
    matchedBounds,
    predicateShape: PREDICATE_SHAPE.RANGE,
    contradiction: false,
  };
}

export {
  pruneCompositePartitionsByKeysetDisjunction,
};

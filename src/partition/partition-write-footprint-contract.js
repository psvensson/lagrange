/**
 * Canonical producer contract, runtime conformance validator, and AST-based
 * write-footprint extractor for StatementWriteFootprintRecord.
 *
 * Owned by src/partition/. Defines the single authoritative write-footprint
 * shape consumed by participant row-key concurrency control and locking-read
 * reservation checks, rejecting phantom members and fixture drift.
 */

import {SQLParser} from '../query/sql-parser.js';
import {decodeTypedParams} from '../query/sql-value-codec.js';
import {
  normalizePkScalar,
} from './partition-locking-read-command-constants.js';
import {
  doExactKeyAndSpanOverlap,
  encodeCanonicalPrefixSpan,
  isCanonicalPrefixSpanToken,
  isReservedExactRowKey,
  normalizePrefixSpanTokens,
} from './partition-footprint-span.js';
import {
  encodeCanonicalPkTupleKey,
  evaluateWhereNode,
  extractScalarValueFromNode,
  isExplicitNullNode,
} from './partition-write-footprint-where.js';

const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const arrayMap = Function.call.bind(Array.prototype.map);

const NUM_ZERO = 0;
const NUM_ONE = 1;
const FOOTPRINT_FIELD_COUNT = 4;
const MAX_SCOPED_FOOTPRINT_TUPLES = 64;

const FOOTPRINT_FIELD_SCOPED = 'scoped';
const FOOTPRINT_FIELD_ROW_KEYS = 'rowKeys';
const FOOTPRINT_FIELD_PK_TUPLES = 'pkTuples';
const FOOTPRINT_FIELD_PREFIX_SPANS = 'prefixSpans';

const TYPE_STRING = 'string';
const TYPE_BOOLEAN = 'boolean';
const TYPE_NUMBER = 'number';
const TYPE_BIGINT = 'bigint';
const TYPE_OBJECT = 'object';
const SQLITE_INT64_BITS = 64;

const AST_KIND_INSERT = 'INSERT';
const AST_KIND_UPDATE = 'UPDATE';
const AST_KIND_DELETE = 'DELETE';
const AST_KIND_SELECT = 'SELECT';

const NODE_TYPE_SUBQUERY = 'subquery';
const NODE_TYPE_EXISTS = 'exists';

const DIALECT_POSTGRESQL = 'postgresql';
const DIALECT_SQLITE = 'sqlite';
const CONFLICT_MODE_REPLACE = 'replace';
const UNIQUE_TUPLE_KEY_PREFIX = '__uq__:';
const UNIQUE_COLS_JOIN_SEP = ',';
const PG_PARAM_PATTERN = /\$[1-9]\d*/u;

const ERROR_PREFIX_RECORD_NOT_OBJECT =
  'StatementWriteFootprintRecord must be a non-null plain object';
const ERROR_PREFIX_UNKNOWN_PROPERTY =
  'StatementWriteFootprintRecord rejects unrecognized phantom property: ';
const ERROR_PREFIX_MISSING_PROPERTY =
  'StatementWriteFootprintRecord missing required property: ';
const ERROR_PREFIX_INVALID_PROPERTY_TYPE =
  'StatementWriteFootprintRecord invalid type or invariant for property: ';

const STATEMENT_WRITE_FOOTPRINT_KEYS = objectFreeze([
  FOOTPRINT_FIELD_SCOPED,
  FOOTPRINT_FIELD_ROW_KEYS,
  FOOTPRINT_FIELD_PK_TUPLES,
  FOOTPRINT_FIELD_PREFIX_SPANS,
]);

function isPlainObject(value) {
  if (value === null || typeof value !== TYPE_OBJECT || Array.isArray(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

function isScalarPkValue(value) {
  return typeof value === TYPE_STRING ||
    (typeof value === TYPE_NUMBER && Number.isFinite(value)) ||
    (typeof value === TYPE_BIGINT && BigInt.asIntN(SQLITE_INT64_BITS, value) === value);
}

function isValidPkTupleArray(pkTuples, expectedLength) {
  if (!Array.isArray(pkTuples) || pkTuples.length !== expectedLength) return false;
  for (let i = NUM_ZERO; i < pkTuples.length; i += NUM_ONE) {
    const tuple = pkTuples[i];
    if (!Array.isArray(tuple) || tuple.length === NUM_ZERO) return false;
    for (let j = NUM_ZERO; j < tuple.length; j += NUM_ONE) {
      if (!isScalarPkValue(tuple[j])) return false;
    }
  }
  return true;
}

function isValidPrefixSpanArray(prefixSpans) {
  if (!Array.isArray(prefixSpans)) return false;
  for (let i = NUM_ZERO; i < prefixSpans.length; i += NUM_ONE) {
    if (!isCanonicalPrefixSpanToken(prefixSpans[i])) return false;
  }
  return true;
}

function validateFootprintFields(record) {
  const scoped = record[FOOTPRINT_FIELD_SCOPED];
  if (typeof scoped !== TYPE_BOOLEAN) return FOOTPRINT_FIELD_SCOPED;
  const rowKeys = record[FOOTPRINT_FIELD_ROW_KEYS];
  if (!Array.isArray(rowKeys)) return FOOTPRINT_FIELD_ROW_KEYS;
  for (let i = NUM_ZERO; i < rowKeys.length; i += NUM_ONE) {
    if (isReservedExactRowKey(rowKeys[i])) return FOOTPRINT_FIELD_ROW_KEYS;
  }
  const prefixSpans = record[FOOTPRINT_FIELD_PREFIX_SPANS];
  if (!isValidPrefixSpanArray(prefixSpans)) return FOOTPRINT_FIELD_PREFIX_SPANS;
  const totalCount = rowKeys.length + prefixSpans.length;
  if ((!scoped && totalCount > NUM_ZERO) || (scoped && totalCount === NUM_ZERO)) {
    return FOOTPRINT_FIELD_ROW_KEYS;
  }
  const pkTuples = record[FOOTPRINT_FIELD_PK_TUPLES];
  return isValidPkTupleArray(pkTuples, rowKeys.length) ? null : FOOTPRINT_FIELD_PK_TUPLES;
}

/**
 * Validate that a record conforms strictly to StatementWriteFootprintRecord.
 * @param {unknown} value
 * @return {StatementWriteFootprintRecord}
 */
function assertStatementWriteFootprintConformance(value) {
  if (!isPlainObject(value)) throw new TypeError(ERROR_PREFIX_RECORD_NOT_OBJECT);
  const record = value;
  const keys = objectKeys(record);
  for (let i = NUM_ZERO; i < keys.length; i += NUM_ONE) {
    const key = keys[i];
    if (!STATEMENT_WRITE_FOOTPRINT_KEYS.includes(key)) {
      throw new TypeError(`${ERROR_PREFIX_UNKNOWN_PROPERTY}${key}`);
    }
  }
  for (let i = NUM_ZERO; i < STATEMENT_WRITE_FOOTPRINT_KEYS.length; i += NUM_ONE) {
    const expectedKey = STATEMENT_WRITE_FOOTPRINT_KEYS[i];
    if (!objectHasOwn(record, expectedKey)) {
      throw new TypeError(`${ERROR_PREFIX_MISSING_PROPERTY}${expectedKey}`);
    }
  }
  const invalidField = validateFootprintFields(record);
  if (invalidField !== null) {
    throw new TypeError(`${ERROR_PREFIX_INVALID_PROPERTY_TYPE}${invalidField}`);
  }
  return value;
}

/**
 * Type predicate for StatementWriteFootprintRecord.
 * @param {*} value
 * @return {boolean}
 */
function isStatementWriteFootprintRecord(value) {
  if (!isPlainObject(value)) return false;
  const record = value;
  const keys = objectKeys(record);
  if (keys.length !== FOOTPRINT_FIELD_COUNT) return false;
  for (let i = NUM_ZERO; i < keys.length; i += NUM_ONE) {
    if (!STATEMENT_WRITE_FOOTPRINT_KEYS.includes(keys[i])) return false;
  }
  return validateFootprintFields(record) === null;
}

/**
 * Factory for StatementWriteFootprintRecord. Validates conformance before returning.
 *
 * @param {StatementWriteFootprintRecord} fields
 * @return {StatementWriteFootprintRecord}
 */
function createStatementWriteFootprintRecord(fields) {
  assertStatementWriteFootprintConformance(fields);
  const record = {
    scoped: fields.scoped,
    rowKeys: objectFreeze([...fields.rowKeys]),
    pkTuples: objectFreeze(
      arrayMap(fields.pkTuples, (tuple) => objectFreeze([...tuple])),
    ),
    prefixSpans: objectFreeze([...fields.prefixSpans]),
  };
  return objectFreeze(record);
}

const UNSCOPED_WRITE_FOOTPRINT = createStatementWriteFootprintRecord({
  scoped: false,
  rowKeys: [],
  pkTuples: [],
  prefixSpans: [],
});

function normalizeColumnList(cols) {
  if (!Array.isArray(cols)) return [];
  const normalized = [];
  for (let i = NUM_ZERO; i < cols.length; i += NUM_ONE) {
    const item = cols[i];
    const raw = typeof item === TYPE_STRING ? item : String(item?.name ?? item?.column ?? '');
    const cleaned = raw.trim().replace(/^["'`]|["'`]$/gu, '').toLowerCase();
    if (cleaned.length > NUM_ZERO) normalized.push(cleaned);
  }
  return normalized;
}

function encodePrefixTuplesToSpans(prefixTuples) {
  if (!Array.isArray(prefixTuples) || prefixTuples.length === NUM_ZERO) return [];
  const rawTokens = [];
  for (let i = NUM_ZERO; i < prefixTuples.length; i += NUM_ONE) {
    const tuple = prefixTuples[i];
    if (!Array.isArray(tuple) || tuple.length === NUM_ZERO) return null;
    const parts = tuple.map((item) => String(normalizePkScalar(item)));
    const token = encodeCanonicalPrefixSpan(parts);
    if (token.length === NUM_ZERO) return null;
    rawTokens.push(token);
  }
  return normalizePrefixSpanTokens(rawTokens);
}

function collectUniqueNonSubsumedTuples(tuples, normalizedSpans) {
  const seenKeys = new Set();
  const rowKeys = [];
  const pkTuples = [];
  for (let i = NUM_ZERO; i < tuples.length; i += NUM_ONE) {
    const tuple = tuples[i];
    if (!Array.isArray(tuple) || tuple.length === NUM_ZERO) return null;
    const rk = encodeCanonicalPkTupleKey(tuple);
    if (isReservedExactRowKey(rk)) return null;
    if (normalizedSpans.some((span) => doExactKeyAndSpanOverlap(rk, span))) continue;
    if (!seenKeys.has(rk)) {
      seenKeys.add(rk);
      rowKeys.push(rk);
      pkTuples.push(tuple);
    }
  }
  return {rowKeys, pkTuples};
}

function buildScopedFootprintFromTuples(exactTuples, prefixTuples = []) {
  const normalizedSpans = encodePrefixTuplesToSpans(prefixTuples);
  if (normalizedSpans === null) return UNSCOPED_WRITE_FOOTPRINT;
  const tuples = Array.isArray(exactTuples) ? exactTuples : [];
  if (tuples.length + normalizedSpans.length === NUM_ZERO ||
      tuples.length + normalizedSpans.length > MAX_SCOPED_FOOTPRINT_TUPLES) {
    return UNSCOPED_WRITE_FOOTPRINT;
  }
  const collected = collectUniqueNonSubsumedTuples(tuples, normalizedSpans);
  if (collected === null) return UNSCOPED_WRITE_FOOTPRINT;
  const totalCount = collected.rowKeys.length + normalizedSpans.length;
  return totalCount > NUM_ZERO && totalCount <= MAX_SCOPED_FOOTPRINT_TUPLES ?
    createStatementWriteFootprintRecord({
      scoped: true,
      rowKeys: collected.rowKeys,
      pkTuples: collected.pkTuples,
      prefixSpans: normalizedSpans,
    }) :
    UNSCOPED_WRITE_FOOTPRINT;
}

function hasReplaceModeText(ast) {
  const mode = String(ast.conflictResolution || ast.insertMode || '').toLowerCase();
  const prefix = String(ast.prefix || '').toLowerCase();
  return mode === CONFLICT_MODE_REPLACE || prefix.includes(CONFLICT_MODE_REPLACE);
}

function hasOnConflictMutation(ast) {
  if (!ast) return false;
  if (ast.orReplace || ast.onConflict || ast.conflict || ast.upsert) return true;
  return hasReplaceModeText(ast);
}

function extractInsertRowTuple(row, targetColCount, columnOffsets, params, ast) {
  if (!Array.isArray(row) || row.length !== targetColCount) return null;
  const tuple = [];
  for (let k = NUM_ZERO; k < columnOffsets.length; k += NUM_ONE) {
    const scalar = extractScalarValueFromNode(row[columnOffsets[k]], params, ast);
    if (scalar === undefined) return null;
    tuple.push(scalar);
  }
  return tuple;
}

function resolveInsertTargetCols(ast, allCols) {
  const hasExplicitCols = Array.isArray(ast.columns) && ast.columns.length > NUM_ZERO;
  return hasExplicitCols ? normalizeColumnList(ast.columns) : allCols;
}

function appendInsertRowUniqueTuples(row, targetCols, uniqueConstraintCols, params, ast, tuples) {
  for (let u = NUM_ZERO; u < uniqueConstraintCols.length; u += NUM_ONE) {
    const uCols = uniqueConstraintCols[u];
    const uVals = [];
    let hasNull = false;
    for (let k = NUM_ZERO; k < uCols.length; k += NUM_ONE) {
      const colIdx = targetCols.indexOf(uCols[k]);
      if (colIdx < NUM_ZERO) return false;
      const cell = row[colIdx];
      if (isExplicitNullNode(cell, params, ast)) {
        hasNull = true;
      } else {
        const scalar = extractScalarValueFromNode(cell, params, ast);
        if (scalar === undefined) return false;
        uVals.push(scalar);
      }
    }
    if (!hasNull) {
      tuples.push([`${UNIQUE_TUPLE_KEY_PREFIX}${uCols.join(UNIQUE_COLS_JOIN_SEP)}`, ...uVals]);
    }
  }
  return true;
}

function extractInsertFootprint(ast, params, pkCols, allCols, uniqueConstraintCols = []) {
  const values = ast.values;
  if (hasOnConflictMutation(ast) || !Array.isArray(values) ||
      values.length === NUM_ZERO || values.length > MAX_SCOPED_FOOTPRINT_TUPLES) {
    return UNSCOPED_WRITE_FOOTPRINT;
  }
  const targetCols = resolveInsertTargetCols(ast, allCols);
  const columnOffsets = pkCols.map((pkCol) => targetCols.indexOf(pkCol));
  if (targetCols.length === NUM_ZERO || columnOffsets.some((idx) => idx < NUM_ZERO)) {
    return UNSCOPED_WRITE_FOOTPRINT;
  }
  const tuples = [];
  for (let r = NUM_ZERO; r < values.length; r += NUM_ONE) {
    const tuple = extractInsertRowTuple(values[r], targetCols.length, columnOffsets, params, ast);
    if (tuple === null) return UNSCOPED_WRITE_FOOTPRINT;
    tuples.push(tuple);
    if (!appendInsertRowUniqueTuples(
      values[r], targetCols, uniqueConstraintCols, params, ast, tuples,
    )) {
      return UNSCOPED_WRITE_FOOTPRINT;
    }
  }
  return buildScopedFootprintFromTuples(tuples);
}

function isDirectSubqueryNode(node) {
  const nodeType = String(node.type || '').toLowerCase();
  return nodeType === NODE_TYPE_SUBQUERY ||
    nodeType === NODE_TYPE_EXISTS ||
    Boolean(node.subquery) ||
    Boolean(node.query);
}

function containsSubqueryInConditions(conditions) {
  if (!Array.isArray(conditions)) return false;
  for (let i = NUM_ZERO; i < conditions.length; i += NUM_ONE) {
    const cond = conditions[i];
    if (cond && (containsSubqueryNode(cond.when) || containsSubqueryNode(cond.thenExpression))) {
      return true;
    }
  }
  return false;
}

function containsSubqueryNode(node) {
  if (!node || typeof node !== TYPE_OBJECT) return false;
  if (Array.isArray(node)) return node.some(containsSubqueryNode);
  if (isDirectSubqueryNode(node)) return true;
  const children = [
    node.left, node.right, node.operand, node.expression, node.expr,
    node.low, node.high, node.pattern, node.elseExpr, node.values, node.args,
  ];
  return children.some(containsSubqueryNode) || containsSubqueryInConditions(node.conditions);
}

function normalizeUniqueConstraintCols(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (let i = NUM_ZERO; i < rawList.length; i += NUM_ONE) {
    const normalized = normalizeColumnList(rawList[i]);
    if (normalized.length > NUM_ZERO) out.push(normalized);
  }
  return out;
}

function assignmentMutatesKeyOrSubquery(assignment, pkCols, uniqueConstraintCols) {
  const rawCol = assignment ? (assignment.column ?? assignment.name) : '';
  const col = String(rawCol ?? '')
    .trim().replace(/^["'`]|["'`]$/gu, '').toLowerCase();
  const mutatesUnique = uniqueConstraintCols.some((uCols) => uCols.includes(col));
  return pkCols.includes(col) || mutatesUnique || containsSubqueryNode(assignment?.value);
}

function updateMutatesPkOrSubquery(ast, pkCols, uniqueConstraintCols = []) {
  const assignments = ast.assignments ?? ast.set;
  if (!Array.isArray(assignments)) return false;
  return assignments.some((assignment) =>
    assignmentMutatesKeyOrSubquery(assignment, pkCols, uniqueConstraintCols));
}

function extractUpdateOrDeleteFootprint(ast, params, pkCols, isUpdate, uniqueConstraintCols = []) {
  if ((isUpdate && updateMutatesPkOrSubquery(ast, pkCols, uniqueConstraintCols)) ||
      !ast.where || containsSubqueryNode(ast.where)) {
    return UNSCOPED_WRITE_FOOTPRINT;
  }
  const evaluated = evaluateWhereNode(
    ast.where, params, pkCols, ast, MAX_SCOPED_FOOTPRINT_TUPLES,
  );
  return evaluated.scoped ?
    buildScopedFootprintFromTuples(evaluated.exactTuples ?? [], evaluated.prefixTuples ?? []) :
    UNSCOPED_WRITE_FOOTPRINT;
}

const UNPARSED_SQL_AST = Object.freeze({unparsed: true});

function parseSqlAstSafely(sql) {
  if (typeof sql !== TYPE_STRING || sql.trim().length === NUM_ZERO) return UNPARSED_SQL_AST;
  try {
    const dialect = PG_PARAM_PATTERN.test(sql) ? DIALECT_POSTGRESQL : DIALECT_SQLITE;
    const parser = new SQLParser(sql, {dialect});
    parser.logger = {debug() {}, info() {}, warn() {}, error() {}};
    return parser.parse();
  } catch {
    return UNPARSED_SQL_AST;
  }
}

function dispatchFootprintByStatementKind(
  resolvedAst, safeParams, normalizedPkCols, allCols, uniqueConstraintCols,
) {
  const statementKind = String(resolvedAst.type || '').toUpperCase();
  if (statementKind === AST_KIND_INSERT) {
    return extractInsertFootprint(
      resolvedAst, safeParams, normalizedPkCols, allCols, uniqueConstraintCols,
    );
  }
  if (statementKind === AST_KIND_UPDATE) {
    return extractUpdateOrDeleteFootprint(
      resolvedAst, safeParams, normalizedPkCols, true, uniqueConstraintCols,
    );
  }
  if (statementKind === AST_KIND_DELETE) {
    return uniqueConstraintCols.length > NUM_ZERO ?
      UNSCOPED_WRITE_FOOTPRINT :
      extractUpdateOrDeleteFootprint(
        resolvedAst, safeParams, normalizedPkCols, false, uniqueConstraintCols,
      );
  }
  if (statementKind === AST_KIND_SELECT) {
    return extractUpdateOrDeleteFootprint(
      resolvedAst, safeParams, normalizedPkCols, false, uniqueConstraintCols,
    );
  }
  return UNSCOPED_WRITE_FOOTPRINT;
}

function extractStatementWriteFootprint(options) {
  if (!options || typeof options !== TYPE_OBJECT ||
      options.hasUnscopedSchemaConstraints === true) {
    return UNSCOPED_WRITE_FOOTPRINT;
  }
  const pkCols = options.pkCols;
  if (!Array.isArray(pkCols) || pkCols.length === NUM_ZERO) return UNSCOPED_WRITE_FOOTPRINT;
  const normalizedPkCols = normalizeColumnList(pkCols);
  if (normalizedPkCols.length !== pkCols.length) return UNSCOPED_WRITE_FOOTPRINT;
  const resolvedAst = options.ast || parseSqlAstSafely(options.sql);
  if (!resolvedAst || typeof resolvedAst !== TYPE_OBJECT) return UNSCOPED_WRITE_FOOTPRINT;
  const safeParams = options.typedParams ?
    decodeTypedParams(options.typedParams) :
    (Array.isArray(options.params) ? options.params : []);
  return dispatchFootprintByStatementKind(
    resolvedAst,
    safeParams,
    normalizedPkCols,
    normalizeColumnList(options.allCols),
    normalizeUniqueConstraintCols(options.uniqueConstraintCols),
  );
}

export {
  MAX_SCOPED_FOOTPRINT_TUPLES,
  STATEMENT_WRITE_FOOTPRINT_KEYS,
  assertStatementWriteFootprintConformance,
  createStatementWriteFootprintRecord,
  encodeCanonicalPkTupleKey,
  extractStatementWriteFootprint,
  isStatementWriteFootprintRecord,
};

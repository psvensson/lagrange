/**
 * Range-ordered partition short-circuit execution for FRAGMENT_MERGE SELECT
 * queries with full-PK ORDER BY and finite LIMIT/OFFSET.
 *
 * When a multi-partition SELECT orders uniformly by the full non-nullable
 * BINARY-collated primary key with a finite non-negative overfetch limit and
 * no DISTINCT, scanning strictly non-overlapping partitions in key-range order
 * and stopping once `accumulatedRows >= targetRows` returns the exact same
 * SQLite result set without fanning out to partitions beyond the page window.
 */

import {INITIAL_PARTITION_IDS} from
  '../../bootstrap/system-table-schemas-constants.js';
import {TABLES} from '../../constants/index.js';
import {
  decodePartitionBoundaryValue,
} from '../../partition/partition-boundary-representation.js';
import {compareRoutingKeys} from '../../partition/split-key-comparator.js';
import {
  resolvePlannedExpectedPartitionVersion,
} from './distributed-plan-partition-epoch.js';
import {EXPR_TYPE, SQL_DEFAULT_COLLATION} from '../parser-constants.js';
import {
  extractRawPartitionBounds,
  isNil,
  resolvePartitionKeyType,
} from '../partition-resolver-key-conditions.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_SORT_DIRECTION,
} from '../query-constants.js';
import {buildDistributedFailureSummary} from '../query-execution-budget.js';
import {getResultRowCount} from '../sql-value-presentation.js';

const ZERO = 0;
const ONE = 1;
const TYPE_STRING = 'string';
const INTEGER_SQLITE_TYPE = 'INTEGER';
const ASC_DIRECTION = 'ASC';

const BOUND_DECODE_OUTCOME = Object.freeze({
  DECODED: 'decoded',
  UNBOUNDED: 'unbounded',
  INVALID: 'invalid',
});

const RANGE_ORDER_OUTCOME = Object.freeze({
  ORDERED: 'ordered',
  INELIGIBLE: 'ineligible',
});

function findSchemaColumn(schema, columnName) {
  if (!Array.isArray(schema?.columns) || !columnName) {
    return null;
  }
  const target = String(columnName).toLowerCase();
  return schema.columns.find((col) =>
    col?.name && String(col.name).toLowerCase() === target,
  ) || null;
}

function isNonNullableBinaryPkColumn(col, pkLength) {
  if (!col) {
    return false;
  }
  const collation = col.collation ? String(col.collation).toUpperCase() : null;
  if (collation && collation !== SQL_DEFAULT_COLLATION) {
    return false;
  }
  if (col.notNull === true || col.nullable === false) {
    return true;
  }
  return pkLength === ONE &&
    String(col.type || '').trim().toUpperCase() === INTEGER_SQLITE_TYPE;
}

function normalizeSortDirection(direction) {
  const upper = String(direction || ASC_DIRECTION).toUpperCase();
  if (upper === ASC_DIRECTION || upper === QUERY_SORT_DIRECTION.DESC) {
    return upper;
  }
  return null;
}

function isIdentityColumnAlias(col, lowerAlias) {
  const expr = col?.expression;
  return expr?.type === EXPR_TYPE.COLUMN_REF &&
    typeof expr.column === TYPE_STRING &&
    expr.column.toLowerCase() === lowerAlias;
}

/**
 * Collect lowercased SELECT output aliases that shadow a name with a
 * non-identical expression (e.g. `SELECT val AS id` or `SELECT (-id) AS id`).
 * Unqualified ORDER BY references to these names resolve to the output alias
 * in SQLite rather than the base table column.
 *
 * @param {Array<Object>|null} columns - SELECT columns AST list.
 * @return {Set<string>}
 */
function buildShadowingSelectAliasSet(columns) {
  const aliases = new Set();
  for (const col of columns || []) {
    if (typeof col?.alias === TYPE_STRING && col.alias.length > ZERO) {
      const lower = col.alias.toLowerCase();
      if (!isIdentityColumnAlias(col, lower)) {
        aliases.add(lower);
      }
    }
  }
  return aliases;
}

function matchPkOrderTermDirection(term, expectedColName, shadowingAliases) {
  if (term?.nulls) {
    return null;
  }
  const expr = term?.expression ?? term;
  if (expr?.type !== EXPR_TYPE.COLUMN_REF || typeof expr.column !== TYPE_STRING) {
    return null;
  }
  const lowerCol = expr.column.toLowerCase();
  if (!expr.table && shadowingAliases.has(lowerCol)) {
    return null;
  }
  if (lowerCol !== String(expectedColName).toLowerCase()) {
    return null;
  }
  return normalizeSortDirection(term?.direction);
}

function extractMatchingPkOrderDirection(ast, primaryKey) {
  const orderBy = Array.isArray(ast?.orderBy) ? ast.orderBy : [];
  if (orderBy.length !== primaryKey.length) {
    return null;
  }
  const shadowingAliases = buildShadowingSelectAliasSet(ast?.columns);
  let uniformDirection = null;
  for (let i = ZERO; i < primaryKey.length; i += ONE) {
    const dir = matchPkOrderTermDirection(orderBy[i], primaryKey[i], shadowingAliases);
    if (!dir) {
      return null;
    }
    if (uniformDirection !== null && uniformDirection !== dir) {
      return null;
    }
    uniformDirection = dir;
  }
  return uniformDirection;
}

function hasValidPositiveOverfetchLimit(overfetchLimit) {
  return typeof overfetchLimit === 'number' &&
    Number.isSafeInteger(overfetchLimit) &&
    overfetchLimit > ZERO;
}

function allPrimaryKeyColumnsEligible(schema, primaryKey) {
  return primaryKey.every((pkColName) =>
    isNonNullableBinaryPkColumn(findSchemaColumn(schema, pkColName), primaryKey.length),
  );
}

/**
 * Derive a range-ordered LIMIT scan specification for a FRAGMENT_MERGE SELECT
 * plan when it is mathematically lossless to short-circuit in partition order.
 *
 * @param {Object} ast - SELECT AST.
 * @param {Object|null} schema - Table catalog schema.
 * @param {boolean} pushLimit - Whether FRAGMENT_MERGE pushed ORDER BY + LIMIT.
 * @param {number|Object|null} overfetchLimit - Overfetch limit expression/number.
 * @return {{direction: string, targetRows: number, keyColumns: string[]}|null}
 */
function buildRangeOrderedLimitScanSpec(ast, schema, pushLimit, overfetchLimit) {
  if (!pushLimit || ast?.distinct || !hasValidPositiveOverfetchLimit(overfetchLimit)) {
    return null;
  }
  const primaryKey = Array.isArray(schema?.primaryKey) ? schema.primaryKey : [];
  if (primaryKey.length === ZERO || !allPrimaryKeyColumnsEligible(schema, primaryKey)) {
    return null;
  }
  const direction = extractMatchingPkOrderDirection(ast, primaryKey);
  if (!direction) {
    return null;
  }
  return {
    direction,
    targetRows: overfetchLimit,
    keyColumns: [...primaryKey],
  };
}

function decodeCompositeBound(rawBound, expectedLength) {
  let parsed = rawBound;
  let parseError = null;
  if (typeof rawBound === TYPE_STRING) {
    try {
      parsed = JSON.parse(rawBound);
    } catch (error) {
      parseError = error;
    }
  }
  const valid = parseError === null &&
    Array.isArray(parsed) &&
    parsed.length >= ONE &&
    parsed.length <= expectedLength;
  return valid ?
    {status: BOUND_DECODE_OUTCOME.DECODED, value: parsed} :
    {status: BOUND_DECODE_OUTCOME.INVALID, error: parseError};
}

function decodeSingleBound(rawBound, keyType) {
  let decoded = null;
  let decodeError = null;
  try {
    decoded = decodePartitionBoundaryValue(rawBound, keyType);
  } catch (error) {
    decodeError = error;
  }
  return decodeError === null ?
    {status: BOUND_DECODE_OUTCOME.DECODED, value: decoded} :
    {status: BOUND_DECODE_OUTCOME.INVALID, error: decodeError};
}

function decodeBoundValue(rawBound, keyColumns, keyType) {
  if (isNil(rawBound)) {
    return {status: BOUND_DECODE_OUTCOME.UNBOUNDED, value: null};
  }
  return keyColumns.length > ONE ?
    decodeCompositeBound(rawBound, keyColumns.length) :
    decodeSingleBound(rawBound, keyType);
}

function decodePartitionRangeEntry(partitionId, meta, tableInfo, keyColumns) {
  if (!meta) {
    return {status: BOUND_DECODE_OUTCOME.INVALID};
  }
  const {rawStart, rawEnd} = extractRawPartitionBounds(meta);
  const keyType = keyColumns.length === ONE ?
    resolvePartitionKeyType(meta, tableInfo) :
    null;
  const startDecoded = decodeBoundValue(rawStart, keyColumns, keyType);
  const endDecoded = decodeBoundValue(rawEnd, keyColumns, keyType);
  const valid =
    startDecoded.status !== BOUND_DECODE_OUTCOME.INVALID &&
    endDecoded.status !== BOUND_DECODE_OUTCOME.INVALID;
  return valid ?
    {
      status: BOUND_DECODE_OUTCOME.DECODED,
      entry: {
        partitionId,
        start: startDecoded.value,
        end: endDecoded.value,
      },
    } :
    {status: BOUND_DECODE_OUTCOME.INVALID};
}

function compareStartBounds(a, b) {
  if (a.start === null && b.start === null) return ZERO;
  if (a.start === null) return -ONE;
  if (b.start === null) return ONE;
  return compareRoutingKeys(a.start, b.start);
}

function isAdjacentPairDisjoint(prev, curr) {
  if (prev.end === null || curr.start === null) {
    return false;
  }
  return compareRoutingKeys(prev.end, curr.start) <= ZERO;
}

function verifyStrictlyNonOverlapping(sortedEntries) {
  for (let i = ZERO; i < sortedEntries.length; i += ONE) {
    const entry = sortedEntries[i];
    if (entry.start !== null && entry.end !== null &&
        compareRoutingKeys(entry.start, entry.end) >= ZERO) {
      return false;
    }
    if (i > ZERO && !isAdjacentPairDisjoint(sortedEntries[i - ONE], entry)) {
      return false;
    }
  }
  return true;
}

function sortAndValidateEntries(entries) {
  let valid = false;
  let sortError = null;
  try {
    entries.sort(compareStartBounds);
    valid = verifyStrictlyNonOverlapping(entries);
  } catch (error) {
    sortError = error;
  }
  return valid && sortError === null ?
    {outcome: RANGE_ORDER_OUTCOME.ORDERED, entries} :
    {outcome: RANGE_ORDER_OUTCOME.INELIGIBLE, error: sortError};
}

function collectDecodedRangeEntries(partitionPairs, tableInfo, keyColumns) {
  const entries = [];
  for (const {partitionId, meta} of partitionPairs) {
    const decoded = decodePartitionRangeEntry(partitionId, meta, tableInfo, keyColumns);
    if (decoded.status !== BOUND_DECODE_OUTCOME.DECODED) {
      return {outcome: RANGE_ORDER_OUTCOME.INELIGIBLE};
    }
    entries.push(decoded.entry);
  }
  return {outcome: RANGE_ORDER_OUTCOME.ORDERED, entries};
}

/**
 * Pure key-range ordering over already-resolved `{partitionId, meta}` pairs.
 * Returns `{outcome: 'ordered', partitionIds}` only when every partition has
 * valid strictly non-overlapping boundaries.
 *
 * @param {Array<{partitionId: string, meta: Object|null}>} partitionPairs
 * @param {Object|null} tableInfo - Table metadata row.
 * @param {Object|null} schema - Catalog schema.
 * @param {string} direction - 'ASC' or 'DESC'.
 * @return {{outcome: string, partitionIds?: string[]}}
 */
function orderResolvedPartitionsByKeyRange(
  partitionPairs,
  tableInfo,
  schema,
  direction,
) {
  const keyColumns = Array.isArray(schema?.primaryKey) ? schema.primaryKey : [];
  if (!Array.isArray(partitionPairs) || partitionPairs.length <= ONE ||
      keyColumns.length === ZERO) {
    return {outcome: RANGE_ORDER_OUTCOME.INELIGIBLE};
  }
  const collected = collectDecodedRangeEntries(partitionPairs, tableInfo, keyColumns);
  if (collected.outcome !== RANGE_ORDER_OUTCOME.ORDERED) {
    return collected;
  }
  const validated = sortAndValidateEntries(collected.entries);
  if (validated.outcome !== RANGE_ORDER_OUTCOME.ORDERED) {
    return validated;
  }
  if (direction === QUERY_SORT_DIRECTION.DESC) {
    validated.entries.reverse();
  }
  return {
    outcome: RANGE_ORDER_OUTCOME.ORDERED,
    partitionIds: validated.entries.map((entry) => entry.partitionId),
  };
}

/**
 * Look up partition metadata rows from the canonical partition metadata store.
 * @param {Object|null} partitionStore - SystemTableCache holding `partitions`.
 * @param {string[]} partitionIds - Candidate partition IDs.
 * @return {Array<{partitionId: string, meta: Object|null}>|null}
 */
function readPartitionMetadataPairs(partitionStore, partitionIds) {
  if (!partitionStore) {
    return null;
  }
  return partitionIds.map((partitionId) => ({
    partitionId,
    meta: partitionStore.get(TABLES.PARTITIONS, partitionId),
  }));
}

function remainingBudget(limit, used) {
  if (!Number.isSafeInteger(limit) || limit < ZERO) {
    return null;
  }
  return Math.max(ZERO, limit - used);
}

function buildRangeStepExecOptions(options, tableName, accumulatedBytes, accumulatedRows) {
  const expectedPartitionVersion = resolvePlannedExpectedPartitionVersion(options, tableName);
  return {
    sessionId: options.sessionId,
    transactionIdentity: options.transactionIdentity,
    deliveryPriority: options.deliveryPriority,
    routingReadinessDimension: options.routingReadinessDimension,
    timeoutMs: options.timeoutMs,
    timeoutBudget: options.timeoutBudget || null,
    cancellationToken: options.cancellationToken || null,
    resultMaxBytes: remainingBudget(options.resultMaxBytes, accumulatedBytes),
    resultMaxRows: remainingBudget(options.resultMaxRows, accumulatedRows),
    tableName,
    safeIntegers: true,
    ...(expectedPartitionVersion !== null ? {expectedPartitionVersion} : {}),
    ...(options.ownerFactFloor ? {ownerFactFloor: options.ownerFactFloor} : {}),
    ...(options.requireLeader === true ? {requireLeader: true} : {}),
    ...(options.readAuthority ? {readAuthority: options.readAuthority} : {}),
  };
}

function buildRangeFetchFailure(result, candidatePartitionIds, lastMetrics) {
  const failureSummary = buildDistributedFailureSummary([result]);
  return {
    ok: false,
    failureResult: {
      success: false,
      errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      error: QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE,
      ...failureSummary,
      partitions: candidatePartitionIds,
      distributedMetrics: {
        fanout: lastMetrics,
        mergeDurationMs: ZERO,
        failedPartitionCount: ONE,
      },
    },
  };
}

/**
 * Execute a SELECT query sequentially over range-ordered partitions, stopping
 * as soon as `targetRows` rows have been accumulated.
 *
 * @param {Object} params - Execution parameters.
 * @return {Promise<Object>} Fetch result compatible with fetchSelectPartitionResults.
 */
async function executeRangeOrderedLimitFetch({
  executor,
  orderedPartitionIds,
  candidatePartitionIds,
  sql,
  sqlParams,
  queryTimestamp,
  tableName,
  options,
  targetRows,
}) {
  const preferLeader =
    options.preferLeader === true || options.requireLeader === true ||
    Boolean(tableName && INITIAL_PARTITION_IDS[tableName]);
  const startedAtMs = Date.now();
  const results = [];
  const scannedPartitionIds = [];
  const partitionLatencies = [];
  let accumulatedRows = ZERO;
  let accumulatedBytes = ZERO;
  let lastMetrics = null;

  for (const partitionId of orderedPartitionIds) {
    const execOptions = buildRangeStepExecOptions(
      options, tableName, accumulatedBytes, accumulatedRows,
    );
    const [result] = await executor.executeOnPartitions(
      [partitionId],
      sql,
      sqlParams,
      queryTimestamp,
      true,
      preferLeader,
      options.preferSameLatencyGroup === true,
      execOptions,
    );
    lastMetrics = executor.getLastCoordinatorMetrics();
    if (Array.isArray(lastMetrics?.partitionLatencies)) {
      partitionLatencies.push(...lastMetrics.partitionLatencies);
    }
    if (!result?.success) {
      return buildRangeFetchFailure(result, candidatePartitionIds, lastMetrics);
    }
    results.push(result);
    scannedPartitionIds.push(partitionId);
    accumulatedRows += getResultRowCount(result);
    accumulatedBytes += Number.isSafeInteger(result.byteLength) ? result.byteLength : ZERO;
    if (accumulatedRows >= targetRows) {
      break;
    }
  }

  return {
    ok: true,
    results,
    expectedResultCount: results.length,
    scannedPartitionIds,
    fanoutMetrics: {
      ...(lastMetrics || {}),
      partitionCount: scannedPartitionIds.length,
      totalLatencyMs: Date.now() - startedAtMs,
      totalRows: accumulatedRows,
      totalBytes: accumulatedBytes,
      partitionLatencies,
      stragglers: [],
      speculativeExecutions: ZERO,
    },
  };
}

/**
 * Dispatch initial SELECT partition reads through either range-ordered LIMIT
 * short-circuiting (when pre-resolved range ordering succeeded) or standard
 * bounded parallel fan-out.
 *
 * @param {Object} params - Dispatch parameters.
 * @return {Promise<Object>} Fetch result with `expectedResultCount`.
 */
async function fetchInitialSelectPartitions({
  executor,
  partitionIds,
  fanoutPlan,
  queryTimestamp,
  tableName,
  options,
  orderedPartitionIds = null,
}) {
  const rangeScan = fanoutPlan.rangeOrderedLimitScan;
  if (rangeScan && Array.isArray(orderedPartitionIds)) {
    return executeRangeOrderedLimitFetch({
      executor,
      orderedPartitionIds,
      candidatePartitionIds: partitionIds,
      sql: fanoutPlan.partitionSql,
      sqlParams: fanoutPlan.partitionParams,
      queryTimestamp,
      tableName,
      options,
      targetRows: rangeScan.targetRows,
    });
  }
  const fetched = await executor.fetchSelectPartitionResults(
    partitionIds,
    fanoutPlan.partitionSql,
    fanoutPlan.partitionParams,
    queryTimestamp,
    tableName,
    options,
  );
  return fetched.ok ? {...fetched, expectedResultCount: partitionIds.length} : fetched;
}

export {
  RANGE_ORDER_OUTCOME,
  buildRangeOrderedLimitScanSpec,
  buildShadowingSelectAliasSet,
  fetchInitialSelectPartitions,
  orderResolvedPartitionsByKeyRange,
  readPartitionMetadataPairs,
};

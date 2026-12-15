/**
 * Single canonical owner for evaluating whether a table's visible partition
 * map completely and contiguously covers the full key space (-inf, +inf).
 *
 * Prevents torn-CDC and straddled-authority reads (e.g. tables-p1 advancing
 * active_partition_version / partition_count before all sibling rows arrive
 * from partitions-p1) from silently mis-routing, pruning empty, returning
 * partial updates/deletes, or admitting cross-partition constraint duplicates.
 */
import {compareRoutingKeys} from './split-key-comparator.js';
import {QUERY_ERROR_CODE} from '../query/query-constants.js';
import {
  PARTITION_MAP_INCOMPLETE_REASON,
  decodeAllPartitionEntries,
  extractExpectedTableName,
  parseExpectedPartitionCount,
  validatePartitionDescriptorsAndIds,
  validatePartitionVersions,
  validateTableIdentity,
} from './partition-routing-completeness-validators.js';

const ZERO = 0;
const ONE = 1;
const STRING_TYPE = 'string';

const DEFAULT_INCOMPLETE_PREFIX = 'Routing partition map incomplete for table ';
const REASON_SEPARATOR = ': ';

function validateEdgeUnboundedCounts(lowerUnboundedCount, upperUnboundedCount) {
  if (lowerUnboundedCount === ZERO) {
    return PARTITION_MAP_INCOMPLETE_REASON.MISSING_LOWER_UNBOUNDED;
  }
  if (lowerUnboundedCount > ONE) {
    return PARTITION_MAP_INCOMPLETE_REASON.MULTIPLE_LOWER_UNBOUNDED;
  }
  if (upperUnboundedCount === ZERO) {
    return PARTITION_MAP_INCOMPLETE_REASON.MISSING_UPPER_UNBOUNDED;
  }
  if (upperUnboundedCount > ONE) {
    return PARTITION_MAP_INCOMPLETE_REASON.MULTIPLE_UPPER_UNBOUNDED;
  }
  return null;
}

function safeCompareBoundaries(left, right) {
  let cmp = ZERO;
  let compareError = null;
  try {
    cmp = compareRoutingKeys(left, right);
  } catch (error) {
    compareError = error;
  }
  return compareError === null ?
    {ok: true, cmp} :
    {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.UNCOMPARABLE_BOUNDARIES,
      detail: compareError?.message || String(compareError),
    };
}

function sortDecodedEntriesByStart(entries) {
  const sorted = [...entries];
  const sortState = {ok: true, reason: undefined, detail: undefined};
  sorted.sort((left, right) => {
    if (!sortState.ok) return ZERO;
    if (left.start === null && right.start === null) return ZERO;
    if (left.start === null) return -ONE;
    if (right.start === null) return ONE;
    const compared = safeCompareBoundaries(left.start, right.start);
    if (!compared.ok) {
      sortState.ok = false;
      sortState.reason = compared.reason;
      sortState.detail = compared.detail;
      return ZERO;
    }
    return compared.cmp;
  });
  return sortState.ok ? {ok: true, sorted} : sortState;
}

function validatePartitionSpan(entry) {
  if (entry.start === null || entry.end === null) return {ok: true};
  const spanCheck = safeCompareBoundaries(entry.start, entry.end);
  if (!spanCheck.ok) return spanCheck;
  return spanCheck.cmp >= ZERO ?
    {ok: false, reason: PARTITION_MAP_INCOMPLETE_REASON.RANGE_OVERLAP} :
    {ok: true};
}

function validateAdjacentBoundary(current, next) {
  let verdict;
  if (current.end === null || next.start === null) {
    verdict = {ok: false, reason: PARTITION_MAP_INCOMPLETE_REASON.UNBOUNDED_INTERIOR_PARTITION};
  } else {
    const edgeCheck = safeCompareBoundaries(current.end, next.start);
    if (!edgeCheck.ok) {
      verdict = edgeCheck;
    } else if (edgeCheck.cmp < ZERO) {
      verdict = {ok: false, reason: PARTITION_MAP_INCOMPLETE_REASON.RANGE_GAP};
    } else if (edgeCheck.cmp > ZERO) {
      verdict = {ok: false, reason: PARTITION_MAP_INCOMPLETE_REASON.RANGE_OVERLAP};
    } else {
      verdict = {ok: true};
    }
  }
  return verdict;
}

function validateSortedPartitionContiguity(sorted) {
  if (sorted[ZERO].start !== null || sorted[sorted.length - ONE].end !== null) {
    return {ok: false, reason: PARTITION_MAP_INCOMPLETE_REASON.UNBOUNDED_INTERIOR_PARTITION};
  }
  for (let i = ZERO; i < sorted.length; i += ONE) {
    const spanVerdict = validatePartitionSpan(sorted[i]);
    if (!spanVerdict.ok) return spanVerdict;
    if (i < sorted.length - ONE) {
      const edgeVerdict = validateAdjacentBoundary(sorted[i], sorted[i + ONE]);
      if (!edgeVerdict.ok) return edgeVerdict;
    }
  }
  return {ok: true};
}

function buildIncompleteOutcome(reason, expectedCount, observedCount, detail = null) {
  return {
    complete: false,
    reason,
    expectedCount,
    observedCount,
    ...(typeof detail === STRING_TYPE && detail.length > ZERO ? {detail} : {}),
  };
}

function evaluateDecodedMultiPartitionContiguity(decoded, expectedCount, observedCount) {
  const edgeFailure = validateEdgeUnboundedCounts(
    decoded.lowerUnboundedCount, decoded.upperUnboundedCount,
  );
  if (edgeFailure) {
    return buildIncompleteOutcome(edgeFailure, expectedCount, observedCount);
  }
  const sortResult = sortDecodedEntriesByStart(decoded.entries);
  if (!sortResult.ok) {
    return buildIncompleteOutcome(
      sortResult.reason, expectedCount, observedCount, sortResult.detail,
    );
  }
  const contiguity = validateSortedPartitionContiguity(sortResult.sorted);
  return contiguity.ok ?
    {complete: true, expectedCount, observedCount} :
    buildIncompleteOutcome(contiguity.reason, expectedCount, observedCount, contiguity.detail);
}

function validateMapPreconditions(tableInfo, visiblePartitions, expectedTableName, expectedCount) {
  const observedCount = visiblePartitions.length;
  const descriptorCheck = validatePartitionDescriptorsAndIds(visiblePartitions);
  if (!descriptorCheck.ok) {
    return buildIncompleteOutcome(
      descriptorCheck.reason, expectedCount, observedCount, descriptorCheck.detail,
    );
  }
  const identityCheck = validateTableIdentity(tableInfo, visiblePartitions, expectedTableName);
  if (!identityCheck.ok) {
    return buildIncompleteOutcome(
      identityCheck.reason, expectedCount, observedCount, identityCheck.detail,
    );
  }
  const versionCheck = validatePartitionVersions(tableInfo, visiblePartitions);
  if (!versionCheck.ok) {
    return buildIncompleteOutcome(
      versionCheck.reason, expectedCount, observedCount, versionCheck.detail,
    );
  }
  if (expectedCount !== null && observedCount !== expectedCount) {
    return buildIncompleteOutcome(
      PARTITION_MAP_INCOMPLETE_REASON.PARTITION_COUNT_MISMATCH, expectedCount, observedCount,
    );
  }
  return null;
}

/**
 * Evaluate whether `visiblePartitions` forms a complete, contiguous (-inf, +inf)
 * partition map matching declared table identity, active partition version,
 * explicit boundary contracts, and `tableInfo.partition_count` when declared.
 * @param {Object|null} tableInfo - Table metadata row.
 * @param {Array<Object>} visiblePartitions - Visible partition rows.
 * @param {Object|string} [options={}] - Optional `{tableName}` or table name string.
 * @return {{complete: boolean, reason?: string, expectedCount: number|null,
 *   observedCount: number, detail?: string}}
 */
function evaluateTablePartitionMapCompleteness(tableInfo, visiblePartitions, options = {}) {
  const expectedTableName = extractExpectedTableName(options);
  const countCheck = parseExpectedPartitionCount(tableInfo);
  const observedCount = Array.isArray(visiblePartitions) ? visiblePartitions.length : ZERO;
  if (!countCheck.ok) {
    return buildIncompleteOutcome(countCheck.reason, null, observedCount, countCheck.detail);
  }
  const expectedCount = countCheck.expectedCount;
  if (!Array.isArray(visiblePartitions) || observedCount === ZERO) {
    return buildIncompleteOutcome(
      PARTITION_MAP_INCOMPLETE_REASON.EMPTY_PARTITION_MAP, expectedCount, ZERO,
    );
  }
  const preconditionFailure = validateMapPreconditions(
    tableInfo, visiblePartitions, expectedTableName, expectedCount,
  );
  if (preconditionFailure) return preconditionFailure;
  const decoded = decodeAllPartitionEntries(visiblePartitions, tableInfo);
  if (!decoded.ok) {
    return buildIncompleteOutcome(decoded.reason, expectedCount, observedCount, decoded.detail);
  }
  if (observedCount === ONE) {
    const only = decoded.entries[ZERO];
    return (only.start !== null || only.end !== null) ?
      buildIncompleteOutcome(
        PARTITION_MAP_INCOMPLETE_REASON.SINGLE_PARTITION_BOUNDED_GAP, expectedCount, ONE,
      ) :
      {complete: true, expectedCount, observedCount: ONE};
  }
  return evaluateDecodedMultiPartitionContiguity(decoded, expectedCount, observedCount);
}

/**
 * Create a typed retryable ROUTING_METADATA_UNAVAILABLE error (maps to PGWire 57P03).
 * @param {string} message - Human-readable error message.
 * @param {Object} [details={}] - Optional structured diagnostics.
 * @return {Error} Typed error carrying errorCode, code, and deferRetry: true.
 */
function createRoutingMetadataUnavailableError(message, details = {}) {
  const error = new Error(message);
  error.code = QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE;
  error.errorCode = QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE;
  error.deferRetry = true;
  if (typeof details.tableName === STRING_TYPE && details.tableName.length > ZERO) {
    error.tableName = details.tableName;
  }
  if (details.completeness) {
    error.completeness = details.completeness;
  }
  return error;
}

/**
 * Assert that a table's visible partition map is complete, throwing a typed
 * ROUTING_METADATA_UNAVAILABLE error if torn, stale, malformed, or empty.
 * @param {string} tableName - Table or dataset name.
 * @param {Object|null} tableInfo - Table metadata row.
 * @param {Array<Object>} visiblePartitions - Visible partition rows.
 * @return {Object} Completeness result when complete.
 */
function assertCompleteTablePartitionMap(tableName, tableInfo, visiblePartitions) {
  const completeness = evaluateTablePartitionMapCompleteness(
    tableInfo, visiblePartitions, {tableName},
  );
  if (!completeness.complete) {
    throw createRoutingMetadataUnavailableError(
      `${DEFAULT_INCOMPLETE_PREFIX}${tableName}${REASON_SEPARATOR}${completeness.reason}`,
      {tableName, completeness},
    );
  }
  return completeness;
}

/**
 * Convenience completeness check for an engine's visible table metadata and partitions.
 * @param {Object} engine - SQLQueryEngine or compatible metadata reader.
 * @param {string} tableName - Table name.
 * @param {Object|null} [tableInfo=null] - Pre-fetched table info.
 * @return {boolean} True iff table metadata exists and its partition map is complete.
 */
function hasCompleteTablePartitions(engine, tableName, tableInfo = null) {
  const resolvedInfo = tableInfo ?? engine?.getTableInfo?.(tableName) ?? null;
  if (!resolvedInfo) return false;
  const partitions = engine?.getTablePartitions?.(tableName) || [];
  return evaluateTablePartitionMapCompleteness(resolvedInfo, partitions, {tableName}).complete;
}

export {
  PARTITION_MAP_INCOMPLETE_REASON,
  assertCompleteTablePartitionMap,
  createRoutingMetadataUnavailableError,
  evaluateTablePartitionMapCompleteness,
  hasCompleteTablePartitions,
};

/**
 * Single canonical owner for evaluating whether a table's visible partition
 * map completely and contiguously covers the full key space (-inf, +inf).
 *
 * Prevents torn-CDC and straddled-authority reads (e.g. tables-p1 advancing
 * active_partition_version / partition_count before all sibling rows arrive
 * from partitions-p1) from silently mis-routing, pruning empty, returning
 * partial updates/deletes, or admitting cross-partition constraint duplicates.
 */
import {
  decodePartitionBoundaryValue,
  resolveDeclaredPartitionKeyType,
} from './partition-boundary-representation.js';
import {compareRoutingKeys} from './split-key-comparator.js';
import {QUERY_ERROR_CODE} from '../query/query-constants.js';

const ZERO = 0;
const ONE = 1;
const OBJECT_TYPE = 'object';
const STRING_TYPE = 'string';

const PARTITION_BOUND_FIELD = Object.freeze({
  START: 'partition_key_start',
  END: 'partition_key_end',
  START_CAMEL: 'partitionKeyStart',
  END_CAMEL: 'partitionKeyEnd',
});

const PARTITION_MAP_INCOMPLETE_REASON = Object.freeze({
  EMPTY_PARTITION_MAP: 'empty_partition_map',
  PARTITION_COUNT_MISMATCH: 'partition_count_mismatch',
  SINGLE_PARTITION_BOUNDED_GAP: 'single_partition_bounded_gap',
  MISSING_LOWER_UNBOUNDED: 'missing_lower_unbounded',
  MULTIPLE_LOWER_UNBOUNDED: 'multiple_lower_unbounded',
  MISSING_UPPER_UNBOUNDED: 'missing_upper_unbounded',
  MULTIPLE_UPPER_UNBOUNDED: 'multiple_upper_unbounded',
  UNBOUNDED_INTERIOR_PARTITION: 'unbounded_interior_partition',
  INVALID_BOUNDARY_ENCODING: 'invalid_boundary_encoding',
  RANGE_GAP: 'range_gap',
  RANGE_OVERLAP: 'range_overlap',
  UNCOMPARABLE_BOUNDARIES: 'uncomparable_boundaries',
});

const DEFAULT_INCOMPLETE_PREFIX = 'Routing partition map incomplete for table ';
const REASON_SEPARATOR = ': ';

function isNil(value) {
  return value === null || value === undefined;
}

function isObjectRecord(value) {
  return value !== null && typeof value === OBJECT_TYPE;
}

function expectedPartitionCountOf(tableInfo) {
  const count = tableInfo?.partition_count;
  return Number.isInteger(count) && count > ZERO ? count : null;
}

function hasDeclaredBoundFields(partition) {
  if (!isObjectRecord(partition)) return false;
  return Object.hasOwn(partition, PARTITION_BOUND_FIELD.START) ||
    Object.hasOwn(partition, PARTITION_BOUND_FIELD.END) ||
    Object.hasOwn(partition, PARTITION_BOUND_FIELD.START_CAMEL) ||
    Object.hasOwn(partition, PARTITION_BOUND_FIELD.END_CAMEL) ||
    partition.keyRange !== undefined;
}

function extractRawStartBound(partition) {
  if (!isObjectRecord(partition)) return undefined;
  if (Object.hasOwn(partition, PARTITION_BOUND_FIELD.START)) {
    return partition[PARTITION_BOUND_FIELD.START];
  }
  if (Object.hasOwn(partition, PARTITION_BOUND_FIELD.START_CAMEL)) {
    return partition[PARTITION_BOUND_FIELD.START_CAMEL];
  }
  return partition.keyRange?.start;
}

function extractRawEndBound(partition) {
  if (!isObjectRecord(partition)) return undefined;
  if (Object.hasOwn(partition, PARTITION_BOUND_FIELD.END)) {
    return partition[PARTITION_BOUND_FIELD.END];
  }
  if (Object.hasOwn(partition, PARTITION_BOUND_FIELD.END_CAMEL)) {
    return partition[PARTITION_BOUND_FIELD.END_CAMEL];
  }
  return partition.keyRange?.end;
}

function resolveKeyTypeForPartition(partition, tableInfo) {
  if (partition?.partition_key_type) return partition.partition_key_type;
  return resolveDeclaredPartitionKeyType(tableInfo);
}

function decodeSingleBound(rawValue, keyType) {
  if (isNil(rawValue)) return {ok: true, value: null};
  if (!keyType) return {ok: true, value: rawValue};
  let decodedValue = null;
  let decodeError = null;
  try {
    decodedValue = decodePartitionBoundaryValue(rawValue, keyType);
  } catch (error) {
    decodeError = error;
  }
  return decodeError === null ?
    {ok: true, value: decodedValue} :
    {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
      detail: decodeError?.message || String(decodeError),
    };
}

function decodeAllPartitionEntries(visiblePartitions, tableInfo) {
  const entries = [];
  let lowerUnboundedCount = ZERO;
  let upperUnboundedCount = ZERO;
  for (const partition of visiblePartitions) {
    const keyType = resolveKeyTypeForPartition(partition, tableInfo);
    const startDecoded = decodeSingleBound(extractRawStartBound(partition), keyType);
    if (!startDecoded.ok) return startDecoded;
    const endDecoded = decodeSingleBound(extractRawEndBound(partition), keyType);
    if (!endDecoded.ok) return endDecoded;
    if (startDecoded.value === null) lowerUnboundedCount += ONE;
    if (endDecoded.value === null) upperUnboundedCount += ONE;
    entries.push({start: startDecoded.value, end: endDecoded.value});
  }
  return {ok: true, entries, lowerUnboundedCount, upperUnboundedCount};
}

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
  if (current.end === null || next.start === null) {
    return {ok: false, reason: PARTITION_MAP_INCOMPLETE_REASON.UNBOUNDED_INTERIOR_PARTITION};
  }
  const edgeCheck = safeCompareBoundaries(current.end, next.start);
  let verdict;
  if (!edgeCheck.ok) {
    verdict = edgeCheck;
  } else if (edgeCheck.cmp < ZERO) {
    verdict = {ok: false, reason: PARTITION_MAP_INCOMPLETE_REASON.RANGE_GAP};
  } else if (edgeCheck.cmp > ZERO) {
    verdict = {ok: false, reason: PARTITION_MAP_INCOMPLETE_REASON.RANGE_OVERLAP};
  } else {
    verdict = {ok: true};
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

function evaluateMultiPartitionContiguity(visiblePartitions, tableInfo, expectedCount) {
  const observedCount = visiblePartitions.length;
  const decoded = decodeAllPartitionEntries(visiblePartitions, tableInfo);
  if (!decoded.ok) {
    return buildIncompleteOutcome(decoded.reason, expectedCount, observedCount, decoded.detail);
  }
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

/**
 * Evaluate whether `visiblePartitions` forms a complete, contiguous (-inf, +inf)
 * partition map matching `tableInfo.partition_count` when declared.
 * @param {Object|null} tableInfo - Table metadata row.
 * @param {Array<Object>} visiblePartitions - Visible partition rows.
 * @return {{complete: boolean, reason?: string, expectedCount: number|null,
 *   observedCount: number, detail?: string}}
 */
function evaluateTablePartitionMapCompleteness(tableInfo, visiblePartitions) {
  const expectedCount = expectedPartitionCountOf(tableInfo);
  if (!Array.isArray(visiblePartitions) || visiblePartitions.length === ZERO) {
    return buildIncompleteOutcome(
      PARTITION_MAP_INCOMPLETE_REASON.EMPTY_PARTITION_MAP, expectedCount, ZERO,
    );
  }
  const observedCount = visiblePartitions.length;
  if (expectedCount !== null && observedCount !== expectedCount) {
    return buildIncompleteOutcome(
      PARTITION_MAP_INCOMPLETE_REASON.PARTITION_COUNT_MISMATCH, expectedCount, observedCount,
    );
  }
  if (observedCount === ONE) {
    const only = visiblePartitions[ZERO];
    const hasBoundedGap = !isNil(extractRawStartBound(only)) || !isNil(extractRawEndBound(only));
    return hasBoundedGap ?
      buildIncompleteOutcome(
        PARTITION_MAP_INCOMPLETE_REASON.SINGLE_PARTITION_BOUNDED_GAP, expectedCount, ONE,
      ) :
      {complete: true, expectedCount, observedCount: ONE};
  }
  if (!visiblePartitions.some(hasDeclaredBoundFields)) {
    return {complete: true, expectedCount, observedCount};
  }
  return evaluateMultiPartitionContiguity(visiblePartitions, tableInfo, expectedCount);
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
 * ROUTING_METADATA_UNAVAILABLE error if torn or empty.
 * @param {string} tableName - Table or dataset name.
 * @param {Object|null} tableInfo - Table metadata row.
 * @param {Array<Object>} visiblePartitions - Visible partition rows.
 * @return {Object} Completeness result when complete.
 */
function assertCompleteTablePartitionMap(tableName, tableInfo, visiblePartitions) {
  const completeness = evaluateTablePartitionMapCompleteness(tableInfo, visiblePartitions);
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
  return evaluateTablePartitionMapCompleteness(resolvedInfo, partitions).complete;
}

export {
  PARTITION_MAP_INCOMPLETE_REASON,
  assertCompleteTablePartitionMap,
  createRoutingMetadataUnavailableError,
  evaluateTablePartitionMapCompleteness,
  hasCompleteTablePartitions,
};

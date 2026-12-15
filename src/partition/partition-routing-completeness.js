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
  normalizePartitionBoundaryKeyType,
  resolveDeclaredPartitionKeyType,
} from './partition-boundary-representation.js';
import {compareRoutingKeys} from './split-key-comparator.js';
import {QUERY_ERROR_CODE} from '../query/query-constants.js';

const ZERO = 0;
const ONE = 1;
const OBJECT_TYPE = 'object';
const STRING_TYPE = 'string';

const PARTITION_FIELD = Object.freeze({
  ID: 'partition_id',
  ID_CAMEL: 'partitionId',
  TABLE_NAME: 'table_name',
  TABLE_NAME_CAMEL: 'tableName',
  TABLE_ID: 'table_id',
  TABLE_ID_CAMEL: 'tableId',
  VERSION: 'partition_version',
  VERSION_CAMEL: 'partitionVersion',
  ACTIVE_VERSION: 'active_partition_version',
  ACTIVE_VERSION_CAMEL: 'activePartitionVersion',
  PARTITION_COUNT: 'partition_count',
  PARTITION_COUNT_CAMEL: 'partitionCount',
  KEY_TYPE: 'partition_key_type',
  KEY_TYPE_CAMEL: 'partitionKeyType',
  START: 'partition_key_start',
  END: 'partition_key_end',
  START_CAMEL: 'partitionKeyStart',
  END_CAMEL: 'partitionKeyEnd',
  RANGE_START: 'start',
  RANGE_END: 'end',
});

const PARTITION_MAP_INCOMPLETE_REASON = Object.freeze({
  EMPTY_PARTITION_MAP: 'empty_partition_map',
  INVALID_PARTITION_COUNT: 'invalid_partition_count',
  PARTITION_COUNT_MISMATCH: 'partition_count_mismatch',
  INVALID_PARTITION_DESCRIPTOR: 'invalid_partition_descriptor',
  DUPLICATE_PARTITION_ID: 'duplicate_partition_id',
  TABLE_IDENTITY_MISMATCH: 'table_identity_mismatch',
  INVALID_PARTITION_VERSION: 'invalid_partition_version',
  STALE_PARTITION_VERSION: 'stale_partition_version',
  MIXED_PARTITION_VERSIONS: 'mixed_partition_versions',
  MISSING_BOUNDARY_FIELDS: 'missing_boundary_fields',
  MISSING_BOUNDARY_KEY_TYPE: 'missing_boundary_key_type',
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

const DETAIL_MSG = Object.freeze({
  NON_OBJECT_DESCRIPTOR: 'Partition descriptor must be a non-null object',
  MISSING_PARTITION_ID: 'Partition descriptor must declare a non-empty string partition_id',
  DUPLICATE_PARTITION_ID_PREFIX: 'Duplicate partition_id in partition map: ',
  INVALID_PARTITION_COUNT: 'Declared table partition_count must be a positive integer',
  INVALID_TABLE_IDENTITY: 'Table identity fields must be non-empty strings when declared',
  TABLE_INFO_MISMATCH: 'tableInfo identity does not match expected table name',
  PARTITION_TABLE_MISMATCH: 'Partition table identity does not match expected table',
  MIXED_PARTITION_TABLES: 'Partitions in map declare conflicting table identities',
  INVALID_ACTIVE_VERSION: 'Declared active_partition_version must be a positive integer',
  INVALID_PARTITION_VERSION: 'Partition version must be a positive integer',
  STALE_PARTITION_VERSION: 'Partition version does not match table active_partition_version',
  MIXED_PARTITION_VERSIONS: 'Partitions in map span multiple or mixed partition generations',
  MISSING_BOUNDARY_FIELDS: 'Partition descriptor must explicitly declare start and end boundaries',
  MISSING_BOUNDARY_KEY_TYPE: 'Finite partition boundary requires a valid declared partition key type',
  INVALID_KEY_TYPE: 'Declared partition key type is invalid or mismatched',
});

const DEFAULT_INCOMPLETE_PREFIX = 'Routing partition map incomplete for table ';
const REASON_SEPARATOR = ': ';

function isPlainObjectRecord(value) {
  return value !== null && typeof value === OBJECT_TYPE && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === STRING_TYPE && value.trim().length > ZERO;
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value >= ONE;
}

function readAliasedField(record, snakeField, camelField) {
  if (!isPlainObjectRecord(record)) {
    return {declared: false, value: undefined};
  }
  if (Object.hasOwn(record, snakeField)) {
    return {declared: true, value: record[snakeField]};
  }
  if (Object.hasOwn(record, camelField)) {
    return {declared: true, value: record[camelField]};
  }
  return {declared: false, value: undefined};
}

function extractExpectedTableName(options) {
  if (isNonEmptyString(options)) {
    return options;
  }
  if (isPlainObjectRecord(options) && isNonEmptyString(options.tableName)) {
    return options.tableName;
  }
  return null;
}

function parseExpectedPartitionCount(tableInfo) {
  const field = readAliasedField(
    tableInfo,
    PARTITION_FIELD.PARTITION_COUNT,
    PARTITION_FIELD.PARTITION_COUNT_CAMEL,
  );
  if (!field.declared || field.value === null || field.value === undefined) {
    return {ok: true, expectedCount: null};
  }
  if (!isPositiveInteger(field.value)) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_COUNT,
      detail: DETAIL_MSG.INVALID_PARTITION_COUNT,
    };
  }
  return {ok: true, expectedCount: field.value};
}

function validateSinglePartitionDescriptor(partition, seenIds) {
  let verdict;
  if (!isPlainObjectRecord(partition)) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_DESCRIPTOR,
      detail: DETAIL_MSG.NON_OBJECT_DESCRIPTOR,
    };
  } else {
    const idField = readAliasedField(partition, PARTITION_FIELD.ID, PARTITION_FIELD.ID_CAMEL);
    if (!isNonEmptyString(idField.value)) {
      verdict = {
        ok: false,
        reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_DESCRIPTOR,
        detail: DETAIL_MSG.MISSING_PARTITION_ID,
      };
    } else if (seenIds.has(idField.value)) {
      verdict = {
        ok: false,
        reason: PARTITION_MAP_INCOMPLETE_REASON.DUPLICATE_PARTITION_ID,
        detail: `${DETAIL_MSG.DUPLICATE_PARTITION_ID_PREFIX}${idField.value}`,
      };
    } else {
      seenIds.add(idField.value);
      verdict = {ok: true};
    }
  }
  return verdict;
}

function validatePartitionDescriptorsAndIds(visiblePartitions) {
  const seenIds = new Set();
  for (const partition of visiblePartitions) {
    const check = validateSinglePartitionDescriptor(partition, seenIds);
    if (!check.ok) return check;
  }
  return {ok: true};
}

function readOptionalIdentityField(record, snakeField, camelField) {
  const field = readAliasedField(record, snakeField, camelField);
  if (!field.declared || field.value === null || field.value === undefined) {
    return {ok: true, value: null};
  }
  if (!isNonEmptyString(field.value)) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH,
      detail: DETAIL_MSG.INVALID_TABLE_IDENTITY,
    };
  }
  return {ok: true, value: field.value};
}

function extractRecordTableIdentity(record) {
  const nameResult = readOptionalIdentityField(
    record, PARTITION_FIELD.TABLE_NAME, PARTITION_FIELD.TABLE_NAME_CAMEL,
  );
  if (!nameResult.ok) return nameResult;
  const idResult = readOptionalIdentityField(
    record, PARTITION_FIELD.TABLE_ID, PARTITION_FIELD.TABLE_ID_CAMEL,
  );
  if (!idResult.ok) return idResult;
  return {ok: true, tableName: nameResult.value, tableId: idResult.value};
}

function matchesInfoIdentity(partId, infoId) {
  if (infoId.tableName !== null && partId.tableName !== null) {
    if (partId.tableName !== infoId.tableName) return false;
  }
  if (infoId.tableId !== null && partId.tableId !== null) {
    if (partId.tableId !== infoId.tableId) return false;
  }
  const hasOnlyPartIdAgainstInfoName = infoId.tableName !== null &&
    infoId.tableId === null &&
    partId.tableName === null &&
    partId.tableId !== null;
  return !hasOnlyPartIdAgainstInfoName || partId.tableId === infoId.tableName;
}

function matchesExpectedRefOnly(partId, expectedTableName) {
  if (partId.tableName !== null && partId.tableId !== null) {
    return partId.tableName === expectedTableName || partId.tableId === expectedTableName;
  }
  if (partId.tableName !== null) return partId.tableName === expectedTableName;
  if (partId.tableId !== null) return partId.tableId === expectedTableName;
  return true;
}

function matchesExpectedIdentity(partId, infoId, expectedTableName) {
  if (!matchesInfoIdentity(partId, infoId)) return false;
  const hasInfoIdentity = infoId.tableName !== null || infoId.tableId !== null;
  if (expectedTableName !== null && !hasInfoIdentity) {
    return matchesExpectedRefOnly(partId, expectedTableName);
  }
  return true;
}

function isTableInfoMatchingExpected(infoId, expectedTableName) {
  if (expectedTableName === null) return true;
  if (infoId.tableName === null && infoId.tableId === null) return true;
  return expectedTableName === infoId.tableName || expectedTableName === infoId.tableId;
}

function updateSeenIdentity(seen, value) {
  if (value === null) return {ok: true, value: seen};
  if (seen !== null && seen !== value) return {ok: false, value: seen};
  return {ok: true, value};
}

function buildIdentityMismatch(detail) {
  return {
    ok: false,
    reason: PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH,
    detail,
  };
}

function validateTableIdentity(tableInfo, visiblePartitions, expectedTableName) {
  const infoId = extractRecordTableIdentity(tableInfo);
  if (!infoId.ok) return infoId;
  if (!isTableInfoMatchingExpected(infoId, expectedTableName)) {
    return buildIdentityMismatch(DETAIL_MSG.TABLE_INFO_MISMATCH);
  }
  let seenPartName = null;
  let seenPartId = null;
  for (const partition of visiblePartitions) {
    const partId = extractRecordTableIdentity(partition);
    if (!partId.ok) return partId;
    if (!matchesExpectedIdentity(partId, infoId, expectedTableName)) {
      return buildIdentityMismatch(DETAIL_MSG.PARTITION_TABLE_MISMATCH);
    }
    const nameTrack = updateSeenIdentity(seenPartName, partId.tableName);
    if (!nameTrack.ok) return buildIdentityMismatch(DETAIL_MSG.MIXED_PARTITION_TABLES);
    seenPartName = nameTrack.value;
    const idTrack = updateSeenIdentity(seenPartId, partId.tableId);
    if (!idTrack.ok) return buildIdentityMismatch(DETAIL_MSG.MIXED_PARTITION_TABLES);
    seenPartId = idTrack.value;
  }
  return {ok: true};
}

function parseActivePartitionVersion(tableInfo) {
  const field = readAliasedField(
    tableInfo,
    PARTITION_FIELD.ACTIVE_VERSION,
    PARTITION_FIELD.ACTIVE_VERSION_CAMEL,
  );
  if (!field.declared || field.value === null || field.value === undefined) {
    return {ok: true, activeVersion: null};
  }
  if (!isPositiveInteger(field.value)) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION,
      detail: DETAIL_MSG.INVALID_ACTIVE_VERSION,
    };
  }
  return {ok: true, activeVersion: field.value};
}

function validateSinglePartitionVersion(partition, activeVersion) {
  const field = readAliasedField(
    partition, PARTITION_FIELD.VERSION, PARTITION_FIELD.VERSION_CAMEL,
  );
  const absent = !field.declared || field.value === null || field.value === undefined;
  let verdict;
  if (absent) {
    verdict = activeVersion !== null ?
      {
        ok: false,
        reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION,
        detail: DETAIL_MSG.INVALID_PARTITION_VERSION,
      } :
      {ok: true, version: null};
  } else if (!isPositiveInteger(field.value)) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION,
      detail: DETAIL_MSG.INVALID_PARTITION_VERSION,
    };
  } else if (activeVersion !== null && field.value !== activeVersion) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.STALE_PARTITION_VERSION,
      detail: DETAIL_MSG.STALE_PARTITION_VERSION,
    };
  } else {
    verdict = {ok: true, version: field.value};
  }
  return verdict;
}

function validatePartitionVersions(tableInfo, visiblePartitions) {
  const activeResult = parseActivePartitionVersion(tableInfo);
  if (!activeResult.ok) return activeResult;
  const activeVersion = activeResult.activeVersion;
  const observedVersions = new Set();
  let unversionedCount = ZERO;
  for (const partition of visiblePartitions) {
    const partVer = validateSinglePartitionVersion(partition, activeVersion);
    if (!partVer.ok) return partVer;
    if (partVer.version === null) {
      unversionedCount += ONE;
    } else {
      observedVersions.add(partVer.version);
    }
  }
  if (observedVersions.size > ONE || (observedVersions.size > ZERO && unversionedCount > ZERO)) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.MIXED_PARTITION_VERSIONS,
      detail: DETAIL_MSG.MIXED_PARTITION_VERSIONS,
    };
  }
  return {ok: true};
}

function extractExplicitBound(partition, snakeField, camelField, rangeField) {
  if (Object.hasOwn(partition, snakeField)) {
    const value = partition[snakeField];
    return value === undefined ? {present: false, value: undefined} : {present: true, value};
  }
  if (Object.hasOwn(partition, camelField)) {
    const value = partition[camelField];
    return value === undefined ? {present: false, value: undefined} : {present: true, value};
  }
  const keyRange = partition.keyRange;
  if (isPlainObjectRecord(keyRange) && Object.hasOwn(keyRange, rangeField)) {
    const value = keyRange[rangeField];
    return value === undefined ? {present: false, value: undefined} : {present: true, value};
  }
  return {present: false, value: undefined};
}

function parseExplicitKeyType(record) {
  const field = readAliasedField(
    record, PARTITION_FIELD.KEY_TYPE, PARTITION_FIELD.KEY_TYPE_CAMEL,
  );
  if (!field.declared || field.value === null || field.value === undefined) {
    return {ok: true, keyType: null};
  }
  const normalized = normalizePartitionBoundaryKeyType(field.value);
  if (!normalized) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
      detail: DETAIL_MSG.INVALID_KEY_TYPE,
    };
  }
  return {ok: true, keyType: normalized};
}

function resolveKeyTypeForPartition(partition, tableKeyType) {
  const partKeyTypeResult = parseExplicitKeyType(partition);
  if (!partKeyTypeResult.ok) return partKeyTypeResult;
  const partKeyType = partKeyTypeResult.keyType;
  if (partKeyType && tableKeyType && partKeyType !== tableKeyType) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
      detail: DETAIL_MSG.INVALID_KEY_TYPE,
    };
  }
  return {ok: true, keyType: partKeyType || tableKeyType};
}

function decodeSingleBound(rawValue, keyType) {
  if (rawValue === null) return {ok: true, value: null};
  if (!keyType) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_KEY_TYPE,
      detail: DETAIL_MSG.MISSING_BOUNDARY_KEY_TYPE,
    };
  }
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

function decodeSinglePartitionEntry(partition, tableKeyType) {
  const startBound = extractExplicitBound(
    partition,
    PARTITION_FIELD.START,
    PARTITION_FIELD.START_CAMEL,
    PARTITION_FIELD.RANGE_START,
  );
  const endBound = extractExplicitBound(
    partition,
    PARTITION_FIELD.END,
    PARTITION_FIELD.END_CAMEL,
    PARTITION_FIELD.RANGE_END,
  );
  if (!startBound.present || !endBound.present) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS,
      detail: DETAIL_MSG.MISSING_BOUNDARY_FIELDS,
    };
  }
  const keyTypeResult = resolveKeyTypeForPartition(partition, tableKeyType);
  if (!keyTypeResult.ok) return keyTypeResult;
  const startDecoded = decodeSingleBound(startBound.value, keyTypeResult.keyType);
  if (!startDecoded.ok) return startDecoded;
  const endDecoded = decodeSingleBound(endBound.value, keyTypeResult.keyType);
  if (!endDecoded.ok) return endDecoded;
  return {ok: true, start: startDecoded.value, end: endDecoded.value};
}

function decodeAllPartitionEntries(visiblePartitions, tableInfo) {
  const explicitTableKeyType = parseExplicitKeyType(tableInfo);
  if (!explicitTableKeyType.ok) return explicitTableKeyType;
  const tableKeyType = resolveDeclaredPartitionKeyType(tableInfo) || explicitTableKeyType.keyType;
  const entries = [];
  let lowerUnboundedCount = ZERO;
  let upperUnboundedCount = ZERO;
  for (const partition of visiblePartitions) {
    const entry = decodeSinglePartitionEntry(partition, tableKeyType);
    if (!entry.ok) return entry;
    if (entry.start === null) lowerUnboundedCount += ONE;
    if (entry.end === null) upperUnboundedCount += ONE;
    entries.push({start: entry.start, end: entry.end});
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

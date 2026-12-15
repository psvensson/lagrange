/**
 * Internal structural, identity, version, boundary-alias, key-type, and
 * composite-tuple validators for partition-routing-completeness.js.
 */
import {
  decodePartitionBoundaryValue,
  normalizePartitionBoundaryKeyType,
  PARTITION_BOUNDARY_KEY_TYPE,
  resolveDeclaredPartitionKeyType,
  resolveDeclaredPrimaryKeyColumns,
  resolveDeclaredTableSchema,
} from './partition-boundary-representation.js';
import {compareRoutingKeys} from './split-key-comparator.js';
import {sameSqliteIdentifier} from '../query/sqlite-identifier.js';

const ZERO = 0;
const ONE = 1;
const OBJECT_TYPE = 'object';
const STRING_TYPE = 'string';
const NUMBER_TYPE = 'number';
const BIGINT_TYPE = 'bigint';

const COMPOSITE_ELEMENT_KIND = Object.freeze({
  STRING: 'string',
  NUMBER: 'number',
  BIGINT: 'bigint',
  BUFFER: 'buffer',
  OTHER: 'other',
});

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
  KEY_RANGE: 'keyRange',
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
  CONFLICTING_PARTITION_ID: 'Conflicting partition_id and partitionId values on descriptor',
  DUPLICATE_PARTITION_ID_PREFIX: 'Duplicate partition_id in partition map: ',
  INVALID_PARTITION_COUNT: 'Declared table partition_count must be a positive integer',
  CONFLICTING_PARTITION_COUNT: 'Conflicting partition_count and partitionCount values on tableInfo',
  INVALID_TABLE_IDENTITY: 'Table identity fields must be non-empty strings when declared',
  CONFLICTING_TABLE_IDENTITY: 'Conflicting snake_case and camelCase table identity fields',
  TABLE_INFO_MISMATCH: 'tableInfo identity does not match expected table name',
  PARTITION_TABLE_MISMATCH: 'Partition table identity does not match expected table',
  MIXED_PARTITION_TABLES: 'Partitions in map declare conflicting table identities',
  INVALID_ACTIVE_VERSION: 'Declared active_partition_version must be a positive integer',
  CONFLICTING_ACTIVE_VERSION: 'Conflicting active_partition_version and activePartitionVersion',
  INVALID_PARTITION_VERSION: 'Partition version must be a positive integer',
  CONFLICTING_PARTITION_VERSION: 'Conflicting partition_version and partitionVersion on descriptor',
  STALE_PARTITION_VERSION: 'Partition version does not match table active_partition_version',
  MIXED_PARTITION_VERSIONS: 'Partitions in map span multiple or mixed partition generations',
  MISSING_BOUNDARY_FIELDS: 'Partition descriptor must explicitly declare start and end boundaries',
  CONFLICTING_BOUNDARY_FIELDS: 'Partition descriptor declares conflicting boundary aliases/keyRange',
  MISSING_BOUNDARY_KEY_TYPE: 'Finite partition boundary requires a valid declared partition key type',
  INVALID_KEY_TYPE: 'Declared partition key type is invalid or mismatched',
  CONFLICTING_KEY_TYPE: 'Conflicting partition_key_type and partitionKeyType declarations',
  MIXED_SIBLING_KEY_TYPES: 'Partitions in map declare conflicting partition key types',
  COMPOSITE_ARITY_MISMATCH: 'Composite partition boundary tuple arity is invalid or inconsistent',
  COMPOSITE_ELEMENT_TYPE_MISMATCH: 'Composite partition boundary element type is invalid or mixed',
});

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
    return {declared: false, conflict: false, value: undefined};
  }
  const hasSnake = Object.hasOwn(record, snakeField) && record[snakeField] !== undefined;
  const hasCamel = Object.hasOwn(record, camelField) && record[camelField] !== undefined;
  if (hasSnake && hasCamel) {
    const snakeVal = record[snakeField];
    const camelVal = record[camelField];
    return {declared: true, conflict: !Object.is(snakeVal, camelVal), value: snakeVal};
  }
  if (hasSnake) return {declared: true, conflict: false, value: record[snakeField]};
  if (hasCamel) return {declared: true, conflict: false, value: record[camelField]};
  return {declared: false, conflict: false, value: undefined};
}

function extractExpectedTableName(options) {
  if (isNonEmptyString(options)) return options;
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
  let verdict;
  if (field.conflict) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_COUNT,
      detail: DETAIL_MSG.CONFLICTING_PARTITION_COUNT,
    };
  } else if (!field.declared || field.value === null) {
    verdict = {ok: true, expectedCount: null};
  } else if (!isPositiveInteger(field.value)) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_COUNT,
      detail: DETAIL_MSG.INVALID_PARTITION_COUNT,
    };
  } else {
    verdict = {ok: true, expectedCount: field.value};
  }
  return verdict;
}

function validatePartitionIdField(idField, seenIds) {
  let verdict;
  if (idField.conflict) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_DESCRIPTOR,
      detail: DETAIL_MSG.CONFLICTING_PARTITION_ID,
    };
  } else if (!isNonEmptyString(idField.value)) {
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
  return verdict;
}

function validatePartitionDescriptorsAndIds(visiblePartitions) {
  const seenIds = new Set();
  for (const partition of visiblePartitions) {
    if (!isPlainObjectRecord(partition)) {
      return {
        ok: false,
        reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_DESCRIPTOR,
        detail: DETAIL_MSG.NON_OBJECT_DESCRIPTOR,
      };
    }
    const idField = readAliasedField(partition, PARTITION_FIELD.ID, PARTITION_FIELD.ID_CAMEL);
    const idCheck = validatePartitionIdField(idField, seenIds);
    if (!idCheck.ok) return idCheck;
  }
  return {ok: true};
}

function buildIdentityMismatch(detail) {
  return {
    ok: false,
    reason: PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH,
    detail,
  };
}

function readOptionalIdentityField(record, snakeField, camelField) {
  const field = readAliasedField(record, snakeField, camelField);
  let verdict;
  if (field.conflict) {
    verdict = buildIdentityMismatch(DETAIL_MSG.CONFLICTING_TABLE_IDENTITY);
  } else if (!field.declared || field.value === null) {
    verdict = {ok: true, value: null};
  } else if (!isNonEmptyString(field.value)) {
    verdict = buildIdentityMismatch(DETAIL_MSG.INVALID_TABLE_IDENTITY);
  } else {
    verdict = {ok: true, value: field.value};
  }
  return verdict;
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

function matchesDirectInfoFields(partId, infoId) {
  if (infoId.tableName !== null && partId.tableName !== null &&
      partId.tableName !== infoId.tableName) {
    return false;
  }
  if (infoId.tableId !== null && partId.tableId !== null &&
      partId.tableId !== infoId.tableId) {
    return false;
  }
  return true;
}

function matchesCrossInfoFields(partId, infoId) {
  const infoNameOnly = infoId.tableName !== null && infoId.tableId === null;
  if (infoNameOnly && partId.tableName === null && partId.tableId !== null) {
    return partId.tableId === infoId.tableName;
  }
  const infoIdOnly = infoId.tableId !== null && infoId.tableName === null;
  if (infoIdOnly && partId.tableId === null && partId.tableName !== null) {
    return partId.tableName === infoId.tableId;
  }
  return true;
}

function matchesExpectedRefOnly(partId, expectedTableName) {
  if (partId.tableName !== null) {
    return partId.tableName === expectedTableName;
  }
  if (partId.tableId !== null) {
    return partId.tableId === expectedTableName;
  }
  return true;
}

function matchesExpectedIdentity(partId, infoId, expectedTableName) {
  if (!matchesDirectInfoFields(partId, infoId)) return false;
  if (!matchesCrossInfoFields(partId, infoId)) return false;
  if (expectedTableName !== null && infoId.tableName === null &&
      partId.tableName !== null && partId.tableName !== expectedTableName) {
    return false;
  }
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
  let verdict;
  if (field.conflict) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION,
      detail: DETAIL_MSG.CONFLICTING_ACTIVE_VERSION,
    };
  } else if (!field.declared || field.value === null) {
    verdict = {ok: true, activeVersion: null};
  } else if (!isPositiveInteger(field.value)) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION,
      detail: DETAIL_MSG.INVALID_ACTIVE_VERSION,
    };
  } else {
    verdict = {ok: true, activeVersion: field.value};
  }
  return verdict;
}

function validateSinglePartitionVersion(partition, activeVersion) {
  const field = readAliasedField(
    partition, PARTITION_FIELD.VERSION, PARTITION_FIELD.VERSION_CAMEL,
  );
  let verdict;
  if (field.conflict) {
    verdict = {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION,
      detail: DETAIL_MSG.CONFLICTING_PARTITION_VERSION,
    };
  } else if (!field.declared || field.value === null) {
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

function collectOwnDefinedBounds(partition, snakeField, camelField, rangeField) {
  const values = [];
  if (Object.hasOwn(partition, snakeField) && partition[snakeField] !== undefined) {
    values.push(partition[snakeField]);
  }
  if (Object.hasOwn(partition, camelField) && partition[camelField] !== undefined) {
    values.push(partition[camelField]);
  }
  if (Object.hasOwn(partition, PARTITION_FIELD.KEY_RANGE)) {
    const keyRange = partition[PARTITION_FIELD.KEY_RANGE];
    if (isPlainObjectRecord(keyRange) &&
        Object.hasOwn(keyRange, rangeField) &&
        keyRange[rangeField] !== undefined) {
      values.push(keyRange[rangeField]);
    }
  }
  return values;
}

function buildInvalidEncoding(detail) {
  return {
    ok: false,
    reason: PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
    detail,
  };
}

function parseExplicitKeyType(record) {
  const field = readAliasedField(
    record, PARTITION_FIELD.KEY_TYPE, PARTITION_FIELD.KEY_TYPE_CAMEL,
  );
  let verdict;
  if (field.conflict) {
    const snakeNorm = normalizePartitionBoundaryKeyType(record[PARTITION_FIELD.KEY_TYPE]);
    const camelNorm = normalizePartitionBoundaryKeyType(record[PARTITION_FIELD.KEY_TYPE_CAMEL]);
    verdict = (snakeNorm && camelNorm && snakeNorm === camelNorm) ?
      {ok: true, keyType: snakeNorm} :
      buildInvalidEncoding(DETAIL_MSG.CONFLICTING_KEY_TYPE);
  } else if (!field.declared || field.value === null) {
    verdict = {ok: true, keyType: null};
  } else {
    const normalized = normalizePartitionBoundaryKeyType(field.value);
    verdict = normalized ?
      {ok: true, keyType: normalized} :
      buildInvalidEncoding(DETAIL_MSG.INVALID_KEY_TYPE);
  }
  return verdict;
}

function resolveTableKeyTypeAuthority(tableInfo) {
  const explicitResult = parseExplicitKeyType(tableInfo);
  if (!explicitResult.ok) return explicitResult;
  const derivedKeyType = resolveDeclaredPartitionKeyType(tableInfo);
  if (explicitResult.keyType !== null && derivedKeyType !== null &&
      explicitResult.keyType !== derivedKeyType) {
    return buildInvalidEncoding(DETAIL_MSG.INVALID_KEY_TYPE);
  }
  return {ok: true, keyType: derivedKeyType || explicitResult.keyType};
}

function resolveKeyTypeForPartition(partition, tableKeyType) {
  const partKeyTypeResult = parseExplicitKeyType(partition);
  if (!partKeyTypeResult.ok) return partKeyTypeResult;
  const partKeyType = partKeyTypeResult.keyType;
  if (partKeyType && tableKeyType && partKeyType !== tableKeyType) {
    return buildInvalidEncoding(DETAIL_MSG.INVALID_KEY_TYPE);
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
    buildInvalidEncoding(decodeError?.message || String(decodeError));
}

function areDecodedBoundsEqual(left, right) {
  if (left === null || right === null) return left === right;
  let equal = false;
  try {
    equal = compareRoutingKeys(left, right) === ZERO;
  } catch {
    equal = false;
  }
  return equal;
}

function decodeAndVerifyBoundSources(rawValues, keyType) {
  if (rawValues.length === ZERO) {
    return {
      ok: false,
      reason: PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS,
      detail: DETAIL_MSG.MISSING_BOUNDARY_FIELDS,
    };
  }
  const hasNull = rawValues.some((v) => v === null);
  const hasNonNull = rawValues.some((v) => v !== null);
  if (hasNull && hasNonNull) {
    return buildInvalidEncoding(DETAIL_MSG.CONFLICTING_BOUNDARY_FIELDS);
  }
  const first = decodeSingleBound(rawValues[ZERO], keyType);
  if (!first.ok) return first;
  for (let i = ONE; i < rawValues.length; i += ONE) {
    const next = decodeSingleBound(rawValues[i], keyType);
    if (!next.ok) return next;
    if (!areDecodedBoundsEqual(first.value, next.value)) {
      return buildInvalidEncoding(DETAIL_MSG.CONFLICTING_BOUNDARY_FIELDS);
    }
  }
  return first;
}

function resolveCompositeSchemaSpec(tableInfo) {
  const pkCols = resolveDeclaredPrimaryKeyColumns(tableInfo);
  if (pkCols.length <= ONE) {
    return {expectedArity: null, columnTypes: null};
  }
  const schema = resolveDeclaredTableSchema(tableInfo);
  const columns = Array.isArray(schema?.columns) ? schema.columns : null;
  if (!columns) {
    return {expectedArity: pkCols.length, columnTypes: null};
  }
  const columnTypes = pkCols.map((colName) => {
    const col = columns.find(
      (c) => c && typeof c.name === STRING_TYPE && sameSqliteIdentifier(c.name, colName),
    );
    return col?.type ? normalizePartitionBoundaryKeyType(col.type) : null;
  });
  return {expectedArity: pkCols.length, columnTypes};
}

function classifyCompositeElementKind(element) {
  if (typeof element === STRING_TYPE) return COMPOSITE_ELEMENT_KIND.STRING;
  if (typeof element === NUMBER_TYPE) return COMPOSITE_ELEMENT_KIND.NUMBER;
  if (typeof element === BIGINT_TYPE) return COMPOSITE_ELEMENT_KIND.BIGINT;
  if (Buffer.isBuffer(element)) return COMPOSITE_ELEMENT_KIND.BUFFER;
  return COMPOSITE_ELEMENT_KIND.OTHER;
}

function validateCompositeElement(element, declaredColType, positionKinds, index) {
  let normalizedElement = element;
  if (declaredColType) {
    const decoded = decodeSingleBound(element, declaredColType);
    if (!decoded.ok) {
      return buildInvalidEncoding(DETAIL_MSG.COMPOSITE_ELEMENT_TYPE_MISMATCH);
    }
    normalizedElement = decoded.value;
  }
  const kind = classifyCompositeElementKind(normalizedElement);
  if (kind === COMPOSITE_ELEMENT_KIND.OTHER) {
    return buildInvalidEncoding(DETAIL_MSG.COMPOSITE_ELEMENT_TYPE_MISMATCH);
  }
  if (positionKinds[index] === undefined) {
    positionKinds[index] = kind;
  } else if (positionKinds[index] !== kind) {
    return buildInvalidEncoding(DETAIL_MSG.COMPOSITE_ELEMENT_TYPE_MISMATCH);
  }
  return {ok: true, value: normalizedElement};
}

function validateCompositeTuple(tuple, compositeState) {
  if (tuple === null) return {ok: true, value: null};
  const {expectedArity, columnTypes, positionKinds} = compositeState;
  // Leading-column prefix boundaries (1 <= len <= expectedArity) are canonical
  // outputs of resolveCompositeMedianKey (resolveLeadingKeyPrefixSplit) and
  // totally ordered by compareTuples; empty or oversized tuples fail closed.
  if (tuple.length < ONE || (expectedArity !== null && tuple.length > expectedArity)) {
    return buildInvalidEncoding(DETAIL_MSG.COMPOSITE_ARITY_MISMATCH);
  }
  const normalizedTuple = [];
  for (let i = ZERO; i < tuple.length; i += ONE) {
    const colType = columnTypes ? columnTypes[i] : null;
    const elemCheck = validateCompositeElement(tuple[i], colType, positionKinds, i);
    if (!elemCheck.ok) return elemCheck;
    normalizedTuple.push(elemCheck.value);
  }
  return {ok: true, value: normalizedTuple};
}

function decodeSinglePartitionEntry(partition, tableKeyType, siblingState, compositeState) {
  const startRaw = collectOwnDefinedBounds(
    partition, PARTITION_FIELD.START, PARTITION_FIELD.START_CAMEL, PARTITION_FIELD.RANGE_START,
  );
  const endRaw = collectOwnDefinedBounds(
    partition, PARTITION_FIELD.END, PARTITION_FIELD.END_CAMEL, PARTITION_FIELD.RANGE_END,
  );
  const keyTypeResult = resolveKeyTypeForPartition(partition, tableKeyType);
  if (!keyTypeResult.ok) return keyTypeResult;
  const effectiveKeyType = keyTypeResult.keyType;
  if (effectiveKeyType !== null) {
    if (siblingState.keyType !== null && siblingState.keyType !== effectiveKeyType) {
      return buildInvalidEncoding(DETAIL_MSG.MIXED_SIBLING_KEY_TYPES);
    }
    siblingState.keyType = effectiveKeyType;
  }
  const startDecoded = decodeAndVerifyBoundSources(startRaw, effectiveKeyType);
  if (!startDecoded.ok) return startDecoded;
  const endDecoded = decodeAndVerifyBoundSources(endRaw, effectiveKeyType);
  if (!endDecoded.ok) return endDecoded;
  if (effectiveKeyType !== PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE) {
    return {ok: true, start: startDecoded.value, end: endDecoded.value};
  }
  const checkedStart = validateCompositeTuple(startDecoded.value, compositeState);
  if (!checkedStart.ok) return checkedStart;
  const checkedEnd = validateCompositeTuple(endDecoded.value, compositeState);
  if (!checkedEnd.ok) return checkedEnd;
  return {ok: true, start: checkedStart.value, end: checkedEnd.value};
}

function decodeAllPartitionEntries(visiblePartitions, tableInfo) {
  const tableKeyTypeResult = resolveTableKeyTypeAuthority(tableInfo);
  if (!tableKeyTypeResult.ok) return tableKeyTypeResult;
  const tableKeyType = tableKeyTypeResult.keyType;
  const compositeSpec = resolveCompositeSchemaSpec(tableInfo);
  const compositeState = {
    expectedArity: compositeSpec.expectedArity,
    columnTypes: compositeSpec.columnTypes,
    positionKinds: [],
  };
  const siblingState = {keyType: null};
  const entries = [];
  let lowerUnboundedCount = ZERO;
  let upperUnboundedCount = ZERO;
  for (const partition of visiblePartitions) {
    const entry = decodeSinglePartitionEntry(
      partition, tableKeyType, siblingState, compositeState,
    );
    if (!entry.ok) return entry;
    if (entry.start === null) lowerUnboundedCount += ONE;
    if (entry.end === null) upperUnboundedCount += ONE;
    entries.push({start: entry.start, end: entry.end});
  }
  return {ok: true, entries, lowerUnboundedCount, upperUnboundedCount};
}

export {
  PARTITION_MAP_INCOMPLETE_REASON,
  decodeAllPartitionEntries,
  extractExpectedTableName,
  parseExpectedPartitionCount,
  validatePartitionDescriptorsAndIds,
  validatePartitionVersions,
  validateTableIdentity,
};

// Canonical participant read-dependency durable validationText codec and
// serializability footprint conflict predicate:
// - Public entries: attachSessionReadDependencyAccumulator,
//   recordSessionReadDependencyFootprint, widenSessionReadToPartition,
//   getSessionReadDependencySnapshot, encodeCanonicalReadDependencyRecord,
//   decodeParticipantValidationText, decodeParticipantValidationForPartition,
//   normalizeTransactionFootprint, classifyTransactionFootprintConflict,
//   doTransactionFootprintsConflict, buildPreparedEntryFromFootprintAndValidation,
//   buildStagedPreparedEntry, isEntryDisjointFromCommittedMap,
//   hasScopedCandidateFootprint, areGenerationRowsDisjointFromCandidate,
//   collectPreparedContradictions, assembleSessionOperationsText.
// - Invariants:
//   1. Every pinned validationText explicitly encodes readScope ('none',
//      'keys', 'spans', or 'partition'); omitted, malformed, unsorted,
//      duplicate, reserved, or over-budget read scopes fail closed in the decoder.
//   2. Two transactions conflict iff (W1 ∩ W2) ∨ (W1 ∩ R2) ∨ (R1 ∩ W2), where
//      read/read overlap (R1 ∩ R2) is permitted and a whole-partition read
//      ('partition') conflicts with every non-empty write (W ≠ ∅).

import {createHash} from 'node:crypto';
import {copyStrictOwnDataRecord} from '../utils/strict-own-data.js';
import {
  PARTICIPANT_READ_DEPENDENCY_SCOPE as SCOPE,
  PARTICIPANT_TRANSACTION_BYTES as BYTES,
} from './partition-participant-transaction-constants.js';
import {
  doFootprintSetsOverlap,
  isCanonicalPrefixSpanToken,
  isGenerationRowTouchedByFootprint,
  isReservedExactRowKey,
} from './partition-footprint-span.js';
import {
  EMPTY_KEYS,
  EMPTY_KEY_SET,
  FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT,
  NONE_CANONICAL_RECORD,
  NONE_READ_DEPENDENCY_SNAPSHOT,
  PARTITION_CANONICAL_RECORD,
  ParticipantReadDependencyAccumulator,
  attachSessionReadDependencyAccumulator,
  collectNormalizedKeyArray,
  getSessionReadDependencySnapshot,
  recordSessionReadDependencyFootprint,
  resolveReadDependencyBounds,
  widenSessionReadToPartition,
} from './partition-participant-read-accumulator.js';

const ZERO = 0;
const ONE = 1;
const TWO = 2;
const THREE = 3;
const FIVE = 5;
const TEXT_ENCODING = 'utf8';
const HEX_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const UNPARSABLE_JSON_VALUE = null;
const EMPTY_OPERATIONS_JSON = '[]';
const JSON_COMMA_SEPARATOR = ',';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > ZERO;
}

function sha256Hex(text) {
  return createHash(BYTES.DIGEST_ALGORITHM)
    .update(text)
    .digest(BYTES.DIGEST_ENCODING);
}

function generationDigestOf(generation) {
  return sha256Hex(`${BYTES.GENERATION_DIGEST_PREFIX}${generation}`);
}

function parsedJsonOf(text) {
  if (typeof text !== 'string') return UNPARSABLE_JSON_VALUE;
  try {
    return JSON.parse(text);
  } catch {
    return UNPARSABLE_JSON_VALUE;
  }
}

function measureSortedTokens(tokens, isValidToken, maxBytes, initialBytes = ZERO) {
  if (!Array.isArray(tokens) || tokens.length === ZERO) return null;
  let byteCount = initialBytes;
  for (let i = ZERO; i < tokens.length; i += ONE) {
    const token = tokens[i];
    if (!isValidToken(token) || (i > ZERO && !(tokens[i - ONE] < token))) return null;
    byteCount += Buffer.byteLength(token, TEXT_ENCODING);
    if (byteCount > maxBytes) return null;
  }
  return byteCount;
}

function isValidExactReadKey(key) {
  return !isReservedExactRowKey(key);
}

function validateAndMeasureSortedReadKeys(keys, maxKeys, maxBytes) {
  if (!Array.isArray(keys) || keys.length === ZERO || keys.length > maxKeys) return null;
  const byteCount = measureSortedTokens(keys, isValidExactReadKey, maxBytes);
  if (byteCount === null) return null;
  const frozenKeys = Object.freeze([...keys]);
  return Object.freeze({
    readScope: SCOPE.KEYS,
    readKeys: frozenKeys,
    readKeysSet: new Set(frozenKeys),
    readPrefixSpans: EMPTY_KEYS,
    readPrefixSpansSet: EMPTY_KEY_SET,
    keyCount: frozenKeys.length,
    spanCount: ZERO,
    byteCount,
    hasUnscopedRead: false,
    canonicalRecord: Object.freeze({readScope: SCOPE.KEYS, readKeys: frozenKeys}),
  });
}

function buildReadSpansSnapshot(hasKeys, rawKeys, rawSpans, totalBytes) {
  const frozenKeys = hasKeys ? Object.freeze([...rawKeys]) : EMPTY_KEYS;
  const frozenSpans = Object.freeze([...rawSpans]);
  const canonicalRecord = hasKeys ?
    Object.freeze({readScope: SCOPE.SPANS, readKeys: frozenKeys, readPrefixSpans: frozenSpans}) :
    Object.freeze({readScope: SCOPE.SPANS, readPrefixSpans: frozenSpans});
  return Object.freeze({
    readScope: SCOPE.SPANS,
    readKeys: frozenKeys,
    readKeysSet: hasKeys ? new Set(frozenKeys) : EMPTY_KEY_SET,
    readPrefixSpans: frozenSpans,
    readPrefixSpansSet: new Set(frozenSpans),
    keyCount: frozenKeys.length,
    spanCount: frozenSpans.length,
    byteCount: totalBytes,
    hasUnscopedRead: false,
    canonicalRecord,
  });
}

function validateAndMeasureSortedReadSpans(rawKeys, rawSpans, maxKeys, maxBytes) {
  if (!Array.isArray(rawSpans) || rawSpans.length === ZERO) return null;
  const hasKeys = rawKeys !== undefined;
  const keyCount = hasKeys && Array.isArray(rawKeys) ? rawKeys.length : ZERO;
  if ((hasKeys && keyCount === ZERO) || keyCount + rawSpans.length > maxKeys) return null;
  const afterKeysBytes = hasKeys ?
    measureSortedTokens(rawKeys, isValidExactReadKey, maxBytes) : ZERO;
  if (afterKeysBytes === null) return null;
  const totalBytes = measureSortedTokens(
    rawSpans, isCanonicalPrefixSpanToken, maxBytes, afterKeysBytes,
  );
  if (totalBytes === null) return null;
  return buildReadSpansSnapshot(hasKeys, rawKeys, rawSpans, totalBytes);
}

const READ_KEYS_FIELD = 'readKeys';

function decodeScopedSpansRecord(record, fieldCount, maxKeys, maxBytes) {
  const validTwoField = fieldCount === TWO && !Object.hasOwn(record, READ_KEYS_FIELD);
  const validThreeField = fieldCount === THREE && Object.hasOwn(record, READ_KEYS_FIELD);
  if (!validTwoField && !validThreeField) return null;
  return validateAndMeasureSortedReadSpans(
    validThreeField ? record.readKeys : undefined,
    record.readPrefixSpans,
    maxKeys,
    maxBytes,
  );
}

function decodeCanonicalReadDependencyRecord(rawRecord, options = {}) {
  const record = copyStrictOwnDataRecord(rawRecord);
  if (record === null) return null;
  const fieldCount = Object.keys(record).length;
  if (record.readScope === SCOPE.NONE) {
    return fieldCount === ONE ? NONE_READ_DEPENDENCY_SNAPSHOT : null;
  }
  if (record.readScope === SCOPE.PARTITION) {
    return fieldCount === ONE ? FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT : null;
  }
  const {maxKeys, maxBytes} = resolveReadDependencyBounds(options);
  if (record.readScope === SCOPE.KEYS && fieldCount === TWO) {
    return validateAndMeasureSortedReadKeys(record.readKeys, maxKeys, maxBytes);
  }
  if (record.readScope === SCOPE.SPANS) {
    return decodeScopedSpansRecord(record, fieldCount, maxKeys, maxBytes);
  }
  return null;
}

function hasNoProvidedReadKeys(rawKeys) {
  if (rawKeys === undefined || rawKeys === null) return true;
  if (rawKeys instanceof Set) return rawKeys.size === ZERO;
  return Array.isArray(rawKeys) && rawKeys.length === ZERO;
}

function encodeScopedReadKeysRecord(rawKeys, options) {
  const list = collectNormalizedKeyArray(rawKeys);
  if (list === null || list.length === ZERO || !list.every(isValidExactReadKey)) return null;
  const uniqueSorted = [...new Set(list)].sort();
  const {maxKeys, maxBytes} = resolveReadDependencyBounds(options);
  return validateAndMeasureSortedReadKeys(uniqueSorted, maxKeys, maxBytes)?.canonicalRecord ??
    null;
}

function encodeScopedReadSpansRecord(rawKeys, rawSpans, options) {
  const spanList = collectNormalizedKeyArray(rawSpans);
  if (spanList === null || spanList.length === ZERO ||
      !spanList.every(isCanonicalPrefixSpanToken)) {
    return null;
  }
  const uniqueSpans = [...new Set(spanList)].sort();
  let uniqueKeys;
  if (!hasNoProvidedReadKeys(rawKeys)) {
    const keyList = collectNormalizedKeyArray(rawKeys);
    if (keyList === null || !keyList.every(isValidExactReadKey)) return null;
    uniqueKeys = [...new Set(keyList)].sort();
  }
  const {maxKeys, maxBytes} = resolveReadDependencyBounds(options);
  return validateAndMeasureSortedReadSpans(uniqueKeys, uniqueSpans, maxKeys, maxBytes)
    ?.canonicalRecord ?? null;
}

function encodeUnscopedReadRecord(readScope, rawKeys, rawSpans) {
  if (!hasNoProvidedReadKeys(rawKeys) || !hasNoProvidedReadKeys(rawSpans)) return null;
  return readScope === SCOPE.NONE ? NONE_CANONICAL_RECORD : PARTITION_CANONICAL_RECORD;
}

function encodeCanonicalReadDependencyRecord(readDependencies, options = {}) {
  if (readDependencies === undefined) return NONE_CANONICAL_RECORD;
  if (readDependencies instanceof ParticipantReadDependencyAccumulator) {
    return readDependencies.snapshot().canonicalRecord;
  }
  const record = copyStrictOwnDataRecord(readDependencies);
  if (record === null) return null;
  const rawKeys = record.readKeys ?? record.readRowKeys;
  const rawSpans = record.readPrefixSpans ?? record.readPrefixSpansSet;
  if (record.readScope === SCOPE.NONE || record.readScope === SCOPE.PARTITION) {
    return encodeUnscopedReadRecord(record.readScope, rawKeys, rawSpans);
  }
  if (record.readScope === SCOPE.KEYS) {
    return hasNoProvidedReadKeys(rawSpans) ? encodeScopedReadKeysRecord(rawKeys, options) : null;
  }
  if (record.readScope === SCOPE.SPANS) {
    return encodeScopedReadSpansRecord(rawKeys, rawSpans, options);
  }
  return null;
}

function isValidValidationTupleHeader(scope, partitionId, generationDigest, originIndex) {
  return scope === BYTES.VALIDATION_SCOPE &&
    isNonEmptyString(partitionId) &&
    typeof generationDigest === 'string' &&
    HEX_DIGEST_PATTERN.test(generationDigest) &&
    Number.isSafeInteger(originIndex);
}

function decodeParticipantValidationText(validationText, options = {}) {
  const parsed = parsedJsonOf(validationText);
  if (!Array.isArray(parsed) || parsed.length !== ONE ||
      !Array.isArray(parsed[ZERO]) || parsed[ZERO].length !== FIVE) {
    return null;
  }
  const [scope, partitionId, generationDigest, originIndex, rawReadDep] = parsed[ZERO];
  if (!isValidValidationTupleHeader(scope, partitionId, generationDigest, originIndex)) {
    return null;
  }
  const readDependencies = decodeCanonicalReadDependencyRecord(rawReadDep, options);
  if (readDependencies === null) return null;
  const canonicalText = JSON.stringify([
    [scope, partitionId, generationDigest, originIndex, readDependencies.canonicalRecord],
  ]);
  if (canonicalText !== validationText) return null;
  return Object.freeze({
    scope,
    partitionId,
    generationDigest,
    originIndex,
    readScope: readDependencies.readScope,
    readKeys: readDependencies.readKeys,
    readKeysSet: readDependencies.readKeysSet,
    readPrefixSpans: readDependencies.readPrefixSpans,
    readPrefixSpansSet: readDependencies.readPrefixSpansSet,
    hasUnscopedRead: readDependencies.hasUnscopedRead,
    readDependencies,
    validationText: canonicalText,
  });
}

function resolveValidationRecordBaseGeneration(
  decodedRecord,
  currentGeneration,
  partitionId,
  originIndex,
) {
  if (!decodedRecord ||
      decodedRecord.partitionId !== partitionId ||
      decodedRecord.originIndex !== originIndex ||
      !Number.isSafeInteger(currentGeneration) ||
      currentGeneration < ZERO) {
    return null;
  }
  for (let gen = currentGeneration; gen >= ZERO; gen -= ONE) {
    if (decodedRecord.generationDigest === generationDigestOf(gen)) {
      return Object.freeze({...decodedRecord, baseGeneration: gen});
    }
  }
  return null;
}

function toKeySet(keys) {
  if (keys instanceof Set) return keys;
  if (Array.isArray(keys)) return new Set(keys);
  return EMPTY_KEY_SET;
}

const PARTITION_READ_HALF = Object.freeze({
  readScope: SCOPE.PARTITION,
  readKeys: EMPTY_KEY_SET,
  readPrefixSpans: EMPTY_KEY_SET,
  hasUnscopedRead: true,
});
const NONE_READ_HALF = Object.freeze({
  readScope: SCOPE.NONE,
  readKeys: EMPTY_KEY_SET,
  readPrefixSpans: EMPTY_KEY_SET,
  hasUnscopedRead: false,
});

function buildScopedReadHalf(readScope, readKeys, readPrefixSpans) {
  if (readScope === SCOPE.SPANS) {
    return readPrefixSpans.size > ZERO ?
      {readScope: SCOPE.SPANS, readKeys, readPrefixSpans, hasUnscopedRead: false} :
      PARTITION_READ_HALF;
  }
  return readKeys.size > ZERO ?
    {readScope: SCOPE.KEYS, readKeys, readPrefixSpans: EMPTY_KEY_SET, hasUnscopedRead: false} :
    PARTITION_READ_HALF;
}

function buildUndefinedScopeReadHalf(readKeys, readPrefixSpans) {
  if (readPrefixSpans.size > ZERO) {
    return {readScope: SCOPE.SPANS, readKeys, readPrefixSpans, hasUnscopedRead: false};
  }
  return readKeys.size > ZERO ?
    {readScope: SCOPE.KEYS, readKeys, readPrefixSpans: EMPTY_KEY_SET, hasUnscopedRead: false} :
    NONE_READ_HALF;
}

function resolveReadHalfByScope(readScope, readKeys, readPrefixSpans) {
  if (readScope === SCOPE.NONE) {
    return readKeys.size === ZERO && readPrefixSpans.size === ZERO ?
      NONE_READ_HALF : PARTITION_READ_HALF;
  }
  if (readScope === SCOPE.KEYS || readScope === SCOPE.SPANS) {
    return buildScopedReadHalf(readScope, readKeys, readPrefixSpans);
  }
  if (readScope === undefined) return buildUndefinedScopeReadHalf(readKeys, readPrefixSpans);
  return PARTITION_READ_HALF;
}

function unwrapNestedReadSource(source) {
  return source.readDependencies && typeof source.readDependencies === 'object' ?
    source.readDependencies : source;
}

function resolveReadHalf(source) {
  if (!source || typeof source !== 'object') return PARTITION_READ_HALF;
  const nested = unwrapNestedReadSource(source);
  if (nested instanceof ParticipantReadDependencyAccumulator) {
    if (nested.readScope === SCOPE.NONE) return NONE_READ_HALF;
    if (nested.readScope === SCOPE.PARTITION) return PARTITION_READ_HALF;
    const snap = nested.getSnapshot();
    return buildScopedReadHalf(snap.readScope, snap.readKeysSet, snap.readPrefixSpansSet);
  }
  if (nested.hasUnscopedRead === true || nested.readScope === SCOPE.PARTITION) {
    return PARTITION_READ_HALF;
  }
  const readKeys = toKeySet(nested.readKeysSet ?? nested.readKeys ?? nested.readRowKeys);
  const readPrefixSpans = toKeySet(nested.readPrefixSpansSet ?? nested.readPrefixSpans);
  return resolveReadHalfByScope(nested.readScope, readKeys, readPrefixSpans);
}

function isFootprintLikeObject(value) {
  return Boolean(value) && typeof value === 'object' &&
    !(value instanceof Set) && !Array.isArray(value);
}

function normalizeTransactionFootprint(
  rowKeysOrFootprint,
  hasUnscopedWrite = false,
  readDependencies = null,
) {
  if (isFootprintLikeObject(rowKeysOrFootprint)) {
    const rowKeys = toKeySet(rowKeysOrFootprint.rowKeys ?? rowKeysOrFootprint.touchedRowKeys);
    const prefixSpans = toKeySet(
      rowKeysOrFootprint.prefixSpans ?? rowKeysOrFootprint.touchedPrefixSpans,
    );
    const unscopedWrite = Boolean(rowKeysOrFootprint.hasUnscopedWrite || hasUnscopedWrite);
    const readHalf = resolveReadHalf(readDependencies ?? rowKeysOrFootprint);
    return {
      rowKeys,
      prefixSpans,
      hasUnscopedWrite: unscopedWrite,
      hasWrite: unscopedWrite || rowKeys.size > ZERO || prefixSpans.size > ZERO,
      ...readHalf,
    };
  }
  const rowKeys = toKeySet(rowKeysOrFootprint);
  const unscopedWrite = Boolean(hasUnscopedWrite);
  const readHalf = readDependencies === null ?
    NONE_READ_HALF : resolveReadHalf(readDependencies);
  return {
    rowKeys,
    prefixSpans: EMPTY_KEY_SET,
    hasUnscopedWrite: unscopedWrite,
    hasWrite: unscopedWrite || rowKeys.size > ZERO,
    ...readHalf,
  };
}

function doesWriteOverlapWrite(first, second) {
  if (!first.hasWrite || !second.hasWrite) return false;
  if (first.hasUnscopedWrite) return true;
  if (second.hasUnscopedWrite) return true;
  return doFootprintSetsOverlap(first, second);
}

function doesWriteOverlapRead(writer, reader) {
  if (!writer.hasWrite || reader.readScope === SCOPE.NONE) return false;
  if (reader.readScope === SCOPE.PARTITION || writer.hasUnscopedWrite) return true;
  return doFootprintSetsOverlap(writer, {
    rowKeys: reader.readKeys,
    prefixSpans: reader.readPrefixSpans,
  });
}

const NO_FOOTPRINT_CONFLICT = Object.freeze({conflict: false, readWriteConflict: false});
const WRITE_ONLY_FOOTPRINT_CONFLICT = Object.freeze({conflict: true, readWriteConflict: false});
const READ_WRITE_FOOTPRINT_CONFLICT = Object.freeze({conflict: true, readWriteConflict: true});

function classifyTransactionFootprintConflict(existingEntry, candidateFootprint) {
  if (!existingEntry || !candidateFootprint) return WRITE_ONLY_FOOTPRINT_CONFLICT;
  const normalizedExisting = normalizeTransactionFootprint(existingEntry);
  const normalizedCandidate = normalizeTransactionFootprint(candidateFootprint);
  if (doesWriteOverlapRead(normalizedExisting, normalizedCandidate) ||
      doesWriteOverlapRead(normalizedCandidate, normalizedExisting)) {
    return READ_WRITE_FOOTPRINT_CONFLICT;
  }
  return doesWriteOverlapWrite(normalizedExisting, normalizedCandidate) ?
    WRITE_ONLY_FOOTPRINT_CONFLICT : NO_FOOTPRINT_CONFLICT;
}

function doTransactionFootprintsConflict(first, second) {
  return classifyTransactionFootprintConflict(first, second).conflict;
}

function decodeParticipantValidationForPartition({
  validationText,
  currentGeneration,
  partitionId,
  originIndex,
}) {
  if (typeof validationText !== 'string' || originIndex === null || originIndex === undefined) {
    return null;
  }
  const decoded = decodeParticipantValidationText(validationText);
  if (decoded === null) return null;
  return resolveValidationRecordBaseGeneration(
    decoded, currentGeneration, partitionId, originIndex);
}

function buildPreparedEntryFromFootprintAndValidation({
  opsFootprint,
  decodedValidation,
  baseGen,
  prepareGen,
}) {
  const readDeps = decodedValidation === null ?
    FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT : decodedValidation.readDependencies;
  return {
    rowKeys: new Set(opsFootprint.rowKeys),
    prefixSpans: new Set(opsFootprint.prefixSpans ?? []),
    hasUnscopedWrite: Boolean(opsFootprint.hasUnscopedWrite) || decodedValidation === null,
    readScope: readDeps.readScope,
    readKeys: new Set(readDeps.readKeys),
    readPrefixSpans: new Set(readDeps.readPrefixSpans ?? []),
    hasUnscopedRead: Boolean(readDeps.hasUnscopedRead),
    generationBase: baseGen,
    validatedThroughGeneration: prepareGen,
  };
}

function resolvePreparedEntryReadDependencies({existing, validationText, readDeps, session}) {
  if (readDeps !== null && readDeps !== undefined) {
    return normalizeTransactionFootprint(null, false, readDeps);
  }
  if (typeof validationText === 'string') {
    const decoded = decodeParticipantValidationText(validationText);
    return decoded === null ? FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT : decoded.readDependencies;
  }
  if (existing?.readScope) return existing;
  return session ? getSessionReadDependencySnapshot(session) : NONE_READ_DEPENDENCY_SNAPSHOT;
}

function buildStagedPreparedEntry({
  touchedFootprint,
  hasUnscopedWrite,
  baseGen,
  currentGen,
  existing,
  validationText,
  readDeps,
  session,
}) {
  const validatedThrough = Math.max(existing?.validatedThroughGeneration ?? baseGen, currentGen);
  const resolvedRead = resolvePreparedEntryReadDependencies({
    existing, validationText, readDeps, session});
  return {
    rowKeys: new Set(touchedFootprint.rowKeys),
    prefixSpans: new Set(touchedFootprint.prefixSpans),
    hasUnscopedWrite: Boolean(hasUnscopedWrite),
    readScope: resolvedRead.readScope,
    readKeys: new Set(resolvedRead.readKeys ?? []),
    readPrefixSpans: new Set(resolvedRead.readPrefixSpans ?? []),
    hasUnscopedRead: Boolean(resolvedRead.hasUnscopedRead),
    generationBase: baseGen,
    validatedThroughGeneration: validatedThrough,
  };
}

function hasScopedCandidateFootprint(operationsFootprint, decodedValidation) {
  return Boolean(operationsFootprint?.scoped) &&
    !operationsFootprint.hasUnscopedWrite &&
    Boolean(decodedValidation) &&
    !decodedValidation.hasUnscopedRead;
}

function areGenerationRowsDisjointFromCandidate(rows, baseGen, candidateFootprint) {
  for (let idx = ZERO; idx < rows.length; idx += ONE) {
    if (isGenerationRowTouchedByFootprint(rows[idx], baseGen + idx + ONE, candidateFootprint)) {
      return false;
    }
  }
  return true;
}

function collectPreparedContradictions(footprints) {
  const contradictoryIds = new Set();
  const contradictions = [];
  for (let i = ZERO; i < footprints.length; i += ONE) {
    for (let j = i + ONE; j < footprints.length; j += ONE) {
      if (doTransactionFootprintsConflict(footprints[i].fp, footprints[j].fp)) {
        contradictoryIds.add(footprints[i].participantId);
        contradictoryIds.add(footprints[j].participantId);
        contradictions.push(Object.freeze({
          leftParticipantId: footprints[i].participantId,
          rightParticipantId: footprints[j].participantId,
        }));
      }
    }
  }
  return Object.freeze({
    healthy: contradictions.length === ZERO,
    preparedCount: footprints.length,
    contradictoryParticipantIds: Object.freeze([...contradictoryIds]),
    contradictions: Object.freeze(contradictions),
  });
}

function assembleSessionOperationsText(session) {
  const operations = session?.operations ?? [];
  if (operations.length === ZERO) return EMPTY_OPERATIONS_JSON;
  const encoded = session?.encodedOperations;
  if (Array.isArray(encoded) && encoded.length === operations.length) {
    const assembled = `[${encoded.join(JSON_COMMA_SEPARATOR)}]`;
    if (Buffer.byteLength(assembled, TEXT_ENCODING) === session.bytes) {
      return assembled;
    }
  }
  return JSON.stringify(operations);
}

export {
  FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT,
  areGenerationRowsDisjointFromCandidate,
  assembleSessionOperationsText,
  attachSessionReadDependencyAccumulator,
  buildPreparedEntryFromFootprintAndValidation,
  buildStagedPreparedEntry,
  classifyTransactionFootprintConflict,
  collectPreparedContradictions,
  decodeParticipantValidationForPartition,
  decodeParticipantValidationText,
  doTransactionFootprintsConflict,
  encodeCanonicalReadDependencyRecord,
  getSessionReadDependencySnapshot,
  hasScopedCandidateFootprint,
  normalizeTransactionFootprint,
  recordSessionReadDependencyFootprint,
  widenSessionReadToPartition,
};

// Canonical PK-prefix span token codec, serializability overlap algebra, and
// single-cutover v2 _partition_write_generation_history.row_keys_text codec.
// Owned by src/partition/. Every participant session, waiter, read-dependency
// validation, generation history, and locking-read write-check consumer shares
// this single owner (R01, R08, R11; zero legacy raw-array fallback).

import {copyStrictOwnDataRecord} from '../utils/strict-own-data.js';

const ZERO = 0;
const ONE = 1;
const THREE = 3;
const OBJECT_TYPE = 'object';
const STRING_TYPE = 'string';
const PREFIX_SPAN_TOKEN_PREFIX = 'prefix:';
const UNSCOPED_CONFLICT_SENTINEL = '*';
const UNIQUE_TUPLE_KEY_PREFIX = '__uq__:';
const JSON_ARRAY_OPEN = '[';
const GENERATION_HISTORY_FORMAT_VERSION = 2;
const GENERATION_HISTORY_FIELD_V = 'v';
const GENERATION_HISTORY_FIELD_KEYS = 'keys';
const GENERATION_HISTORY_FIELD_SPANS = 'spans';
const PARTITION_READ_SCOPE = 'partition';
const UNSCOPED_GENERATION_HISTORY_TEXT = JSON.stringify({
  [GENERATION_HISTORY_FIELD_V]: GENERATION_HISTORY_FORMAT_VERSION,
  [GENERATION_HISTORY_FIELD_KEYS]: [],
  [GENERATION_HISTORY_FIELD_SPANS]: [],
});
const UNSCOPED_ENCODED_HISTORY = Object.freeze({
  scoped: ZERO,
  rowKeysText: UNSCOPED_GENERATION_HISTORY_TEXT,
});

function isNonEmptyString(value) {
  return typeof value === STRING_TYPE && value.length > ZERO;
}

function isReservedExactRowKey(value) {
  return !isNonEmptyString(value) ||
    value === UNSCOPED_CONFLICT_SENTINEL ||
    value.startsWith(PREFIX_SPAN_TOKEN_PREFIX);
}

function isStringArray(value) {
  if (!Array.isArray(value) || value.length === ZERO) return false;
  for (let i = ZERO; i < value.length; i += ONE) {
    if (typeof value[i] !== STRING_TYPE) return false;
  }
  return true;
}

const UNPARSABLE_JSON_VALUE = Symbol('unparsable-json');

function parseJsonStrict(text) {
  if (typeof text !== STRING_TYPE) return UNPARSABLE_JSON_VALUE;
  try {
    return JSON.parse(text);
  } catch {
    return UNPARSABLE_JSON_VALUE;
  }
}

function encodeCanonicalPrefixSpan(parts) {
  if (!isStringArray(parts)) return '';
  return `${PREFIX_SPAN_TOKEN_PREFIX}${JSON.stringify(parts)}`;
}

function decodeCanonicalPrefixSpan(token) {
  if (typeof token !== STRING_TYPE || !token.startsWith(PREFIX_SPAN_TOKEN_PREFIX)) {
    return null;
  }
  const parsed = parseJsonStrict(token.slice(PREFIX_SPAN_TOKEN_PREFIX.length));
  if (parsed === UNPARSABLE_JSON_VALUE || !isStringArray(parsed)) return null;
  if (`${PREFIX_SPAN_TOKEN_PREFIX}${JSON.stringify(parsed)}` !== token) return null;
  return Object.freeze(parsed);
}

function isCanonicalPrefixSpanToken(token) {
  return decodeCanonicalPrefixSpan(token) !== null;
}

function decodeExactKeyParts(exactKey) {
  if (isReservedExactRowKey(exactKey)) return null;
  if (!exactKey.startsWith(JSON_ARRAY_OPEN)) {
    return {isUniqueKey: false, parts: [exactKey]};
  }
  const parsed = parseJsonStrict(exactKey);
  if (parsed === UNPARSABLE_JSON_VALUE || !isStringArray(parsed)) return null;
  return {
    isUniqueKey: parsed[ZERO].startsWith(UNIQUE_TUPLE_KEY_PREFIX),
    parts: parsed,
  };
}

function partsSharePrefix(leftParts, rightParts) {
  const minLen = Math.min(leftParts.length, rightParts.length);
  for (let i = ZERO; i < minLen; i += ONE) {
    if (leftParts[i] !== rightParts[i]) return false;
  }
  return true;
}

function isPartsPrefixOf(shorterParts, longerParts) {
  if (longerParts.length < shorterParts.length) return false;
  for (let i = ZERO; i < shorterParts.length; i += ONE) {
    if (longerParts[i] !== shorterParts[i]) return false;
  }
  return true;
}

function doPrefixSpansOverlap(leftToken, rightToken) {
  const leftParts = decodeCanonicalPrefixSpan(leftToken);
  const rightParts = decodeCanonicalPrefixSpan(rightToken);
  if (leftParts === null || rightParts === null) return true;
  return partsSharePrefix(leftParts, rightParts);
}

function doExactKeyAndSpanOverlap(exactKey, spanToken) {
  const spanParts = decodeCanonicalPrefixSpan(spanToken);
  const decodedKey = decodeExactKeyParts(exactKey);
  if (spanParts === null || decodedKey === null) return true;
  if (decodedKey.isUniqueKey) return false;
  return isPartsPrefixOf(spanParts, decodedKey.parts);
}

function footprintTokensOverlap(leftToken, rightToken) {
  if (!isNonEmptyString(leftToken) || !isNonEmptyString(rightToken) ||
      leftToken === UNSCOPED_CONFLICT_SENTINEL ||
      rightToken === UNSCOPED_CONFLICT_SENTINEL) {
    return true;
  }
  const leftIsSpan = leftToken.startsWith(PREFIX_SPAN_TOKEN_PREFIX);
  const rightIsSpan = rightToken.startsWith(PREFIX_SPAN_TOKEN_PREFIX);
  if (!leftIsSpan && !rightIsSpan) return leftToken === rightToken;
  if (leftIsSpan && rightIsSpan) return doPrefixSpansOverlap(leftToken, rightToken);
  return leftIsSpan ?
    doExactKeyAndSpanOverlap(rightToken, leftToken) :
    doExactKeyAndSpanOverlap(leftToken, rightToken);
}

function tokenCountOf(collection) {
  if (collection instanceof Set) return collection.size;
  return Array.isArray(collection) ? collection.length : ZERO;
}

function collectionHasExactKey(collection, key) {
  if (collection instanceof Set) return collection.has(key);
  return Array.isArray(collection) ? collection.includes(key) : false;
}

function exactKeysOverlapSpans(exactKeys, spans) {
  if (tokenCountOf(exactKeys) === ZERO || tokenCountOf(spans) === ZERO) return false;
  for (const exactKey of exactKeys) {
    for (const span of spans) {
      if (doExactKeyAndSpanOverlap(exactKey, span)) return true;
    }
  }
  return false;
}

function spanCollectionsOverlap(leftSpans, rightSpans) {
  if (tokenCountOf(leftSpans) === ZERO || tokenCountOf(rightSpans) === ZERO) return false;
  for (const leftSpan of leftSpans) {
    for (const rightSpan of rightSpans) {
      if (doPrefixSpansOverlap(leftSpan, rightSpan)) return true;
    }
  }
  return false;
}

function exactKeyCollectionsOverlap(leftKeys, rightKeys) {
  const leftCount = tokenCountOf(leftKeys);
  const rightCount = tokenCountOf(rightKeys);
  if (leftCount === ZERO || rightCount === ZERO) return false;
  const rightSet = rightKeys instanceof Set ? rightKeys : new Set(rightKeys);
  for (const key of leftKeys) {
    if (rightSet.has(key)) return true;
  }
  return false;
}

function doFootprintSetsOverlap(left, right) {
  if (!left || !right) return false;
  return exactKeyCollectionsOverlap(left.rowKeys, right.rowKeys) ||
    exactKeysOverlapSpans(left.rowKeys, right.prefixSpans) ||
    exactKeysOverlapSpans(right.rowKeys, left.prefixSpans) ||
    spanCollectionsOverlap(left.prefixSpans, right.prefixSpans);
}

function doesTokenOverlapFootprint(token, footprint) {
  if (!footprint || footprint.hasUnscopedWrite === true) return true;
  const rowKeys = footprint.rowKeys;
  const prefixSpans = footprint.prefixSpans;
  if (!isNonEmptyString(token) || token === UNSCOPED_CONFLICT_SENTINEL) {
    return tokenCountOf(rowKeys) > ZERO || tokenCountOf(prefixSpans) > ZERO;
  }
  if (token.startsWith(PREFIX_SPAN_TOKEN_PREFIX)) {
    return exactKeysOverlapSpans(rowKeys, [token]) ||
      spanCollectionsOverlap([token], prefixSpans);
  }
  if (collectionHasExactKey(rowKeys, token)) return true;
  return exactKeysOverlapSpans([token], prefixSpans);
}

function isSubsumedByShorterSpan(candidateParts, keptPartsList) {
  for (let i = ZERO; i < keptPartsList.length; i += ONE) {
    if (isPartsPrefixOf(keptPartsList[i], candidateParts)) return true;
  }
  return false;
}

function normalizePrefixSpanTokens(tokens) {
  if (!Array.isArray(tokens)) return null;
  const decoded = [];
  for (let i = ZERO; i < tokens.length; i += ONE) {
    const parts = decodeCanonicalPrefixSpan(tokens[i]);
    if (parts === null) return null;
    decoded.push({token: tokens[i], parts});
  }
  decoded.sort((a, b) => a.parts.length - b.parts.length || (a.token < b.token ? -ONE : ONE));
  const keptParts = [];
  const keptTokens = [];
  const seen = new Set();
  for (let i = ZERO; i < decoded.length; i += ONE) {
    const {token, parts} = decoded[i];
    if (seen.has(token) || isSubsumedByShorterSpan(parts, keptParts)) continue;
    seen.add(token);
    keptParts.push(parts);
    keptTokens.push(token);
  }
  keptTokens.sort();
  return keptTokens;
}

function collectSortedExactKeys(rawKeys) {
  const seen = new Set();
  for (const key of rawKeys ?? []) {
    if (isReservedExactRowKey(key)) return null;
    seen.add(key);
  }
  return [...seen].sort();
}

function collectSortedPrefixSpans(rawSpans) {
  const seen = new Set();
  for (const span of rawSpans ?? []) {
    if (!isCanonicalPrefixSpanToken(span)) return null;
    seen.add(span);
  }
  return [...seen].sort();
}

function encodeGenerationHistoryFootprint(footprint) {
  if (!footprint || footprint.scoped !== true || footprint.hasUnscopedWrite === true) {
    return UNSCOPED_ENCODED_HISTORY;
  }
  const keys = collectSortedExactKeys(footprint.rowKeys);
  const spans = collectSortedPrefixSpans(footprint.prefixSpans);
  if (keys === null || spans === null || (keys.length === ZERO && spans.length === ZERO)) {
    return UNSCOPED_ENCODED_HISTORY;
  }
  return Object.freeze({
    scoped: ONE,
    rowKeysText: JSON.stringify({
      [GENERATION_HISTORY_FIELD_V]: GENERATION_HISTORY_FORMAT_VERSION,
      [GENERATION_HISTORY_FIELD_KEYS]: keys,
      [GENERATION_HISTORY_FIELD_SPANS]: spans,
    }),
  });
}

function isStrictlySortedExactKeys(keys) {
  if (!Array.isArray(keys)) return false;
  for (let i = ZERO; i < keys.length; i += ONE) {
    if (isReservedExactRowKey(keys[i]) || (i > ZERO && !(keys[i - ONE] < keys[i]))) {
      return false;
    }
  }
  return true;
}

function isStrictlySortedPrefixSpans(spans) {
  if (!Array.isArray(spans)) return false;
  for (let i = ZERO; i < spans.length; i += ONE) {
    if (!isCanonicalPrefixSpanToken(spans[i]) || (i > ZERO && !(spans[i - ONE] < spans[i]))) {
      return false;
    }
  }
  return true;
}

function decodeGenerationHistoryFootprint(rowKeysText) {
  const parsed = parseJsonStrict(rowKeysText);
  if (parsed === UNPARSABLE_JSON_VALUE || !parsed || typeof parsed !== OBJECT_TYPE ||
      Array.isArray(parsed)) {
    return null;
  }
  const record = copyStrictOwnDataRecord(parsed);
  if (record === null || Object.keys(record).length !== THREE) return null;
  if (record[GENERATION_HISTORY_FIELD_V] !== GENERATION_HISTORY_FORMAT_VERSION) return null;
  const keys = record[GENERATION_HISTORY_FIELD_KEYS];
  const spans = record[GENERATION_HISTORY_FIELD_SPANS];
  if (!isStrictlySortedExactKeys(keys) || !isStrictlySortedPrefixSpans(spans)) return null;
  const canonical = JSON.stringify({
    [GENERATION_HISTORY_FIELD_V]: GENERATION_HISTORY_FORMAT_VERSION,
    [GENERATION_HISTORY_FIELD_KEYS]: keys,
    [GENERATION_HISTORY_FIELD_SPANS]: spans,
  });
  if (canonical !== rowKeysText) return null;
  return Object.freeze({
    v: GENERATION_HISTORY_FORMAT_VERSION,
    keys: Object.freeze([...keys]),
    spans: Object.freeze([...spans]),
  });
}

function decodeScopedGenerationRow(row, expectedGen) {
  if (!row || Number(row.generation) !== expectedGen || Number(row.scoped) !== ONE) return null;
  const decoded = decodeGenerationHistoryFootprint(row.row_keys_text);
  if (decoded === null || (decoded.keys.length === ZERO && decoded.spans.length === ZERO)) {
    return null;
  }
  return decoded;
}

function isUnscopedCandidateFootprint(candidateFootprint) {
  return !candidateFootprint ||
    candidateFootprint.hasUnscopedWrite === true ||
    candidateFootprint.hasUnscopedRead === true ||
    candidateFootprint.readScope === PARTITION_READ_SCOPE;
}

function isGenerationRowTouchedByFootprint(row, expectedGen, candidateFootprint) {
  const decoded = decodeScopedGenerationRow(row, expectedGen);
  if (decoded === null || isUnscopedCandidateFootprint(candidateFootprint)) return true;
  const genFootprint = {rowKeys: decoded.keys, prefixSpans: decoded.spans};
  if (doFootprintSetsOverlap(genFootprint, {
    rowKeys: candidateFootprint.rowKeys,
    prefixSpans: candidateFootprint.prefixSpans,
  })) {
    return true;
  }
  return doFootprintSetsOverlap(genFootprint, {
    rowKeys: candidateFootprint.readKeys ?? candidateFootprint.readKeysSet,
    prefixSpans: candidateFootprint.readPrefixSpans ?? candidateFootprint.readPrefixSpansSet,
  });
}

function doesGenerationRowTouchExactKey(row, expectedGen, canonicalPkKey) {
  const decoded = decodeScopedGenerationRow(row, expectedGen);
  if (decoded === null || isReservedExactRowKey(canonicalPkKey)) return true;
  return decoded.keys.includes(canonicalPkKey) ||
    exactKeysOverlapSpans([canonicalPkKey], decoded.spans);
}

export {
  UNSCOPED_CONFLICT_SENTINEL,
  UNSCOPED_GENERATION_HISTORY_TEXT,
  decodeGenerationHistoryFootprint,
  doExactKeyAndSpanOverlap,
  doFootprintSetsOverlap,
  doPrefixSpansOverlap,
  doesGenerationRowTouchExactKey,
  doesTokenOverlapFootprint,
  encodeCanonicalPrefixSpan,
  encodeGenerationHistoryFootprint,
  footprintTokensOverlap,
  isCanonicalPrefixSpanToken,
  isGenerationRowTouchedByFootprint,
  isReservedExactRowKey,
  normalizePrefixSpanTokens,
};

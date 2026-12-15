/**
 * Pure canonical partial admission, delivery deduplication, deterministic
 * ordering, and snapshot witness slot validation for CallCell reduce
 * coordination (shared identically by durable and ephemeral nested paths).
 */

import {Buffer} from 'node:buffer';
import {
  DEFAULT_PARTIAL_CODEC_LIMITS,
  PARTIAL_CODEC_ERROR_CODE,
  compareCanonicalStrings,
  createPartialCodecError,
  encodeCanonicalGroupKey,
  encodeCanonicalPartialValue,
  isWellFormedUnicode,
} from '../service/call-canonical-partial-codec.js';

const PARTIAL_ENTRY_SHAPE = Object.freeze({KEY_FIELD: 'groupKey', VALUE_FIELD: 'aggValue'});
const DEFAULT_CONTRIBUTION_ATTEMPT = 1;
const MIN_POSITIVE_INTEGER = 1;
const MIN_NON_NEGATIVE_INTEGER = 0;
const PARTIAL_ENTRIES_WRAPPER_DEPTH = 2;
const UTF8_ENCODING = 'utf8';
const EMPTY_JSON_ARRAY = '[]';
const JSON_COMMA = ',';
const SERIALIZED_ZERO = '0';
const ENTRY_VALUE_PREFIX = `{"${PARTIAL_ENTRY_SHAPE.VALUE_FIELD}":`;
const ENTRY_KEY_INFIX = `,"${PARTIAL_ENTRY_SHAPE.KEY_FIELD}":`;
const ENTRY_SUFFIX = '}';
const PARTIAL_ENTRY_LIMIT_MESSAGE = Object.freeze({
  ARRAY_OVERFLOW: 'partial array exceeds maximum element count',
  BYTE_OVERFLOW: 'encoded partial exceeds maximum byte budget',
  DEPTH_OVERFLOW: 'partial nesting exceeds maximum depth',
});
const ADMITTED_PARTIALS_META_SYMBOL = Symbol('callCellAdmittedPartialsMeta');

// Unforgeable private-field capabilities for pre-validated ephemeral partial
// slots and admitted partial metadata: forged plain objects or mismatched
// array references can never bypass canonical JSON validation or digest checks.
class PreValidatedSlotRecord {
  #byteLength;
  #canonicalValueJsons;
  #entries;
  #partialJson;

  constructor({byteLength, canonicalValueJsons, entries, partialJson}) {
    this.#byteLength = byteLength;
    this.#canonicalValueJsons = Object.freeze([...canonicalValueJsons]);
    this.#entries = Object.freeze([...entries]);
    this.#partialJson = partialJson;
    Object.freeze(this);
  }

  get byteLength() {
    return this.#byteLength;
  }

  get canonicalValueJsons() {
    return this.#canonicalValueJsons;
  }

  get entries() {
    return this.#entries;
  }

  get partialJson() {
    return this.#partialJson;
  }

  static isAuthentic(candidate, expectedPartialJson) {
    return Boolean(candidate) &&
      typeof candidate === 'object' &&
      #partialJson in candidate &&
      typeof expectedPartialJson === 'string' &&
      candidate.#partialJson === expectedPartialJson;
  }
}

class AdmittedPartialsMetadata {
  #canonicalValueJsons;
  #orderedContributions;
  #partials;

  constructor({canonicalValueJsons, orderedContributions, partials}) {
    this.#canonicalValueJsons = Object.freeze([...canonicalValueJsons]);
    this.#orderedContributions = Object.freeze([...orderedContributions]);
    this.#partials = partials;
    Object.freeze(this);
  }

  get canonicalValueJsons() {
    return this.#canonicalValueJsons;
  }

  get orderedContributions() {
    return this.#orderedContributions;
  }

  static isAuthenticFor(candidate, partials) {
    return Boolean(candidate) &&
      typeof candidate === 'object' &&
      #partials in candidate &&
      candidate.#partials === partials;
  }
}

function isAuthenticPreValidatedSlot(candidate, expectedPartialJson) {
  return PreValidatedSlotRecord.isAuthentic(candidate, expectedPartialJson);
}

function isAuthenticAdmittedMetadata(candidate, partials) {
  return AdmittedPartialsMetadata.isAuthenticFor(candidate, partials);
}

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;

function witnessSlotEntryValid(slot, expectedSlotId, replicaIds, limit) {
  const candidateCount = Number(slot?.candidateCount);
  const computedAt = Number(slot?.computedAt);
  return Number(slot?.slotId) === expectedSlotId && isNonEmptyString(slot?.replicaId) &&
    !replicaIds.has(slot.replicaId) && Number.isFinite(computedAt) && computedAt > 0 &&
    Number.isInteger(candidateCount) && candidateCount >= MIN_NON_NEGATIVE_INTEGER &&
    candidateCount <= limit;
}

function parseWitnessSlotEntries(parsedSlots, slotIds, limit) {
  const replicaIds = new Set();
  const slots = [];
  for (let index = 0; index < slotIds.length; index += 1) {
    const slot = parsedSlots[index];
    if (!witnessSlotEntryValid(slot, slotIds[index], replicaIds, limit)) return null;
    replicaIds.add(slot.replicaId);
    slots.push({
      slotId: slotIds[index], replicaId: slot.replicaId,
      computedAt: Number(slot.computedAt), candidateCount: Number(slot.candidateCount),
    });
  }
  return slots;
}

function isValidPartialGroupKey(key) {
  if (typeof key === 'string') return key.length > 0 && isWellFormedUnicode(key);
  return typeof key === 'number' && Number.isFinite(key) &&
    (!Number.isInteger(key) || Number.isSafeInteger(key));
}

function normalizeEntryGroupKey(key) {
  return typeof key === 'number' && Object.is(key, -0) ? 0 : key;
}

function isStaleOrInvalidEntryAttempt(entry, activeAttempt) {
  if (entry.stale === true) return true;
  if (entry.attempt === undefined) return false;
  if (!Number.isInteger(entry.attempt) || entry.attempt < MIN_POSITIVE_INTEGER) return true;
  return activeAttempt !== undefined && entry.attempt !== activeAttempt;
}

function extractContributionDeliveryMeta(entry, row, ordinal) {
  const slotId = Number(row.slot_id);
  const explicitShardId = isNonEmptyString(entry.shardId) ? entry.shardId : null;
  const shardId = explicitShardId ?? String(slotId);
  const emissionOrdinal = Number.isInteger(entry.emissionOrdinal) &&
    entry.emissionOrdinal >= MIN_NON_NEGATIVE_INTEGER ?
    entry.emissionOrdinal : ordinal;
  const attempt = Number.isInteger(entry.attempt) ?
    entry.attempt : DEFAULT_CONTRIBUTION_ATTEMPT;
  const deliveryId = isNonEmptyString(entry.deliveryId) ?
    entry.deliveryId : `slot=${slotId}:shard=${shardId}:ord=${emissionOrdinal}`;
  return {attempt, deliveryId, emissionOrdinal, explicitShardId, shardId, slotId};
}

function entryAdmissionFailureReason(entry, activeAttempt, reasons) {
  const validShape = Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) &&
    isValidPartialGroupKey(entry[PARTIAL_ENTRY_SHAPE.KEY_FIELD]) &&
    Object.prototype.hasOwnProperty.call(entry, PARTIAL_ENTRY_SHAPE.VALUE_FIELD));
  if (!validShape) return reasons.PARTIAL_INVALID;
  return isStaleOrInvalidEntryAttempt(entry, activeAttempt) ?
    reasons.STALE_DELIVERY : null;
}

function buildAdmittedContribution(entry, row, ordinal, groupKey, aggValue, canonicalValueJson) {
  const meta = extractContributionDeliveryMeta(entry, row, ordinal);
  return Object.freeze({
    ...meta, aggValue, canonicalValueJson, groupKey,
    groupKeyIdentity: `${typeof groupKey}:${String(groupKey)}`,
  });
}

function compareOrderedContributions(left, right) {
  if (left.explicitShardId !== null && right.explicitShardId !== null) {
    const shardOrder = compareCanonicalStrings(left.explicitShardId, right.explicitShardId);
    if (shardOrder !== 0) return shardOrder;
  }
  if (left.slotId !== right.slotId) return left.slotId - right.slotId;
  return left.emissionOrdinal - right.emissionOrdinal;
}

function isIdenticalDeliveryContribution(existing, candidate) {
  return existing.groupKeyIdentity === candidate.groupKeyIdentity &&
    existing.canonicalValueJson === candidate.canonicalValueJson &&
    existing.attempt === candidate.attempt &&
    existing.shardId === candidate.shardId;
}

function admitAndOrderContributions(slotStates, limit, reasons) {
  const byDeliveryId = new Map();
  const uniqueCountBySlot = new Map();
  for (const {row, partial} of slotStates) {
    const slotId = Number(row.slot_id);
    let slotUnique = uniqueCountBySlot.get(slotId) ?? MIN_NON_NEGATIVE_INTEGER;
    for (const item of partial.contributions) {
      const existing = byDeliveryId.get(item.deliveryId);
      if (existing) {
        if (!isIdenticalDeliveryContribution(existing, item)) {
          throw new Error(reasons.DELIVERY_CONFLICT);
        }
        continue;
      }
      byDeliveryId.set(item.deliveryId, item);
      slotUnique += 1;
    }
    if (slotUnique > limit) throw new Error(reasons.PARTIAL_UNBOUNDED);
    uniqueCountBySlot.set(slotId, slotUnique);
  }
  if (byDeliveryId.size > limit) {
    throw new Error(reasons.PARTIAL_UNBOUNDED);
  }
  const ordered = [...byDeliveryId.values()].sort(compareOrderedContributions);
  const partials = Object.freeze(
    ordered.map((item) => Object.freeze([item.groupKey, item.aggValue])),
  );
  const canonicalValueJsons = ordered.map((item) => item.canonicalValueJson);
  return {
    admittedMetadata: new AdmittedPartialsMetadata({
      canonicalValueJsons,
      orderedContributions: ordered,
      partials,
    }),
    orderedContributions: ordered,
    partials,
    uniqueCountBySlot,
  };
}

function attachAdmittedPartialsMetadata(target, metadata) {
  if (!target || typeof target !== 'object' || !(metadata instanceof AdmittedPartialsMetadata)) {
    return target;
  }
  Object.defineProperty(target, ADMITTED_PARTIALS_META_SYMBOL, {
    configurable: false,
    enumerable: false,
    value: metadata,
    writable: false,
  });
  return target;
}

function exceedsContainerDepth(value, currentDepth, maxDepth) {
  if (!value || typeof value !== 'object') return false;
  const nextDepth = currentDepth + 1;
  if (nextDepth > maxDepth) return true;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (exceedsContainerDepth(value[index], nextDepth, maxDepth)) return true;
    }
    return false;
  }
  for (const child of Object.values(value)) {
    if (exceedsContainerDepth(child, nextDepth, maxDepth)) return true;
  }
  return false;
}

function serializeCanonicalPartialEntry(groupKey, canonicalValueJson) {
  const serializedKey = typeof groupKey === 'number' ?
    (Object.is(groupKey, -0) ? SERIALIZED_ZERO : String(groupKey)) :
    JSON.stringify(groupKey);
  return `${ENTRY_VALUE_PREFIX}${canonicalValueJson}${ENTRY_KEY_INFIX}${serializedKey}${ENTRY_SUFFIX}`;
}

// Assemble canonical `[{"aggValue":...,"groupKey":...},...]` directly from
// already-validated entries and their canonical value JSON strings while
// enforcing identical array-length, container-depth, and UTF-8 byte limits.
function serializeCanonicalPartialEntries(
  entries,
  canonicalValueJsons,
  limits = DEFAULT_PARTIAL_CODEC_LIMITS,
) {
  if (entries.length > limits.MAX_ARRAY_LENGTH) {
    throw createPartialCodecError(
      PARTIAL_CODEC_ERROR_CODE.ELEMENT_COUNT_OVERFLOW,
      PARTIAL_ENTRY_LIMIT_MESSAGE.ARRAY_OVERFLOW,
    );
  }
  if (entries.length === 0) {
    const byteLength = EMPTY_JSON_ARRAY.length;
    return {
      byteLength,
      partialJson: EMPTY_JSON_ARRAY,
      preValidatedSlot: new PreValidatedSlotRecord({
        byteLength,
        canonicalValueJsons: [],
        entries: [],
        partialJson: EMPTY_JSON_ARRAY,
      }),
    };
  }
  const parts = new Array(entries.length);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (exceedsContainerDepth(
      entry[PARTIAL_ENTRY_SHAPE.VALUE_FIELD],
      PARTIAL_ENTRIES_WRAPPER_DEPTH,
      limits.MAX_DEPTH,
    )) {
      throw createPartialCodecError(
        PARTIAL_CODEC_ERROR_CODE.DEPTH_OVERFLOW,
        PARTIAL_ENTRY_LIMIT_MESSAGE.DEPTH_OVERFLOW,
      );
    }
    parts[index] = serializeCanonicalPartialEntry(
      entry[PARTIAL_ENTRY_SHAPE.KEY_FIELD],
      canonicalValueJsons[index],
    );
  }
  const partialJson = `[${parts.join(JSON_COMMA)}]`;
  const byteLength = Buffer.byteLength(partialJson, UTF8_ENCODING);
  if (byteLength > limits.MAX_CONTRIBUTION_BYTES) {
    throw createPartialCodecError(
      PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
      PARTIAL_ENTRY_LIMIT_MESSAGE.BYTE_OVERFLOW,
    );
  }
  return {
    byteLength,
    partialJson,
    preValidatedSlot: new PreValidatedSlotRecord({
      byteLength,
      canonicalValueJsons,
      entries,
      partialJson,
    }),
  };
}

function getAdmittedPartialsMetadata(source) {
  const candidate = source && typeof source === 'object' ?
    source[ADMITTED_PARTIALS_META_SYMBOL] || null :
    null;
  return candidate instanceof AdmittedPartialsMetadata ? candidate : null;
}

function encodeResolvedPartialsForReduce(partials, metadata = null) {
  const resolvedMeta = isAuthenticAdmittedMetadata(metadata, partials) ? metadata : null;
  if (resolvedMeta) {
    const {canonicalValueJsons, orderedContributions} = resolvedMeta;
    return orderedContributions.map((item, index) => [
      encodeCanonicalGroupKey(item.groupKey),
      canonicalValueJsons[index],
    ]);
  }
  return partials.map(([groupKey, aggValue]) => [
    encodeCanonicalGroupKey(groupKey),
    encodeCanonicalPartialValue(aggValue),
  ]);
}

function admitPreValidatedSlotRows(row, byteLimit, preValidated, activeAttempt, reasons) {
  if (!isAuthenticPreValidatedSlot(preValidated, row?.partial_json)) {
    return invalidPartialResult(0, reasons.PARTIAL_INVALID);
  }
  if (preValidated.byteLength > byteLimit) {
    return invalidPartialResult(preValidated.byteLength, reasons.PARTIAL_UNBOUNDED);
  }
  const {canonicalValueJsons, entries} = preValidated;
  const contributions = new Array(entries.length);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const admissionReason = entryAdmissionFailureReason(entry, activeAttempt, reasons);
    if (admissionReason !== null) {
      return invalidPartialResult(preValidated.byteLength, admissionReason);
    }
    const groupKey = normalizeEntryGroupKey(entry[PARTIAL_ENTRY_SHAPE.KEY_FIELD]);
    contributions[index] = buildAdmittedContribution(
      entry, row, index, groupKey,
      entry[PARTIAL_ENTRY_SHAPE.VALUE_FIELD], canonicalValueJsons[index],
    );
  }
  return {
    valid: true,
    byteLength: preValidated.byteLength,
    contributions,
    rows: contributions.map((item) => [item.groupKey, item.aggValue]),
  };
}

function invalidPartialResult(byteLength, reason) {
  return {valid: false, byteLength, reason};
}

export {
  PARTIAL_ENTRY_SHAPE,
  admitAndOrderContributions,
  admitPreValidatedSlotRows,
  attachAdmittedPartialsMetadata,
  buildAdmittedContribution,
  encodeResolvedPartialsForReduce,
  entryAdmissionFailureReason,
  getAdmittedPartialsMetadata,
  invalidPartialResult,
  isAuthenticAdmittedMetadata,
  isAuthenticPreValidatedSlot,
  normalizeEntryGroupKey,
  parseWitnessSlotEntries,
  serializeCanonicalPartialEntries,
};

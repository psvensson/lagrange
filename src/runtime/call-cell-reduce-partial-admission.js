/**
 * Pure canonical partial admission, delivery deduplication, deterministic
 * ordering, and snapshot witness slot validation for CallCell reduce
 * coordination (shared identically by durable and ephemeral nested paths).
 */

import {
  compareCanonicalStrings,
  isWellFormedUnicode,
} from '../service/call-canonical-partial-codec.js';

const PARTIAL_ENTRY_SHAPE = Object.freeze({KEY_FIELD: 'groupKey', VALUE_FIELD: 'aggValue'});
const DEFAULT_CONTRIBUTION_ATTEMPT = 1;
const MIN_POSITIVE_INTEGER = 1;
const MIN_NON_NEGATIVE_INTEGER = 0;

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
  return {
    partials: ordered.map((item) => [item.groupKey, item.aggValue]),
    uniqueCountBySlot,
  };
}

function invalidPartialResult(byteLength, reason) {
  return {valid: false, byteLength, reason};
}

export {
  PARTIAL_ENTRY_SHAPE,
  admitAndOrderContributions,
  buildAdmittedContribution,
  entryAdmissionFailureReason,
  invalidPartialResult,
  normalizeEntryGroupKey,
  parseWitnessSlotEntries,
};

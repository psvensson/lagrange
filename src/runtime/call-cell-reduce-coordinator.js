/**
 * Reduce coordination for a single `call`/`pushdown` Cell invocation.
 *
 * Shards `emit` partials under leased slots in a coordination table, a
 * fail-closed gate accepts only a complete fresh bounded partial set
 * (with deterministic ordering and delivery deduplication), and one atomic
 * result-row UPDATE carries the witness that makes the snapshot's provenance
 * checkable. All persistence goes through the injected `executeInternal(sql, params)`.
 */

import {performance} from 'node:perf_hooks';
import {CALL_CELL_COORDINATION_OP, CALL_CELL_COORDINATION_PHASE}
  from '../diagnostics/call-cell-telemetry.js';
import {CALL_CELL_ROUTE_CLASSIFICATION, CALL_CELL_ROUTE_ERROR_CODE, createCallRoutingFailure}
  from '../service/call-cell-routing-contract.js';
import {PARTIAL_CODEC_ERROR_CODE, compareCanonicalStrings, encodeCanonicalPartialValue,
  isWellFormedUnicode, validateCanonicalPartialValue}
  from '../service/call-canonical-partial-codec.js';

const PHASE = CALL_CELL_COORDINATION_PHASE;
const OP = CALL_CELL_COORDINATION_OP;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EMPTY_PARTIAL_JSON = '[]';
const UTF8_ENCODING = 'utf8';
const DEFAULT_MAX_PARTIAL_BYTES = 16777216;
const SQL_SINGLE_QUOTE_ESCAPE = '\'\'';
const SQL_TUPLE_SEPARATOR = ', ';
const COORDINATION_QUERY_FAILED = 'call cell reduce coordination query failed';
const UNIQUE_CONSTRAINT_CODE_PREFIX = 'SQLITE_CONSTRAINT';
const UNIQUE_CONSTRAINT_MESSAGE_PATTERN =
  /\b(?:UNIQUE|PRIMARY\s+KEY)\s+constraint\s+failed\b|SQLITE_CONSTRAINT/iu;
const RESULT_SNAPSHOT_SCHEMA_VERSION = 1;
const RESULT_SNAPSHOT_WITNESS_COLUMN = 'source_snapshot_json';
const PARTIAL_ENTRY_SHAPE = Object.freeze({KEY_FIELD: 'groupKey', VALUE_FIELD: 'aggValue'});
const SEED_SLOT_EMPTY_REPLICA = '';
const SEED_EMPTY_JSON = '';
const SETTLED_STATUS = Object.freeze({FULFILLED: 'fulfilled', REJECTED: 'rejected'});
const SEED_WITNESS_FIELD = Object.freeze({
  ADMISSION_META: 'admissionMeta', PENDING_STATUS: 'pending', RECORDED_AT_MS: 'recordedAtMs',
});
const SEED_SLOT_INSERT_COLUMNS =
  '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) VALUES ';
const SEED_RESULT_INSERT_COLUMNS =
  `(result_id, result_json, computed_at, ${RESULT_SNAPSHOT_WITNESS_COLUMN}) VALUES `;

const CALL_CELL_REDUCE_SNAPSHOT_STATE = Object.freeze({
  AVAILABLE: 'available', INVALID: 'invalid', UNAVAILABLE: 'unavailable',
});
const CALL_CELL_REDUCE_INCOMPLETE_REASON = Object.freeze({
  DELIVERY_CONFLICT: 'delivery_conflict', PARTIAL_INVALID: 'partial_invalid',
  PARTIAL_STALE: 'partial_stale', PARTIAL_UNBOUNDED: 'partial_unbounded',
  SHARD_OVERLAP: 'shard_overlap', SLOT_LEASE_EXPIRED: 'slot_lease_expired',
  SLOT_SET_INCOMPLETE: 'slot_set_incomplete', SLOT_UNAVAILABLE: 'slot_unavailable',
  STALE_DELIVERY: 'stale_delivery',
});
const CALL_CELL_REDUCE_FAILURE_MESSAGE = Object.freeze({
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT]:
    'a delivery identity was replayed with conflicting canonical bytes or fence',
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE]:
    'no leased reduce slot is available for the invocation',
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_SET_INCOMPLETE]:
    'the invocation partial set does not cover every expected slot',
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_LEASE_EXPIRED]:
    'a contributing slot lease expired before reduce completed',
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_STALE]:
    'a contributing partial is older than the reduce lease window',
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID]:
    'a contributing partial is not a valid bounded partial JSON array',
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED]:
    'a contributing partial exceeds the declared batch bound',
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.SHARD_OVERLAP]:
    'two partials emit the same group key; shards are not disjoint',
  [CALL_CELL_REDUCE_INCOMPLETE_REASON.STALE_DELIVERY]:
    'a contributing partial carries a stale attempt or unadmitted shard fence',
});

const CALL_CELL_REDUCE_ARGUMENT_MESSAGE = Object.freeze({
  CONSTRUCTOR_REQUIRES: 'createCallCellReduceCoordinator requires executeInternal, coordinationTable, resultTable, leaseMs, slotCount, nowProvider',
  EXPECTED_SLOT_IDS_ARRAY: 'expectedSlotIds must be a non-empty array',
  EXPECTED_SLOT_IDS_UNIQUE: 'expectedSlotIds must contain unique positive integers',
  ACQUIRE_REQUIRES_IDS: 'acquireReduceLease requires an invocation id and replica id',
  ACQUIRE_REQUIRES_SLOT: 'acquireReduceLease requires a positive slot id',
  PUBLISH_PARTIAL_REQUIRES: 'publishPartial requires invocationId, slotId, replicaId, a partial JSON string, and a positive computedAt',
  RESOLVE_REQUIRES_INVOCATION: 'resolveCompletePartialSet requires an invocation id',
  RESOLVE_REQUIRES_LIMIT: 'resolveCompletePartialSet requires a positive integer limit',
  RESOLVE_REQUIRES_BYTE_LIMIT: 'resolveCompletePartialSet requires a positive integer byteLimit',
  PUBLISH_SNAPSHOT_REQUIRES: 'publishFinalSnapshot requires an invocation id and result JSON',
  SEED_REQUIRES_INVOCATION: 'seedInvocation requires a fresh invocation id',
  RECLAIM_REQUIRES_RETENTION: 'reclaimExpiredCoordination requires a positive retention window',
});

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;
const isValidIdentifier = (value) => isNonEmptyString(value) && IDENTIFIER_PATTERN.test(value);
const isValidReplicaId = (value) => isNonEmptyString(value);
const isValidLimit = (limit) => Number.isInteger(limit) && limit > 0;
const resultRows = (result) => result?.results || result?.rows || [];

function normalizeSlotId(slotId) {
  const numeric = Number(slotId);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function sqlLiteral(value) {
  return typeof value === 'number' && Number.isFinite(value) ?
    String(value) : `'${String(value).replace(/'/g, SQL_SINGLE_QUOTE_ESCAPE)}'`;
}

function assertQuerySuccess(result) {
  if (result?.success === false) {
    const error = new Error(result.error || COORDINATION_QUERY_FAILED);
    if (isNonEmptyString(result.errorCode)) error.code = result.errorCode;
    if (isNonEmptyString(result.failureCode)) error.failureCode = result.failureCode;
    if (result.firstFailedParticipant && typeof result.firstFailedParticipant === 'object') {
      error.firstFailedParticipant = result.firstFailedParticipant;
    }
    if (Array.isArray(result.participantFailures)) {
      error.participantFailures = result.participantFailures;
    }
    throw error;
  }
  return result;
}

function extractAffectedRows(result) {
  const raw = result?.affectedRows;
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

const INVALID_SEED_ADMISSION_META = Object.freeze({valid: false});

function parseSeedAdmissionMeta(witnessJson) {
  let parsed;
  try {
    parsed = JSON.parse(witnessJson);
  } catch {
    return INVALID_SEED_ADMISSION_META;
  }
  const keys = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ?
    Object.keys(parsed) : [];
  if (keys.length !== 1 || keys[0] !== SEED_WITNESS_FIELD.ADMISSION_META) {
    return INVALID_SEED_ADMISSION_META;
  }
  const meta = parsed[SEED_WITNESS_FIELD.ADMISSION_META];
  return meta && typeof meta === 'object' && !Array.isArray(meta) ?
    {valid: true, meta} : INVALID_SEED_ADMISSION_META;
}

function isMatchingUnfinalizedSeedWitness(existingWitness, initialWitness) {
  if (existingWitness === SEED_EMPTY_JSON && initialWitness === SEED_EMPTY_JSON) return true;
  if (existingWitness === SEED_EMPTY_JSON || initialWitness === SEED_EMPTY_JSON) return false;
  const existing = parseSeedAdmissionMeta(existingWitness);
  const incoming = parseSeedAdmissionMeta(initialWitness);
  if (!existing.valid || !incoming.valid) return false;
  if (existing.meta.status !== undefined &&
      existing.meta.status !== SEED_WITNESS_FIELD.PENDING_STATUS) return false;
  const existingKeys = Object.keys(existing.meta);
  if (existingKeys.length !== Object.keys(incoming.meta).length) return false;
  return existingKeys.every((key) => key === SEED_WITNESS_FIELD.RECORDED_AT_MS ||
    (Object.prototype.hasOwnProperty.call(incoming.meta, key) &&
      existing.meta[key] === incoming.meta[key]));
}

function matchesUniqueConstraintCode(value) {
  return isNonEmptyString(value) && value.startsWith(UNIQUE_CONSTRAINT_CODE_PREFIX);
}

function matchesUniqueConstraintText(value) {
  return isNonEmptyString(value) && UNIQUE_CONSTRAINT_MESSAGE_PATTERN.test(value);
}

function isUniqueConstraintRecord(record) {
  if (!record || typeof record !== 'object') return false;
  return matchesUniqueConstraintCode(record.code) ||
    matchesUniqueConstraintCode(record.errorCode) ||
    matchesUniqueConstraintCode(record.failureCode) ||
    matchesUniqueConstraintText(record.message) || matchesUniqueConstraintText(record.error);
}

function isUniqueConstraintError(error) {
  if (isUniqueConstraintRecord(error)) return true;
  if (Array.isArray(error?.participantFailures) && error.participantFailures.length > 0) {
    return error.participantFailures.every(isUniqueConstraintRecord);
  }
  return isUniqueConstraintRecord(error?.firstFailedParticipant);
}

function formatSeedSlotTuples(invocationId, slotIds, seededAt) {
  const invLit = sqlLiteral(invocationId);
  const emptyRep = sqlLiteral(SEED_SLOT_EMPTY_REPLICA);
  const emptyPartial = sqlLiteral(EMPTY_PARTIAL_JSON);
  return slotIds
    .map((slotId) => `(${invLit}, ${slotId}, ${emptyRep}, ${seededAt}, ${emptyPartial}, 0)`)
    .join(SQL_TUPLE_SEPARATOR);
}

function createReduceIncompleteFailure(reason, invocationId) {
  const err = createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE,
    `${CALL_CELL_REDUCE_FAILURE_MESSAGE[reason]} (invocation=${invocationId}, reason=${reason})`,
    {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
  );
  err.reason = reason;
  return err;
}

const hasValidConfigTables = (config) =>
  isValidIdentifier(config?.coordinationTable) && isValidIdentifier(config?.resultTable);
const hasValidOptionalMaxBytes = (config) =>
  config?.maxPartialBytes === undefined || isValidLimit(config.maxPartialBytes);
const hasValidConfigBounds = (config) => Number.isFinite(config?.leaseMs) && config.leaseMs > 0 &&
  Number.isInteger(config?.slotCount) && config.slotCount > 0 && hasValidOptionalMaxBytes(config);
const hasValidOptionalMetricSink = (sink) =>
  sink === undefined || sink === null || typeof sink === 'function';

function assertValidConfig(config) {
  const valid = typeof config?.executeInternal === 'function' && hasValidConfigTables(config) &&
    hasValidConfigBounds(config) && typeof config?.nowProvider === 'function' &&
    hasValidOptionalMetricSink(config?.onCoordinationMetric);
  if (!valid) throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.CONSTRUCTOR_REQUIRES);
}

function normalizeExpectedSlotIds(expectedSlotIds, config) {
  const source = expectedSlotIds === undefined ?
    Array.from({length: config.slotCount}, (_, index) => index + 1) : expectedSlotIds;
  if (!Array.isArray(source) || source.length === 0) {
    throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.EXPECTED_SLOT_IDS_ARRAY);
  }
  const slotIds = source.map(normalizeSlotId);
  if (slotIds.some((slotId) => slotId === null) || new Set(slotIds).size !== slotIds.length) {
    throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.EXPECTED_SLOT_IDS_UNIQUE);
  }
  return [...slotIds].sort((left, right) => left - right);
}

function witnessSlotEntryValid(slot, expectedSlotId, replicaIds, limit) {
  const candidateCount = Number(slot?.candidateCount);
  const computedAt = Number(slot?.computedAt);
  return Number(slot?.slotId) === expectedSlotId && isNonEmptyString(slot?.replicaId) &&
    !replicaIds.has(slot.replicaId) && Number.isFinite(computedAt) && computedAt > 0 &&
    Number.isInteger(candidateCount) && candidateCount >= 0 && candidateCount <= limit;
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

function classifyCodecErrorReason(error) {
  if (error?.code === PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW ||
      error?.code === PARTIAL_CODEC_ERROR_CODE.ELEMENT_COUNT_OVERFLOW ||
      error?.code === PARTIAL_CODEC_ERROR_CODE.DEPTH_OVERFLOW) {
    return CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED;
  }
  return CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID;
}

function isStaleOrInvalidEntryAttempt(entry, activeAttempt) {
  if (entry.stale === true) return true;
  if (entry.attempt === undefined) return false;
  if (!Number.isInteger(entry.attempt) || entry.attempt <= 0) return true;
  return activeAttempt !== undefined && entry.attempt !== activeAttempt;
}

function extractContributionDeliveryMeta(entry, row, ordinal) {
  const slotId = Number(row.slot_id);
  const explicitShardId = isNonEmptyString(entry.shardId) ? entry.shardId : null;
  const shardId = explicitShardId ?? String(slotId);
  const emissionOrdinal = Number.isInteger(entry.emissionOrdinal) && entry.emissionOrdinal >= 0 ?
    entry.emissionOrdinal : ordinal;
  const attempt = Number.isInteger(entry.attempt) ? entry.attempt : 1;
  const deliveryId = isNonEmptyString(entry.deliveryId) ?
    entry.deliveryId : `slot=${slotId}:shard=${shardId}:ord=${emissionOrdinal}`;
  return {attempt, deliveryId, emissionOrdinal, explicitShardId, shardId, slotId};
}

function entryAdmissionFailureReason(entry, activeAttempt) {
  const validShape = Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) &&
    isValidPartialGroupKey(entry[PARTIAL_ENTRY_SHAPE.KEY_FIELD]) &&
    Object.prototype.hasOwnProperty.call(entry, PARTIAL_ENTRY_SHAPE.VALUE_FIELD));
  if (!validShape) return CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID;
  return isStaleOrInvalidEntryAttempt(entry, activeAttempt) ?
    CALL_CELL_REDUCE_INCOMPLETE_REASON.STALE_DELIVERY : null;
}

function normalizeSinglePartialEntry(entry, row, ordinal, activeAttempt) {
  const admissionReason = entryAdmissionFailureReason(entry, activeAttempt);
  if (admissionReason !== null) return {reason: admissionReason};
  const groupKey = normalizeEntryGroupKey(entry[PARTIAL_ENTRY_SHAPE.KEY_FIELD]);
  let aggValue;
  let canonicalValueJson;
  try {
    aggValue = validateCanonicalPartialValue(entry[PARTIAL_ENTRY_SHAPE.VALUE_FIELD]);
    canonicalValueJson = encodeCanonicalPartialValue(aggValue);
  } catch (error) {
    return {reason: classifyCodecErrorReason(error)};
  }
  const meta = extractContributionDeliveryMeta(entry, row, ordinal);
  return {contribution: Object.freeze({
    ...meta, aggValue, canonicalValueJson, groupKey,
    groupKeyIdentity: `${typeof groupKey}:${String(groupKey)}`,
  })};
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

function admitAndOrderContributions(slotStates, limit) {
  const byDeliveryId = new Map();
  const uniqueCountBySlot = new Map();
  for (const {row, partial} of slotStates) {
    const slotId = Number(row.slot_id);
    let slotUnique = uniqueCountBySlot.get(slotId) ?? 0;
    for (const item of partial.contributions) {
      const existing = byDeliveryId.get(item.deliveryId);
      if (existing) {
        if (!isIdenticalDeliveryContribution(existing, item)) {
          throw new Error(CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT);
        }
        continue;
      }
      byDeliveryId.set(item.deliveryId, item);
      slotUnique += 1;
    }
    if (slotUnique > limit) throw new Error(CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED);
    uniqueCountBySlot.set(slotId, slotUnique);
  }
  if (byDeliveryId.size > limit) {
    throw new Error(CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED);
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

function createCallCellReduceCoordinator(options) {
  const config = Object.freeze({...options});
  assertValidConfig(config);
  const metricSink = config.onCoordinationMetric ?? null;

  function nowMs() {
    return Number(config.nowProvider());
  }

  async function executeAttributed(phase, op, sql) {
    if (metricSink === null) return assertQuerySuccess(await config.executeInternal(sql, []));
    const startedAt = performance.now();
    let ok = false;
    try {
      const result = assertQuerySuccess(await config.executeInternal(sql, []));
      ok = true;
      return result;
    } finally {
      metricSink({phase, op, durationMs: Math.max(0, performance.now() - startedAt), ok});
    }
  }

  async function readSlotRows(invocationId, phase = PHASE.RESOLVE_PARTIALS) {
    const sql =
      `SELECT slot_id, replica_id, lease_expires_at, partial_json, computed_at FROM ${config.coordinationTable} WHERE invocation_id = ${sqlLiteral(invocationId)}`;
    return resultRows(await executeAttributed(phase, OP.READ, sql));
  }

  function ownedSlotRow(rows, replicaId, slotId, atMs) {
    return rows.find((row) => Number(row.slot_id) === Number(slotId) &&
      row.replica_id === replicaId && Number(row.lease_expires_at) > atMs) || null;
  }

  // Reconcile unowned, uncomputed slot rows left behind by an interrupted seed.
  // Any already-owned or already-computed collision rethrows the unique error.
  async function reconcileInterruptedSeedSlots(invocationId, slotIds, seededAt, uniqueError) {
    const existingBySlot = new Map(
      (await readSlotRows(invocationId, PHASE.SEED)).map((row) => [Number(row.slot_id), row]),
    );
    const missingSlotIds = [];
    let hasUnownedExisting = false;
    for (const slotId of slotIds) {
      const existing = existingBySlot.get(slotId);
      if (!existing) {
        missingSlotIds.push(slotId);
        continue;
      }
      if (existing.replica_id !== SEED_SLOT_EMPTY_REPLICA || Number(existing.computed_at) !== 0) {
        throw uniqueError;
      }
      hasUnownedExisting = true;
    }
    if (!hasUnownedExisting) throw uniqueError;
    await executeAttributed(PHASE.SEED, OP.WRITE,
      `UPDATE ${config.coordinationTable} SET lease_expires_at = ${seededAt}, ` +
      `partial_json = ${sqlLiteral(EMPTY_PARTIAL_JSON)}, computed_at = 0 ` +
      `WHERE invocation_id = ${sqlLiteral(invocationId)} AND ` +
      `replica_id = ${sqlLiteral(SEED_SLOT_EMPTY_REPLICA)} AND computed_at = 0`);
    if (missingSlotIds.length > 0) {
      await executeAttributed(PHASE.SEED, OP.WRITE,
        `INSERT INTO ${config.coordinationTable} ${SEED_SLOT_INSERT_COLUMNS}` +
        formatSeedSlotTuples(invocationId, missingSlotIds, seededAt));
      return false;
    }
    return true;
  }

  async function seedInvocationSlots(invocationId, slotIds, seededAt) {
    try {
      await executeAttributed(PHASE.SEED, OP.WRITE,
        `INSERT INTO ${config.coordinationTable} ${SEED_SLOT_INSERT_COLUMNS}` +
        formatSeedSlotTuples(invocationId, slotIds, seededAt));
      return false;
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      return reconcileInterruptedSeedSlots(invocationId, slotIds, seededAt, error);
    }
  }

  async function reconcileInterruptedSeedResult(
    invocationId, seededAt, initialWitness, uniqueError,
  ) {
    const row = await readResultRow(invocationId, PHASE.SEED);
    const existingWitness = row?.[RESULT_SNAPSHOT_WITNESS_COLUMN];
    if (!row || row.result_json !== SEED_EMPTY_JSON ||
        !isMatchingUnfinalizedSeedWitness(existingWitness, initialWitness)) {
      throw uniqueError;
    }
    const updated = await executeAttributed(PHASE.SEED, OP.WRITE,
      `UPDATE ${config.resultTable} SET computed_at = ${seededAt}, ` +
      `${RESULT_SNAPSHOT_WITNESS_COLUMN} = ${sqlLiteral(initialWitness)} ` +
      `WHERE result_id = ${sqlLiteral(invocationId)} ` +
      `AND result_json = ${sqlLiteral(SEED_EMPTY_JSON)} ` +
      `AND ${RESULT_SNAPSHOT_WITNESS_COLUMN} = ${sqlLiteral(existingWitness)}`);
    const affected = extractAffectedRows(updated);
    if (affected !== 1 && affected !== null) throw uniqueError;
    if (affected === null) {
      const verified = await readResultRow(invocationId, PHASE.SEED);
      if (!verified || verified.result_json !== SEED_EMPTY_JSON) throw uniqueError;
    }
  }

  async function cleanupOrphanedSeedResult(invocationId, primaryError) {
    const [cleanup] = await Promise.allSettled([executeAttributed(PHASE.SEED, OP.WRITE,
      `DELETE FROM ${config.resultTable} WHERE result_id = ${sqlLiteral(invocationId)} ` +
      `AND result_json = ${sqlLiteral(SEED_EMPTY_JSON)}`)]);
    if (cleanup.status === SETTLED_STATUS.REJECTED && primaryError &&
        typeof primaryError === 'object') {
      primaryError.cleanupError = cleanup.reason;
    }
  }

  // Seed independent slot and result partitions concurrently (zero pre-SELECT
  // on fresh invocations; interrupted unowned seeds reconcile deterministically).
  async function seedInvocation(invocationId, expectedSlotIds, admissionMeta) {
    if (!isNonEmptyString(invocationId)) {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.SEED_REQUIRES_INVOCATION);
    }
    const slotIds = normalizeExpectedSlotIds(expectedSlotIds, config);
    const seededAt = nowMs();
    const initialWitness = admissionMeta ? JSON.stringify({admissionMeta}) : SEED_EMPTY_JSON;
    const resultSql = `INSERT INTO ${config.resultTable} ${SEED_RESULT_INSERT_COLUMNS}` +
      `(${sqlLiteral(invocationId)}, ${sqlLiteral(SEED_EMPTY_JSON)}, ` +
      `${seededAt}, ${sqlLiteral(initialWitness)})`;
    const [slotsOutcome, resultOutcome] = await Promise.allSettled([
      seedInvocationSlots(invocationId, slotIds, seededAt),
      executeAttributed(PHASE.SEED, OP.WRITE, resultSql),
    ]);
    if (slotsOutcome.status === SETTLED_STATUS.REJECTED) {
      if (resultOutcome.status === SETTLED_STATUS.FULFILLED) {
        await cleanupOrphanedSeedResult(invocationId, slotsOutcome.reason);
      }
      throw slotsOutcome.reason;
    }
    if (resultOutcome.status === SETTLED_STATUS.REJECTED) {
      if (slotsOutcome.value === true || !isUniqueConstraintError(resultOutcome.reason)) {
        throw resultOutcome.reason;
      }
      await reconcileInterruptedSeedResult(
        invocationId, seededAt, initialWitness, resultOutcome.reason,
      );
    }
    return {slotIds};
  }

  async function readResultRow(invocationId, phase = PHASE.READ_RESULT) {
    if (!isNonEmptyString(invocationId)) return null;
    const sql = `SELECT result_id, result_json, computed_at, ${RESULT_SNAPSHOT_WITNESS_COLUMN} ` +
      `FROM ${config.resultTable} WHERE result_id = ${sqlLiteral(invocationId)}`;
    return resultRows(await executeAttributed(phase, OP.READ, sql))[0] || null;
  }

  async function updateResultWitness(invocationId, witness) {
    if (!isNonEmptyString(invocationId)) return;
    await executeAttributed(PHASE.UPDATE_WITNESS, OP.WRITE,
      `UPDATE ${config.resultTable} SET computed_at = ${nowMs()}, ` +
      `${RESULT_SNAPSHOT_WITNESS_COLUMN} = ${sqlLiteral(JSON.stringify(witness ?? null))} ` +
      `WHERE result_id = ${sqlLiteral(invocationId)}`);
  }

  // Bounded reclaim of coordination garbage: expired slot rows and abandoned
  // result rows older than the retention window. Published snapshots stay.
  async function reclaimExpiredCoordination(retentionMs) {
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.RECLAIM_REQUIRES_RETENTION);
    }
    const reclaimBefore = nowMs() - retentionMs;
    await executeAttributed(PHASE.RECLAIM, OP.WRITE,
      `DELETE FROM ${config.coordinationTable} WHERE lease_expires_at <= ${reclaimBefore}`);
    await executeAttributed(PHASE.RECLAIM, OP.WRITE,
      `DELETE FROM ${config.resultTable} WHERE result_json = ${sqlLiteral(SEED_EMPTY_JSON)} ` +
      `AND computed_at <= ${reclaimBefore}`);
    return {reclaimBefore};
  }

  // Atomic lease claim or same-owner renewal in one guarded Raft UPDATE:
  // preserves partial_json/computed_at when renewing an already-owned slot and
  // clears predecessor partials atomically when taking over an expired slot.
  async function acquireReduceLease(invocationId, replicaId, slotId) {
    if (!isNonEmptyString(invocationId) || !isValidReplicaId(replicaId)) {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.ACQUIRE_REQUIRES_IDS);
    }
    const requestedSlotId = normalizeSlotId(slotId);
    if (requestedSlotId === null) {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.ACQUIRE_REQUIRES_SLOT);
    }
    const atMs = nowMs();
    const leaseExpiresAt = atMs + config.leaseMs;
    const replicaLit = sqlLiteral(replicaId);
    const result = await executeAttributed(
      PHASE.LEASE, OP.WRITE,
      `UPDATE ${config.coordinationTable} SET replica_id = ${replicaLit}, ` +
      `lease_expires_at = ${leaseExpiresAt}, ` +
      `partial_json = CASE WHEN replica_id = ${replicaLit} THEN partial_json ` +
      `ELSE ${sqlLiteral(EMPTY_PARTIAL_JSON)} END, ` +
      `computed_at = CASE WHEN replica_id = ${replicaLit} THEN computed_at ELSE 0 END ` +
      `WHERE invocation_id = ${sqlLiteral(invocationId)} AND slot_id = ${requestedSlotId} ` +
      `AND (replica_id = ${replicaLit} OR lease_expires_at <= ${atMs})`,
    );
    const affected = extractAffectedRows(result);
    if (affected === 1) {
      return {
        invocation_id: invocationId, slot_id: requestedSlotId,
        replica_id: replicaId, lease_expires_at: leaseExpiresAt,
      };
    }
    if (affected === null) {
      const verified = ownedSlotRow(
        await readSlotRows(invocationId, PHASE.LEASE), replicaId, requestedSlotId, atMs);
      if (verified && Number(verified.slot_id) === requestedSlotId) return verified;
    }
    throw createReduceIncompleteFailure(
      CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE, invocationId,
    );
  }

  async function releaseReduceLease(invocationId, replicaId, slotId) {
    const releasedSlotId = normalizeSlotId(slotId);
    if (!isNonEmptyString(invocationId) || !isValidReplicaId(replicaId) ||
        releasedSlotId === null) return;
    await executeAttributed(PHASE.RELEASE_LEASE, OP.WRITE,
      `UPDATE ${config.coordinationTable} SET lease_expires_at = 0 ` +
      `WHERE invocation_id = ${sqlLiteral(invocationId)} AND slot_id = ${releasedSlotId} ` +
      `AND replica_id = ${sqlLiteral(replicaId)}`);
  }

  function assertPublishSlotArgs(
    invocationId, publishedSlotId, replicaId, partialJson, computedAt, options,
  ) {
    if (!isNonEmptyString(invocationId) || !isValidReplicaId(replicaId) ||
        publishedSlotId === null || !Number.isFinite(computedAt) ||
        computedAt <= 0 || typeof partialJson !== 'string') {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.PUBLISH_PARTIAL_REQUIRES);
    }
    if (options?.attempt < options?.fenceAttempt) {
      throw createReduceIncompleteFailure(
        CALL_CELL_REDUCE_INCOMPLETE_REASON.STALE_DELIVERY, invocationId);
    }
  }

  // Guarded atomic publish: accepts fresh publish or identical idempotent
  // replay in one Raft UPDATE with zero pre-SELECT; reads slot state only on
  // 0 affected rows (or unknown replay count) to classify DELIVERY_CONFLICT.
  async function publishPartial(
    invocationId, slotId, replicaId, partialJson, computedAt, options,
  ) {
    const publishedSlotId = normalizeSlotId(slotId);
    assertPublishSlotArgs(
      invocationId, publishedSlotId, replicaId, partialJson, computedAt, options);
    const partialLit = sqlLiteral(partialJson);
    const result = await executeAttributed(
      PHASE.PUBLISH_PARTIAL, OP.WRITE,
      `UPDATE ${config.coordinationTable} SET partial_json = ${partialLit}, ` +
      `computed_at = ${Math.trunc(computedAt)} ` +
      `WHERE invocation_id = ${sqlLiteral(invocationId)} AND slot_id = ${publishedSlotId} ` +
      `AND replica_id = ${sqlLiteral(replicaId)} AND ` +
      `(computed_at = 0 OR partial_json = ${sqlLiteral(EMPTY_PARTIAL_JSON)} ` +
      `OR partial_json = ${partialLit})`,
    );
    if (extractAffectedRows(result) === 1) return;
    const existingRows = await readSlotRows(invocationId, PHASE.PUBLISH_PARTIAL);
    const ownedRow = existingRows.find(
      (row) => Number(row.slot_id) === publishedSlotId && row.replica_id === replicaId);
    if (ownedRow && ownedRow.partial_json !== EMPTY_PARTIAL_JSON &&
        Number(ownedRow.computed_at) > 0 && ownedRow.partial_json !== partialJson) {
      throw createReduceIncompleteFailure(
        CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT, invocationId);
    }
  }

  function parsePartialRows(row, limit, byteLimit) {
    const byteLength = Buffer.byteLength(String(row.partial_json), UTF8_ENCODING);
    if (byteLength > byteLimit) {
      return invalidPartialResult(byteLength, CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED);
    }
    let parsed;
    try {
      parsed = JSON.parse(row.partial_json);
    } catch {
      return invalidPartialResult(byteLength, CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID);
    }
    if (!Array.isArray(parsed)) {
      return invalidPartialResult(byteLength, CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID);
    }
    const contributions = [];
    for (let index = 0; index < parsed.length; index += 1) {
      const normalized = normalizeSinglePartialEntry(
        parsed[index], row, index, config.activeAttempt);
      if (normalized.reason) return invalidPartialResult(byteLength, normalized.reason);
      contributions.push(normalized.contribution);
    }
    return {
      valid: true, byteLength, contributions,
      rows: contributions.map((item) => [item.groupKey, item.aggValue]),
    };
  }

  function buildResultSnapshotWitness(slotStates, uniqueCountBySlot) {
    return {
      schemaVersion: RESULT_SNAPSHOT_SCHEMA_VERSION,
      slots: slotStates.map(({row, partial}) => ({
        slotId: Number(row.slot_id), replicaId: row.replica_id,
        computedAt: Number(row.computed_at),
        candidateCount: uniqueCountBySlot?.get(Number(row.slot_id)) ?? partial.rows.length,
      })),
    };
  }

  function sumSlotPartialBytes(slotStates) {
    let totalBytes = 0;
    for (const {partial} of slotStates) totalBytes += partial.byteLength || 0;
    return totalBytes;
  }

  function isMergeIncompleteReason(reason) {
    return reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT ||
      reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.STALE_DELIVERY ||
      reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SHARD_OVERLAP ||
      reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED;
  }

  function gateCompletePartialSet(slotRows, slotIds, limit, atMs, byteLimit) {
    const rowsBySlotId = new Map(slotRows.map((row) => [Number(row.slot_id), row]));
    const slotStates = slotIds.map((expectedSlotId) => {
      const row = rowsBySlotId.get(expectedSlotId);
      const partial = row ? parsePartialRows(row, limit, byteLimit) : {valid: false, byteLength: 0};
      return {row, partial};
    });
    const failure = [
      [slotStates.some(({row}) => !row || !isNonEmptyString(row.replica_id)),
        CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_SET_INCOMPLETE],
      [slotStates.some(({row}) => row && Number(row.lease_expires_at) <= atMs),
        CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_LEASE_EXPIRED],
      [slotStates.some(({row}) => row && Number(row.computed_at) <= atMs - config.leaseMs),
        CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_STALE],
      [slotStates.some(({partial}) => !partial.valid),
        slotStates.find(({partial}) => !partial.valid)?.partial.reason ||
          CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID],
      [sumSlotPartialBytes(slotStates) > byteLimit,
        CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED],
    ].find(([failed]) => failed);
    if (failure) return {complete: false, reason: failure[1]};
    try {
      const {partials, uniqueCountBySlot} = admitAndOrderContributions(slotStates, limit);
      const witness = buildResultSnapshotWitness(slotStates, uniqueCountBySlot);
      return {complete: true, partials, witness};
    } catch (error) {
      if (!isMergeIncompleteReason(error?.message)) throw error;
      return {complete: false, reason: error.message};
    }
  }

  function resolveEffectiveByteLimit(byteLimit) {
    const rawLimit = typeof byteLimit === 'object' && byteLimit !== null ?
      byteLimit.byteLimit : byteLimit;
    const resolved = rawLimit === undefined ?
      (config.maxPartialBytes ?? DEFAULT_MAX_PARTIAL_BYTES) : rawLimit;
    if (!isValidLimit(resolved)) {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.RESOLVE_REQUIRES_BYTE_LIMIT);
    }
    return resolved;
  }

  async function resolveCompletePartialSet(invocationId, expectedSlotIds, limit, byteLimit) {
    if (!isNonEmptyString(invocationId)) {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.RESOLVE_REQUIRES_INVOCATION);
    }
    if (!isValidLimit(limit)) {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.RESOLVE_REQUIRES_LIMIT);
    }
    const effectiveByteLimit = resolveEffectiveByteLimit(byteLimit);
    const slotIds = normalizeExpectedSlotIds(expectedSlotIds, config);
    const gate = gateCompletePartialSet(
      await readSlotRows(invocationId), slotIds, limit, nowMs(), effectiveByteLimit,
    );
    if (!gate.complete) throw createReduceIncompleteFailure(gate.reason, invocationId);
    return gate;
  }

  async function publishFinalSnapshot(invocationId, resultJson, witness) {
    if (!isNonEmptyString(invocationId) || typeof resultJson !== 'string') {
      throw new TypeError(CALL_CELL_REDUCE_ARGUMENT_MESSAGE.PUBLISH_SNAPSHOT_REQUIRES);
    }
    const witnessJson = JSON.stringify(witness ?? null);
    const computedAt = nowMs();
    await executeAttributed(PHASE.PUBLISH_FINAL, OP.WRITE,
      `UPDATE ${config.resultTable} SET result_json = ${sqlLiteral(resultJson)}, ` +
      `computed_at = ${computedAt}, ${RESULT_SNAPSHOT_WITNESS_COLUMN} = ${sqlLiteral(witnessJson)} ` +
      `WHERE result_id = ${sqlLiteral(invocationId)}`);
    return {computedAt, witness};
  }

  function parseResultSnapshotWitness(value, expectedSlotIds, limit) {
    const slotIds = normalizeExpectedSlotIds(expectedSlotIds, config);
    if (value === undefined || value === null || value === '') {
      return {state: CALL_CELL_REDUCE_SNAPSHOT_STATE.UNAVAILABLE};
    }
    let parsed;
    try {
      parsed = typeof value === 'string' ? JSON.parse(value) : value;
    } catch {
      return {state: CALL_CELL_REDUCE_SNAPSHOT_STATE.INVALID};
    }
    const headerValid = parsed && typeof parsed === 'object' &&
      parsed.schemaVersion === RESULT_SNAPSHOT_SCHEMA_VERSION &&
      Array.isArray(parsed.slots) && parsed.slots.length === slotIds.length;
    if (!headerValid) return {state: CALL_CELL_REDUCE_SNAPSHOT_STATE.INVALID};
    const slots = parseWitnessSlotEntries(parsed.slots, slotIds, limit);
    if (!slots) return {state: CALL_CELL_REDUCE_SNAPSHOT_STATE.INVALID};
    return {
      state: CALL_CELL_REDUCE_SNAPSHOT_STATE.AVAILABLE,
      schemaVersion: RESULT_SNAPSHOT_SCHEMA_VERSION, slots,
    };
  }
  return Object.freeze({
    acquireReduceLease, parseResultSnapshotWitness, publishFinalSnapshot,
    publishPartial, readResultRow, readSlotRows, reclaimExpiredCoordination,
    releaseReduceLease, resolveCompletePartialSet, seedInvocation, updateResultWitness,
  });
}
export {
  CALL_CELL_REDUCE_INCOMPLETE_REASON, CALL_CELL_REDUCE_SNAPSHOT_STATE,
  createCallCellReduceCoordinator,
};

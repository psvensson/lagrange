/**
 * Pure canonical predicates, normalization, semantic row fingerprinting,
 * single-pass reservation aggregation, and work-count counters for storage
 * capacity accounting.
 */

import {
  COLUMN,
  SERVICE_TYPE,
  TABLES,
  isPartitionCleanupServiceRow,
} from '../constants/index.js';
import {
  getSystemCachePrimaryKeyField,
  hasSystemCacheKeyDescriptor,
} from '../cache/system-cache-key-descriptor.js';
import {ReplicaStatus} from './replica-status.js';
import {
  isTerminalReplicaOperationRecord,
} from './replica-operation-progress.js';
import {
  PRESSURE_STATE,
  RESERVATION_STATUS,
} from './storage-capacity-constants.js';

const CAPACITY_SOURCE_TABLES = Object.freeze([
  TABLES.NODES,
  TABLES.PARTITIONS,
  TABLES.SERVICES,
  TABLES.STORAGE_RESERVATIONS,
  TABLES.REPLICA_OPERATIONS,
]);

const ROW_ABSENT = '__absent__';
const NODE_NO_BUDGET = '__no_budget__';
const EXPIRES_NON_FINITE = 'nan';
const DEFAULT_AMPLIFICATION = 1;
const ZERO_BYTES = 0;

function createCapacityWorkCounts() {
  return {
    aggregateFullRebuilds: 0,
    aggregateComponentRebuilds: 0,
    aggregateCacheHits: 0,
    sourceSemanticNoops: 0,
    joinServiceRowsVisited: 0,
    joinReservationRowsVisited: 0,
    deadlineReservationRowsVisited: 0,
    timerNodeRecordsVisited: 0,
    projectionBuilds: 0,
    projectionExactChanges: 0,
    projectionReadinessChanges: 0,
    sourceRevisionGapRebuilds: 0,
  };
}

function shouldCountServiceForCapacity(service) {
  const status = service?.[COLUMN.STATUS];
  return !isPartitionCleanupServiceRow(service) &&
    status !== ReplicaStatus.REMOVED;
}

function normalizeNodeBudgetBytes(nodeRow) {
  const budgetBytes = Number(nodeRow?.[COLUMN.STORAGE_BUDGET_BYTES]);
  return Number.isFinite(budgetBytes) && budgetBytes > ZERO_BYTES ?
    Math.floor(budgetBytes) : null;
}

function normalizePartitionSizeBytes(partitionRow) {
  const sizeBytes = Number(partitionRow?.[COLUMN.SIZE_BYTES]);
  return Number.isFinite(sizeBytes) && sizeBytes > ZERO_BYTES ?
    Math.floor(sizeBytes) : ZERO_BYTES;
}

function isFutureCapacityDeadline(value, nowMs) {
  return Number.isSafeInteger(value) && value > nowMs;
}

function isLiveReservationOperation(operationId, liveOperationIds) {
  return Boolean(operationId && liveOperationIds?.has(operationId));
}

function hasPositiveEstimatedBytes(reservation) {
  const estimatedBytes = Number(reservation?.[COLUMN.ESTIMATED_BYTES]);
  return Number.isFinite(estimatedBytes) && estimatedBytes > ZERO_BYTES;
}

function readFutureCapacityReservationExpiry(
  reservation,
  nodeId,
  liveOperationIds,
  nowMs,
) {
  if (reservation?.[COLUMN.TARGET_NODE_ID] !== nodeId) return null;
  // storage_reservations.status is NOT NULL: only an explicit ACTIVE counts.
  if (reservation?.[COLUMN.STATUS] !== RESERVATION_STATUS.ACTIVE) return null;
  const expiresAt = Number(reservation?.[COLUMN.EXPIRES_AT]);
  if (!isFutureCapacityDeadline(expiresAt, nowMs)) return null;
  const operationId = reservation?.[COLUMN.OPERATION_ID];
  if (isLiveReservationOperation(operationId, liveOperationIds)) return null;
  return hasPositiveEstimatedBytes(reservation) ? expiresAt : null;
}

function resolveAmplificationMultiplier(reservation) {
  const amplification = Number(reservation?.[COLUMN.AMPLIFICATION_FACTOR]);
  return Number.isFinite(amplification) && amplification > ZERO_BYTES ?
    amplification : DEFAULT_AMPLIFICATION;
}

function resolveActiveReservationAccounting(reservation) {
  if (reservation?.[COLUMN.STATUS] !== RESERVATION_STATUS.ACTIVE) {
    return null;
  }
  const nodeId = reservation?.[COLUMN.TARGET_NODE_ID];
  const estimatedBytes = Number(reservation?.[COLUMN.ESTIMATED_BYTES]);
  if (!nodeId || !Number.isFinite(estimatedBytes) ||
      estimatedBytes <= ZERO_BYTES) {
    return null;
  }
  const multiplier = resolveAmplificationMultiplier(reservation);
  return {
    nodeId,
    reservedBytes: Math.ceil(estimatedBytes * multiplier),
    expiresAt: Number(reservation?.[COLUMN.EXPIRES_AT]),
    operationId: reservation?.[COLUMN.OPERATION_ID] || '',
  };
}

function updateEarliestDeadline(deadlineByNodeId, nodeId, expiresAt) {
  const existing = deadlineByNodeId.get(nodeId);
  if (existing === undefined || expiresAt < existing) {
    deadlineByNodeId.set(nodeId, expiresAt);
  }
}

function recordFutureReservationExpiry(
  entry,
  nowMs,
  nextCapacityChangeAtMsByNodeId,
  nextExpiryAtMs,
) {
  if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= nowMs) {
    return nextExpiryAtMs;
  }
  if (Number.isSafeInteger(entry.expiresAt)) {
    updateEarliestDeadline(
      nextCapacityChangeAtMsByNodeId,
      entry.nodeId,
      entry.expiresAt,
    );
  }
  return nextExpiryAtMs === null || entry.expiresAt < nextExpiryAtMs ?
    entry.expiresAt : nextExpiryAtMs;
}

function aggregateReservedCapacity(reservations, liveOperationIds, nowMs) {
  const reservedBytesByNode = new Map();
  const nextCapacityChangeAtMsByNodeId = new Map();
  let nextExpiryAtMs = null;
  for (const reservation of reservations) {
    const entry = resolveActiveReservationAccounting(reservation);
    if (!entry) continue;
    const operationLive = isLiveReservationOperation(
      entry.operationId,
      liveOperationIds,
    );
    if (!operationLive && Number.isFinite(entry.expiresAt) &&
        entry.expiresAt <= nowMs) {
      continue;
    }
    const current = reservedBytesByNode.get(entry.nodeId) || ZERO_BYTES;
    reservedBytesByNode.set(entry.nodeId, current + entry.reservedBytes);
    if (!operationLive) {
      nextExpiryAtMs = recordFutureReservationExpiry(
        entry,
        nowMs,
        nextCapacityChangeAtMsByNodeId,
        nextExpiryAtMs,
      );
    }
  }
  return {
    reservedBytesByNode,
    nextCapacityChangeAtMsByNodeId,
    nextExpiryAtMs,
  };
}

function readCapacitySourceRowKey(tableName, record) {
  if (!record || !hasSystemCacheKeyDescriptor(tableName)) return null;
  const field = getSystemCachePrimaryKeyField(tableName);
  const value = record[field];
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      value === '') {
    return null;
  }
  return `${typeof value}:${String(value)}`;
}

function computeNodeFingerprint(record) {
  if (!record || !record[COLUMN.NODE_ID]) return ROW_ABSENT;
  const budget = normalizeNodeBudgetBytes(record);
  return budget === null ? NODE_NO_BUDGET : budget;
}

function computePartitionFingerprint(record) {
  if (!record || !record[COLUMN.PARTITION_ID]) return ZERO_BYTES;
  return normalizePartitionSizeBytes(record);
}

function computeServiceFingerprint(record) {
  if (!record || !shouldCountServiceForCapacity(record)) return ROW_ABSENT;
  const nodeId = record[COLUMN.NODE_ID];
  if (!nodeId) return ROW_ABSENT;
  const nodeText = String(nodeId);
  const rawType = record[COLUMN.SERVICE_TYPE];
  const entityType = String(rawType || SERVICE_TYPE.PARTITION);
  const payloadPartitionId = rawType === SERVICE_TYPE.PARTITION ?
    String(record[COLUMN.PARTITION_ID] || '') : '';
  return `${nodeText.length}:${nodeText}|` +
    `${entityType.length}:${entityType}|${payloadPartitionId}`;
}

function computeReservationFingerprint(record) {
  const entry = resolveActiveReservationAccounting(record);
  if (!entry) return ROW_ABSENT;
  const nodeText = String(entry.nodeId);
  const expiresKey = Number.isFinite(entry.expiresAt) ?
    String(entry.expiresAt) : EXPIRES_NON_FINITE;
  return `${nodeText.length}:${nodeText}|${entry.reservedBytes}|` +
    `${expiresKey}|${String(entry.operationId)}`;
}

function computeOperationFingerprint(record) {
  if (!record || isTerminalReplicaOperationRecord(record)) return '';
  return record[COLUMN.OPERATION_ID] || '';
}

const FINGERPRINT_COMPUTERS = Object.freeze({
  [TABLES.NODES]: computeNodeFingerprint,
  [TABLES.PARTITIONS]: computePartitionFingerprint,
  [TABLES.SERVICES]: computeServiceFingerprint,
  [TABLES.STORAGE_RESERVATIONS]: computeReservationFingerprint,
  [TABLES.REPLICA_OPERATIONS]: computeOperationFingerprint,
});

function computeCapacityRowFingerprint(tableName, record) {
  const compute = FINGERPRINT_COMPUTERS[tableName];
  return compute ? compute(record) : ROW_ABSENT;
}

function isCapacityRowSemanticChange(tableName, previousRecord, currentRecord) {
  return computeCapacityRowFingerprint(tableName, previousRecord) !==
    computeCapacityRowFingerprint(tableName, currentRecord);
}

function defaultAbsentFingerprint(tableName) {
  if (tableName === TABLES.PARTITIONS) return ZERO_BYTES;
  if (tableName === TABLES.REPLICA_OPERATIONS) return '';
  return ROW_ABSENT;
}

function readRowDirectNodeId(tableName, record) {
  if (!record) return '';
  if (tableName === TABLES.NODES || tableName === TABLES.SERVICES) {
    return typeof record[COLUMN.NODE_ID] === 'string' ?
      record[COLUMN.NODE_ID] : '';
  }
  if (tableName === TABLES.STORAGE_RESERVATIONS) {
    return typeof record[COLUMN.TARGET_NODE_ID] === 'string' ?
      record[COLUMN.TARGET_NODE_ID] : '';
  }
  return '';
}

function readRowOperationId(record) {
  const value = record?.[COLUMN.OPERATION_ID];
  return typeof value === 'string' ? value : '';
}

function nextGeneration(previous) {
  if (previous === undefined || previous === null) return 1;
  return Number.isSafeInteger(previous) && previous >= ZERO_BYTES &&
    previous < Number.MAX_SAFE_INTEGER ? previous + 1 : Number.MAX_SAFE_INTEGER;
}

function hasPositiveBudget(capacity) {
  const budgetBytes = Number(capacity?.budgetBytes);
  return Number.isFinite(budgetBytes) && budgetBytes > ZERO_BYTES;
}

function canAdmitPlacementCapacity(capacity) {
  if (!capacity || !hasPositiveBudget(capacity)) return false;
  return capacity.pressureState !== PRESSURE_STATE.HARD &&
    capacity.pressureState !== PRESSURE_STATE.EXHAUSTED;
}

function readinessCapacitySemanticsChanged(previous, current) {
  if (!previous || !current) return true;
  const left = previous.capacity;
  const right = current.capacity;
  if (!left || !right) return left !== right;
  return left.nodeId !== right.nodeId ||
    hasPositiveBudget(left) !== hasPositiveBudget(right) ||
    left.pressureState !== right.pressureState ||
    canAdmitPlacementCapacity(left) !== canAdmitPlacementCapacity(right);
}

function capacityProjectionChanged(previous, current) {
  if (!previous || !current) return true;
  const left = previous.capacity;
  const right = current.capacity;
  if (!left || !right) return left !== right;
  return left.nodeId !== right.nodeId ||
    left.budgetBytes !== right.budgetBytes ||
    left.usedBytes !== right.usedBytes ||
    left.reservedBytes !== right.reservedBytes ||
    left.availableBytes !== right.availableBytes ||
    left.utilizationPercent !== right.utilizationPercent ||
    left.pressureState !== right.pressureState;
}

function resolveRecordGeneration(previousGeneration, changed) {
  return changed ? nextGeneration(previousGeneration) : previousGeneration;
}

function buildNodeProjectionRecord(previous, projection) {
  const previousProjection = previous ? previous.projection : null;
  const changed = capacityProjectionChanged(previousProjection, projection);
  const readinessSemanticChanged = readinessCapacitySemanticsChanged(
    previousProjection,
    projection,
  );
  const current = Object.freeze({
    generation: resolveRecordGeneration(previous?.generation, changed),
    readinessGeneration: resolveRecordGeneration(
      previous?.readinessGeneration,
      readinessSemanticChanged,
    ),
    projection,
  });
  return {changed, readinessSemanticChanged, current};
}

export {
  CAPACITY_SOURCE_TABLES,
  aggregateReservedCapacity,
  buildNodeProjectionRecord,
  computeCapacityRowFingerprint,
  createCapacityWorkCounts,
  defaultAbsentFingerprint,
  isCapacityRowSemanticChange,
  normalizeNodeBudgetBytes,
  normalizePartitionSizeBytes,
  readCapacitySourceRowKey,
  readFutureCapacityReservationExpiry,
  readRowDirectNodeId,
  readRowOperationId,
  shouldCountServiceForCapacity,
};

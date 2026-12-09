/**
 * Synchronous 3-domain storage capacity aggregate state owned by
 * StorageCapacityAccountingService.
 */

import {
  CDC_OPERATION,
  COLUMN,
  TABLES,
} from '../constants/index.js';
import {
  CAPACITY_SOURCE_TABLES,
  aggregateReservedCapacity,
  computeCapacityRowFingerprint,
  defaultAbsentFingerprint,
  readCapacitySourceRowKey,
  readRowDirectNodeId,
  readRowOperationId,
} from './storage-capacity-semantic-classification.js';

const CAPACITY_DOMAIN = Object.freeze({
  BUDGETS: 'budgets',
  USED: 'used',
  RESERVED: 'reserved',
});

const TABLE_TO_DOMAIN = Object.freeze({
  [TABLES.NODES]: CAPACITY_DOMAIN.BUDGETS,
  [TABLES.PARTITIONS]: CAPACITY_DOMAIN.USED,
  [TABLES.SERVICES]: CAPACITY_DOMAIN.USED,
  [TABLES.STORAGE_RESERVATIONS]: CAPACITY_DOMAIN.RESERVED,
  [TABLES.REPLICA_OPERATIONS]: CAPACITY_DOMAIN.RESERVED,
});

const ZERO_VERSION = 0;

function readSyncTableVersions(cache) {
  const nodesVersion = cache?.getTableMutationVersion?.(TABLES.NODES);
  if (!Number.isSafeInteger(nodesVersion) || nodesVersion < ZERO_VERSION) {
    return null;
  }
  const versions = {
    [TABLES.NODES]: nodesVersion,
    [TABLES.PARTITIONS]: cache.getTableMutationVersion(TABLES.PARTITIONS),
    [TABLES.SERVICES]: cache.getTableMutationVersion(TABLES.SERVICES),
    [TABLES.STORAGE_RESERVATIONS]:
      cache.getTableMutationVersion(TABLES.STORAGE_RESERVATIONS),
    [TABLES.REPLICA_OPERATIONS]:
      cache.getTableMutationVersion(TABLES.REPLICA_OPERATIONS),
  };
  for (const tableName of CAPACITY_SOURCE_TABLES) {
    const version = versions[tableName];
    if (!Number.isSafeInteger(version) || version < ZERO_VERSION) return null;
  }
  return versions;
}

function addIndexedRowKey(indexMap, joinId, rowKey) {
  if (!joinId) return;
  let keys = indexMap.get(joinId);
  if (!keys) {
    keys = new Set();
    indexMap.set(joinId, keys);
  }
  keys.add(rowKey);
}

function removeIndexedRowKey(indexMap, joinId, rowKey) {
  if (!joinId) return;
  const keys = indexMap.get(joinId);
  if (!keys) return;
  keys.delete(rowKey);
  if (keys.size === 0) indexMap.delete(joinId);
}

function updateIndexedRowKey(indexMap, rowKey, previousJoinId, nextJoinId) {
  if (previousJoinId === nextJoinId) return;
  removeIndexedRowKey(indexMap, previousJoinId, rowKey);
  addIndexedRowKey(indexMap, nextJoinId, rowKey);
}

function buildTableShadowFingerprints(tableName, rows) {
  const fingerprints = new Map();
  const nodeIdByKey = tableName === TABLES.SERVICES ||
    tableName === TABLES.STORAGE_RESERVATIONS ? new Map() : null;
  const operationIdByKey = tableName === TABLES.STORAGE_RESERVATIONS ?
    new Map() : null;
  const reservationKeysByOperationId =
    tableName === TABLES.STORAGE_RESERVATIONS ? new Map() : null;
  for (const row of rows) {
    const key = readCapacitySourceRowKey(tableName, row);
    if (key === null) continue;
    fingerprints.set(key, computeCapacityRowFingerprint(tableName, row));
    if (nodeIdByKey) {
      const nodeId = readRowDirectNodeId(tableName, row);
      if (nodeId) nodeIdByKey.set(key, nodeId);
    }
    if (operationIdByKey) {
      const operationId = readRowOperationId(row);
      if (operationId) {
        operationIdByKey.set(key, operationId);
        addIndexedRowKey(reservationKeysByOperationId, operationId, key);
      }
    }
  }
  return {
    fingerprints,
    nodeIdByKey,
    operationIdByKey,
    reservationKeysByOperationId,
  };
}

function isWriteCdcOperation(operation) {
  return operation === CDC_OPERATION.INSERT ||
    operation === CDC_OPERATION.UPDATE ||
    operation === CDC_OPERATION.UPSERT;
}

class StorageCapacitySyncAggregateState {
  constructor(service, workCounts) {
    this.service = service;
    this.workCounts = workCounts;
    this.state = null;
    this.attachedCache = null;
    this.lastSourceRef = undefined;
    this.lastConfigIdentity = undefined;
    this.revisionGapEpoch = 0;
    this.applyDirtySequence = 0;
    this.globalApplyDirtyEpoch = 0;
    this.nodeApplyDirtyEpochByNodeId = new Map();
    this.applyListener = (tableName, operation, record, metadata) => {
      this.handleCacheApply(tableName, operation, record, metadata);
    };
  }

  syncCacheObserver(cache) {
    if (this.attachedCache === cache) return;
    this.detachCacheObserver();
    if (!cache || !cache.onCacheApplyChange || !cache.offCacheApplyChange) {
      return;
    }
    cache.onCacheApplyChange(this.applyListener);
    this.attachedCache = cache;
  }

  detachCacheObserver() {
    if (!this.attachedCache) return;
    this.attachedCache.offCacheApplyChange(this.applyListener);
    this.attachedCache = null;
  }

  hasApplyObserverAttached() {
    return Boolean(
      this.attachedCache && this.attachedCache === this.service.systemTableCache,
    );
  }

  bumpGlobalApplyEpoch() {
    this.applyDirtySequence += 1;
    this.globalApplyDirtyEpoch = this.applyDirtySequence;
    return this.applyDirtySequence;
  }

  markNodeApplyDirty(nodeId, epoch) {
    if (!nodeId) return;
    this.nodeApplyDirtyEpochByNodeId.set(nodeId, epoch);
  }

  reset() {
    this.state = null;
    this.nodeApplyDirtyEpochByNodeId.clear();
    this.revisionGapEpoch += 1;
    this.bumpGlobalApplyEpoch();
  }

  syncSourceAndConfigIdentity() {
    const sourceRef = this.service.systemTableCache;
    const configIdentity = this.service.readCapacityConfigIdentity();
    const initialized = this.lastSourceRef !== undefined ||
      this.lastConfigIdentity !== undefined;
    if (initialized &&
        (this.lastSourceRef !== sourceRef ||
          this.lastConfigIdentity !== configIdentity)) {
      this.reset();
    }
    this.lastSourceRef = sourceRef;
    this.lastConfigIdentity = configIdentity;
    return {sourceRef, configIdentity};
  }

  readCurrentApplyEpoch() {
    return this.applyDirtySequence;
  }

  readSourceRevisionGapEpoch(pendingNonApplyTable = null) {
    const {sourceRef} = this.syncSourceAndConfigIdentity();
    if (this.state) {
      const observedVersions = readSyncTableVersions(sourceRef);
      if (observedVersions) {
        this.reconcileObservedVersions(observedVersions, pendingNonApplyTable);
      }
    }
    return this.revisionGapEpoch;
  }

  readNodeRequiredApplyEpoch(nodeId) {
    this.readSourceRevisionGapEpoch();
    const nodeEpoch = nodeId ?
      (this.nodeApplyDirtyEpochByNodeId.get(nodeId) || ZERO_VERSION) :
      ZERO_VERSION;
    return nodeEpoch > this.globalApplyDirtyEpoch ?
      nodeEpoch : this.globalApplyDirtyEpoch;
  }

  markTableGap(state, tableName, observedVersion) {
    const domain = TABLE_TO_DOMAIN[tableName];
    state.dirtyDomains[domain] = true;
    state.dirtyTables.add(tableName);
    const alreadyNoted = state.notedGapVersions[tableName] === observedVersion;
    state.revisionGapTables.add(tableName);
    if (!alreadyNoted) {
      state.notedGapVersions[tableName] = observedVersion;
      this.revisionGapEpoch += 1;
      this.bumpGlobalApplyEpoch();
    }
  }

  reconcileObservedVersions(observedVersions, pendingNonApplyTable = null) {
    const state = this.state;
    if (!state) return;
    for (const tableName of CAPACITY_SOURCE_TABLES) {
      const observed = observedVersions[tableName];
      const applied = state.appliedVersions[tableName];
      if (observed === applied) continue;
      if (tableName === pendingNonApplyTable && observed === applied + 1) {
        continue;
      }
      this.markTableGap(state, tableName, observed);
    }
  }

  handleCacheApply(tableName, operation, record, metadata) {
    if (!Object.hasOwn(TABLE_TO_DOMAIN, tableName)) return;
    const state = this.state;
    if (!state || state.sourceRef !== this.service.systemTableCache) return;
    const revision = metadata?.tableMutationRevision;
    const currentVersion = state.appliedVersions[tableName];
    if (Number.isSafeInteger(revision) && revision <= currentVersion) return;
    if (!Number.isSafeInteger(revision) || revision !== currentVersion + 1) {
      this.markTableGap(state, tableName, revision ?? -1);
      return;
    }
    this.applyContiguousRowDelta(state, tableName, operation, record, revision);
  }

  applyContiguousRowDelta(state, tableName, operation, record, revision) {
    const key = readCapacitySourceRowKey(tableName, record);
    const isDelete = operation === CDC_OPERATION.DELETE;
    if (key === null || (!isDelete && !isWriteCdcOperation(operation))) {
      this.markTableGap(state, tableName, revision);
      return;
    }
    const fingerprints = state.shadowFingerprintsByTable.get(tableName);
    const absentFp = defaultAbsentFingerprint(tableName);
    const previousFp = fingerprints.has(key) ? fingerprints.get(key) : absentFp;
    const nextFp = isDelete ?
      absentFp : computeCapacityRowFingerprint(tableName, record);
    const nodeMap = state.shadowNodeIdByTable.get(tableName) || null;
    const previousNodeId = nodeMap ? (nodeMap.get(key) || '') : '';
    const nextNodeId = isDelete ? '' : readRowDirectNodeId(tableName, record);
    this.commitShadowFingerprint(
      state,
      tableName,
      key,
      isDelete,
      nextFp,
      nextNodeId,
      isDelete ? '' : readRowOperationId(record),
    );
    state.appliedVersions[tableName] = revision;
    if (previousFp === nextFp) {
      this.workCounts.sourceSemanticNoops += 1;
      return {classified: true, semanticChanged: false};
    }
    this.markSemanticDomainAndNodesDirty(
      state,
      tableName,
      record,
      previousNodeId,
      nextNodeId,
    );
    return {classified: true, semanticChanged: true};
  }

  commitShadowFingerprint(
    state,
    tableName,
    key,
    isDelete,
    nextFp,
    nextNodeId,
    nextOperationId,
  ) {
    const fingerprints = state.shadowFingerprintsByTable.get(tableName);
    const nodeMap = state.shadowNodeIdByTable.get(tableName) || null;
    if (isDelete) {
      fingerprints.delete(key);
      nodeMap?.delete(key);
    } else {
      fingerprints.set(key, nextFp);
      if (nodeMap) {
        if (nextNodeId) {
          nodeMap.set(key, nextNodeId);
        } else {
          nodeMap.delete(key);
        }
      }
    }
    if (tableName === TABLES.STORAGE_RESERVATIONS) {
      this.commitReservationOperationIndex(state, key, nextOperationId);
    }
  }

  commitReservationOperationIndex(state, key, nextOperationId) {
    const previousOperationId =
      state.shadowReservationOperationIdByKey.get(key) || '';
    if (nextOperationId) {
      state.shadowReservationOperationIdByKey.set(key, nextOperationId);
    } else {
      state.shadowReservationOperationIdByKey.delete(key);
    }
    updateIndexedRowKey(
      state.shadowReservationKeysByOperationId,
      key,
      previousOperationId,
      nextOperationId,
    );
  }

  markSemanticDomainAndNodesDirty(
    state,
    tableName,
    record,
    previousNodeId,
    nextNodeId,
  ) {
    const domain = TABLE_TO_DOMAIN[tableName];
    state.dirtyDomains[domain] = true;
    state.dirtyTables.add(tableName);
    const epoch = this.applyDirtySequence + 1;
    this.applyDirtySequence = epoch;
    if (tableName === TABLES.NODES) {
      this.markNodeApplyDirty(readRowDirectNodeId(tableName, record), epoch);
      return;
    }
    if (tableName === TABLES.SERVICES ||
        tableName === TABLES.STORAGE_RESERVATIONS) {
      this.markNodeApplyDirty(previousNodeId, epoch);
      this.markNodeApplyDirty(nextNodeId, epoch);
      return;
    }
    if (tableName === TABLES.PARTITIONS) {
      this.markPartitionAffectedNodesDirty(record, epoch);
      return;
    }
    this.markOperationAffectedNodesDirty(record, epoch);
  }

  markPartitionAffectedNodesDirty(record, epoch) {
    const partitionId = record?.[COLUMN.PARTITION_ID];
    const cache = this.service.systemTableCache;
    if (!partitionId || !cache?.servicesForPartition) {
      this.globalApplyDirtyEpoch = epoch;
      return;
    }
    const services = cache.servicesForPartition(partitionId);
    for (let index = 0; index < services.length; index += 1) {
      this.markNodeApplyDirty(services[index]?.[COLUMN.NODE_ID], epoch);
    }
  }

  markOperationAffectedNodesDirty(record, epoch) {
    const operationId = record?.[COLUMN.OPERATION_ID];
    const state = this.state;
    if (!operationId || !state?.shadowReservationKeysByOperationId) {
      this.globalApplyDirtyEpoch = epoch;
      return;
    }
    const rowKeys = state.shadowReservationKeysByOperationId.get(operationId);
    if (!rowKeys) return;
    const nodeMap = state.shadowNodeIdByTable.get(TABLES.STORAGE_RESERVATIONS);
    for (const rowKey of rowKeys) {
      this.markNodeApplyDirty(nodeMap?.get(rowKey), epoch);
    }
  }

  recordClassifiedSourceDelta(tableName, operation, record) {
    const state = this.state;
    if (!state || state.sourceRef !== this.service.systemTableCache) {
      return null;
    }
    const observed = this.service.systemTableCache
      ?.getTableMutationVersion?.(tableName);
    if (!Number.isSafeInteger(observed) ||
        observed !== state.appliedVersions[tableName] + 1) {
      return null;
    }
    return this.applyContiguousRowDelta(
      state,
      tableName,
      operation,
      record,
      observed,
    );
  }

  buildBudgetsDomain(nodes, rebuildShadow) {
    const nodesById = new Map();
    for (const row of nodes) {
      const id = row?.[COLUMN.NODE_ID];
      if (id) nodesById.set(id, row);
    }
    const shadow = rebuildShadow ?
      buildTableShadowFingerprints(TABLES.NODES, nodes) : null;
    return {nodesById, shadow};
  }

  buildUsedDomain(partitions, services, previousPartitionSizes, rebuildFlags) {
    const partitionSizes = partitions !== null ?
      this.service.buildPartitionSizeMap(partitions) : previousPartitionSizes;
    const usedBytesByNode = this.service.calculateUsedBytes(
      services,
      partitionSizes,
    );
    const partitionsShadow = rebuildFlags.partitions && partitions !== null ?
      buildTableShadowFingerprints(TABLES.PARTITIONS, partitions) : null;
    const servicesShadow = rebuildFlags.services ?
      buildTableShadowFingerprints(TABLES.SERVICES, services) : null;
    return {partitionSizes, usedBytesByNode, partitionsShadow, servicesShadow};
  }

  buildReservedDomain(
    reservations,
    operations,
    previousLiveOperationIds,
    nowMs,
    rebuildFlags,
  ) {
    const liveOperationIds = operations !== null ?
      this.service.buildLiveOperationIds(operations) : previousLiveOperationIds;
    const aggregated = aggregateReservedCapacity(
      reservations,
      liveOperationIds,
      nowMs,
    );
    const reservationsShadow = rebuildFlags.reservations ?
      buildTableShadowFingerprints(TABLES.STORAGE_RESERVATIONS, reservations) :
      null;
    const operationsShadow = rebuildFlags.operations && operations !== null ?
      buildTableShadowFingerprints(TABLES.REPLICA_OPERATIONS, operations) :
      null;
    return {
      liveOperationIds,
      reservedBytesByNode: aggregated.reservedBytesByNode,
      nextCapacityChangeAtMsByNodeId: aggregated.nextCapacityChangeAtMsByNodeId,
      nextExpiryAtMs: aggregated.nextExpiryAtMs,
      nowMs,
      reservationsShadow,
      operationsShadow,
    };
  }

  buildFullState(sourceRef, configIdentity, observedVersions, nowMs) {
    const nodes = this.service.getSystemTableRowsSync(TABLES.NODES);
    const partitions = this.service.getSystemTableRowsSync(TABLES.PARTITIONS);
    const services = this.service.getSystemTableRowsSync(TABLES.SERVICES);
    const reservations =
      this.service.getSystemTableRowsSync(TABLES.STORAGE_RESERVATIONS);
    const operations =
      this.service.getSystemTableRowsSync(TABLES.REPLICA_OPERATIONS);
    const withShadows = observedVersions !== null;
    const budgets = this.buildBudgetsDomain(nodes, withShadows);
    const used = this.buildUsedDomain(
      partitions,
      services,
      null,
      {partitions: withShadows, services: withShadows},
    );
    const reserved = this.buildReservedDomain(
      reservations,
      operations,
      null,
      nowMs,
      {reservations: withShadows, operations: withShadows},
    );
    this.workCounts.aggregateFullRebuilds += 1;
    const state = {
      sourceRef,
      configIdentity,
      appliedVersions: observedVersions ? {...observedVersions} : null,
      dirtyDomains: {budgets: false, used: false, reserved: false},
      dirtyTables: new Set(),
      revisionGapTables: new Set(),
      notedGapVersions: {},
      shadowFingerprintsByTable: withShadows ? new Map([
        [TABLES.NODES, budgets.shadow.fingerprints],
        [TABLES.PARTITIONS, used.partitionsShadow.fingerprints],
        [TABLES.SERVICES, used.servicesShadow.fingerprints],
        [TABLES.STORAGE_RESERVATIONS, reserved.reservationsShadow.fingerprints],
        [TABLES.REPLICA_OPERATIONS, reserved.operationsShadow.fingerprints],
      ]) : null,
      shadowNodeIdByTable: withShadows ? new Map([
        [TABLES.SERVICES, used.servicesShadow.nodeIdByKey],
        [TABLES.STORAGE_RESERVATIONS, reserved.reservationsShadow.nodeIdByKey],
      ]) : null,
      shadowReservationOperationIdByKey: withShadows ?
        reserved.reservationsShadow.operationIdByKey : null,
      shadowReservationKeysByOperationId: withShadows ?
        reserved.reservationsShadow.reservationKeysByOperationId : null,
      nodesById: budgets.nodesById,
      partitionSizes: used.partitionSizes,
      usedBytesByNode: used.usedBytesByNode,
      liveOperationIds: reserved.liveOperationIds,
      reservedBytesByNode: reserved.reservedBytesByNode,
      nextCapacityChangeAtMsByNodeId: reserved.nextCapacityChangeAtMsByNodeId,
      nextExpiryAtMs: reserved.nextExpiryAtMs,
      reservedNowMs: reserved.nowMs,
    };
    return state;
  }

  refreshBudgetsDomain(state, observedVersions) {
    const gapNodes = state.revisionGapTables.has(TABLES.NODES);
    const nodes = this.service.getSystemTableRowsSync(TABLES.NODES);
    const budgets = this.buildBudgetsDomain(nodes, gapNodes);
    state.nodesById = budgets.nodesById;
    if (gapNodes) {
      state.shadowFingerprintsByTable.set(
        TABLES.NODES,
        budgets.shadow.fingerprints,
      );
      state.revisionGapTables.delete(TABLES.NODES);
    }
    state.appliedVersions[TABLES.NODES] = observedVersions[TABLES.NODES];
    state.dirtyDomains.budgets = false;
    state.dirtyTables.delete(TABLES.NODES);
    delete state.notedGapVersions[TABLES.NODES];
  }

  refreshUsedDomain(state, observedVersions) {
    const gapPartitions = state.revisionGapTables.has(TABLES.PARTITIONS);
    const gapServices = state.revisionGapTables.has(TABLES.SERVICES);
    const needPartitions = gapPartitions ||
      state.dirtyTables.has(TABLES.PARTITIONS);
    const partitions = needPartitions ?
      this.service.getSystemTableRowsSync(TABLES.PARTITIONS) : null;
    const services = this.service.getSystemTableRowsSync(TABLES.SERVICES);
    const used = this.buildUsedDomain(
      partitions,
      services,
      state.partitionSizes,
      {partitions: gapPartitions, services: gapServices},
    );
    state.partitionSizes = used.partitionSizes;
    state.usedBytesByNode = used.usedBytesByNode;
    if (gapPartitions) {
      state.shadowFingerprintsByTable.set(
        TABLES.PARTITIONS,
        used.partitionsShadow.fingerprints,
      );
      state.revisionGapTables.delete(TABLES.PARTITIONS);
    }
    if (gapServices) {
      state.shadowFingerprintsByTable.set(
        TABLES.SERVICES,
        used.servicesShadow.fingerprints,
      );
      state.shadowNodeIdByTable.set(
        TABLES.SERVICES,
        used.servicesShadow.nodeIdByKey,
      );
      state.revisionGapTables.delete(TABLES.SERVICES);
    }
    state.appliedVersions[TABLES.PARTITIONS] =
      observedVersions[TABLES.PARTITIONS];
    state.appliedVersions[TABLES.SERVICES] = observedVersions[TABLES.SERVICES];
    state.dirtyDomains.used = false;
    state.dirtyTables.delete(TABLES.PARTITIONS);
    state.dirtyTables.delete(TABLES.SERVICES);
    delete state.notedGapVersions[TABLES.PARTITIONS];
    delete state.notedGapVersions[TABLES.SERVICES];
  }

  refreshReservedDomain(state, observedVersions, nowMs) {
    const gapReservations =
      state.revisionGapTables.has(TABLES.STORAGE_RESERVATIONS);
    const gapOperations =
      state.revisionGapTables.has(TABLES.REPLICA_OPERATIONS);
    const needOperations = gapOperations ||
      state.dirtyTables.has(TABLES.REPLICA_OPERATIONS);
    const operations = needOperations ?
      this.service.getSystemTableRowsSync(TABLES.REPLICA_OPERATIONS) : null;
    const reservations =
      this.service.getSystemTableRowsSync(TABLES.STORAGE_RESERVATIONS);
    const reserved = this.buildReservedDomain(
      reservations,
      operations,
      state.liveOperationIds,
      nowMs,
      {reservations: gapReservations, operations: gapOperations},
    );
    state.liveOperationIds = reserved.liveOperationIds;
    state.reservedBytesByNode = reserved.reservedBytesByNode;
    state.nextCapacityChangeAtMsByNodeId =
      reserved.nextCapacityChangeAtMsByNodeId;
    state.nextExpiryAtMs = reserved.nextExpiryAtMs;
    state.reservedNowMs = reserved.nowMs;
    if (gapReservations) {
      state.shadowFingerprintsByTable.set(
        TABLES.STORAGE_RESERVATIONS,
        reserved.reservationsShadow.fingerprints,
      );
      state.shadowNodeIdByTable.set(
        TABLES.STORAGE_RESERVATIONS,
        reserved.reservationsShadow.nodeIdByKey,
      );
      state.shadowReservationOperationIdByKey =
        reserved.reservationsShadow.operationIdByKey;
      state.shadowReservationKeysByOperationId =
        reserved.reservationsShadow.reservationKeysByOperationId;
      state.revisionGapTables.delete(TABLES.STORAGE_RESERVATIONS);
    }
    if (gapOperations) {
      state.shadowFingerprintsByTable.set(
        TABLES.REPLICA_OPERATIONS,
        reserved.operationsShadow.fingerprints,
      );
      state.revisionGapTables.delete(TABLES.REPLICA_OPERATIONS);
    }
    state.appliedVersions[TABLES.STORAGE_RESERVATIONS] =
      observedVersions[TABLES.STORAGE_RESERVATIONS];
    state.appliedVersions[TABLES.REPLICA_OPERATIONS] =
      observedVersions[TABLES.REPLICA_OPERATIONS];
    state.dirtyDomains.reserved = false;
    state.dirtyTables.delete(TABLES.STORAGE_RESERVATIONS);
    state.dirtyTables.delete(TABLES.REPLICA_OPERATIONS);
    delete state.notedGapVersions[TABLES.STORAGE_RESERVATIONS];
    delete state.notedGapVersions[TABLES.REPLICA_OPERATIONS];
  }

  needsReservedRefresh(state, nowMs) {
    if (state.dirtyDomains.reserved || nowMs < state.reservedNowMs) {
      return true;
    }
    return state.nextExpiryAtMs !== null && nowMs >= state.nextExpiryAtMs;
  }

  refreshHeldState(held, sourceRef, configIdentity, observedVersions, nowMs) {
    this.reconcileObservedVersions(observedVersions);
    const refreshBudgets = held.dirtyDomains.budgets;
    const refreshUsed = held.dirtyDomains.used;
    const refreshReserved = this.needsReservedRefresh(held, nowMs);
    if (!refreshBudgets && !refreshUsed && !refreshReserved) {
      this.workCounts.aggregateCacheHits += 1;
      return held;
    }
    if (held.revisionGapTables.size > 0) {
      this.workCounts.sourceRevisionGapRebuilds += 1;
    }
    if (refreshBudgets && refreshUsed && refreshReserved) {
      this.state = this.buildFullState(
        sourceRef,
        configIdentity,
        observedVersions,
        nowMs,
      );
      return this.state;
    }
    this.rebuildDirtyDomains(
      held,
      observedVersions,
      nowMs,
      refreshBudgets,
      refreshUsed,
      refreshReserved,
    );
    return held;
  }

  readState(nowMs) {
    const {sourceRef, configIdentity} = this.syncSourceAndConfigIdentity();
    const observedVersions = readSyncTableVersions(sourceRef);
    if (observedVersions === null) {
      if (this.state !== null) this.reset();
      return this.buildFullState(sourceRef, configIdentity, null, nowMs);
    }
    const held = this.state;
    if (!held) {
      this.state = this.buildFullState(
        sourceRef,
        configIdentity,
        observedVersions,
        nowMs,
      );
      return this.state;
    }
    return this.refreshHeldState(
      held,
      sourceRef,
      configIdentity,
      observedVersions,
      nowMs,
    );
  }

  rebuildDirtyDomains(
    state,
    observedVersions,
    nowMs,
    refreshBudgets,
    refreshUsed,
    refreshReserved,
  ) {
    if (refreshBudgets) {
      this.refreshBudgetsDomain(state, observedVersions);
      this.workCounts.aggregateComponentRebuilds += 1;
    }
    if (refreshUsed) {
      this.refreshUsedDomain(state, observedVersions);
      this.workCounts.aggregateComponentRebuilds += 1;
    }
    if (refreshReserved) {
      this.refreshReservedDomain(state, observedVersions, nowMs);
      this.workCounts.aggregateComponentRebuilds += 1;
    }
  }
}

export {StorageCapacitySyncAggregateState};

import {CDC_OPERATION, COLUMN, TABLES} from '../constants/index.js';
import {resolveTimeSource} from '../time/time-source.js';
import {
  copyDenseOwnDataRecordArray,
  copyStrictOwnDataRecord,
} from '../utils/strict-own-data.js';
import {PRESSURE_STATE} from './storage-capacity-constants.js';
import {
  CAPACITY_SOURCE_TABLES,
  createCapacityWorkCounts,
  isCapacityRowSemanticChange,
  readCapacitySourceRowKey,
} from './storage-capacity-semantic-classification.js';

const MapConstructor = Map;
const SetConstructor = Set;
const mapClear = Function.call.bind(Map.prototype.clear);
const mapDelete = Function.call.bind(Map.prototype.delete);
const mapForEach = Function.call.bind(Map.prototype.forEach);
const mapGet = Function.call.bind(Map.prototype.get);
const mapHas = Function.call.bind(Map.prototype.has);
const mapSet = Function.call.bind(Map.prototype.set);
const mathMax = Math.max;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const numberMaxSafeInteger = Number.MAX_SAFE_INTEGER;
const objectFreeze = Object.freeze;
const setAdd = Function.call.bind(Set.prototype.add);
const setClear = Function.call.bind(Set.prototype.clear);
const setDelete = Function.call.bind(Set.prototype.delete);
const setForEach = Function.call.bind(Set.prototype.forEach);

function nextGeneration(previous) {
  if (previous === undefined || previous === null) return 1;
  return numberIsSafeInteger(previous) && previous >= 0 &&
    previous < numberMaxSafeInteger ? previous + 1 : numberMaxSafeInteger;
}

const STORAGE_CAPACITY_NOW_MS_ERROR =
  'Storage capacity semantics require numeric nowMs';

function normalizeNowMs(value) {
  if (!numberIsSafeInteger(value) || value < 0) {
    throw new TypeError(STORAGE_CAPACITY_NOW_MS_ERROR);
  }
  return value;
}

function normalizeNodeId(value) {
  return typeof value === 'string' ? value : '';
}

function hasPositiveBudget(capacity) {
  const budgetBytes = Number(capacity?.budgetBytes);
  return numberIsFinite(budgetBytes) && budgetBytes > 0;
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
  const current = objectFreeze({
    generation: resolveRecordGeneration(previous?.generation, changed),
    readinessGeneration: resolveRecordGeneration(
      previous?.readinessGeneration,
      readinessSemanticChanged,
    ),
    projection,
  });
  return {changed, readinessSemanticChanged, current};
}

function copyRowsByKey(tableName, rows) {
  const copied = copyDenseOwnDataRecordArray(rows);
  if (!copied) return null;
  const byKey = new MapConstructor();
  for (let index = 0; index < copied.length; index += 1) {
    const key = readCapacitySourceRowKey(tableName, copied[index]);
    if (key === null || mapHas(byKey, key)) return null;
    mapSet(byKey, key, objectFreeze(copied[index]));
  }
  return byKey;
}

function appendNodeId(nodeIds, value) {
  const nodeId = normalizeNodeId(value);
  if (nodeId) setAdd(nodeIds, nodeId);
}

function readPartitionId(record) {
  const value = record?.[COLUMN.PARTITION_ID] ?? record?.partitionId;
  return typeof value === 'string' ? value : '';
}

function readOperationId(record) {
  const value = record?.[COLUMN.OPERATION_ID] ?? record?.operationId;
  return typeof value === 'string' ? value : '';
}

function addRowKeyToReverseIndex(indexMap, joinId, rowKey) {
  if (!joinId) return;
  let keys = mapGet(indexMap, joinId);
  if (!keys) {
    keys = new SetConstructor();
    mapSet(indexMap, joinId, keys);
  }
  setAdd(keys, rowKey);
}

function removeRowKeyFromReverseIndex(indexMap, joinId, rowKey) {
  if (!joinId) return;
  const keys = mapGet(indexMap, joinId);
  if (!keys) return;
  setDelete(keys, rowKey);
  if (keys.size === 0) mapDelete(indexMap, joinId);
}

function updateReverseIndex(indexMap, rowKey, previousJoinId, currentJoinId) {
  if (previousJoinId === currentJoinId) return;
  removeRowKeyFromReverseIndex(indexMap, previousJoinId, rowKey);
  addRowKeyToReverseIndex(indexMap, currentJoinId, rowKey);
}

function buildReverseIndex(rowsByKey, readJoinId) {
  const indexMap = new MapConstructor();
  if (!rowsByKey) return indexMap;
  mapForEach(rowsByKey, (row, rowKey) => {
    addRowKeyToReverseIndex(indexMap, readJoinId(row), rowKey);
  });
  return indexMap;
}

function collectDirectNodeIds(nodeIds, previousRecord, currentRecord) {
  appendNodeId(nodeIds, previousRecord?.[COLUMN.NODE_ID]);
  appendNodeId(nodeIds, currentRecord?.[COLUMN.NODE_ID]);
}

function collectReservationNodeIds(nodeIds, previousRecord, currentRecord) {
  appendNodeId(nodeIds, previousRecord?.[COLUMN.TARGET_NODE_ID]);
  appendNodeId(nodeIds, currentRecord?.[COLUMN.TARGET_NODE_ID]);
}

function collectJoinIds(previousRecord, currentRecord, readJoinId) {
  const joinIds = new SetConstructor();
  const previousId = readJoinId(previousRecord);
  const currentId = readJoinId(currentRecord);
  if (previousId) setAdd(joinIds, previousId);
  if (currentId) setAdd(joinIds, currentId);
  return joinIds;
}

function collectIndexedJoinNodeIds(
  nodeIds,
  joinIds,
  keysByJoinId,
  rowsByKey,
  readNodeId,
  onRowVisited,
) {
  if (!keysByJoinId || !rowsByKey) return;
  setForEach(joinIds, (joinId) => {
    const rowKeys = mapGet(keysByJoinId, joinId);
    if (!rowKeys) return;
    setForEach(rowKeys, (rowKey) => {
      const row = mapGet(rowsByKey, rowKey);
      if (!row) return;
      onRowVisited();
      appendNodeId(nodeIds, readNodeId(row));
    });
  });
}

function collectPartitionServiceNodeIds(
  nodeIds,
  previousRecord,
  currentRecord,
  sourceRowsByTable,
  serviceKeysByPartitionId,
  workCounts,
) {
  collectIndexedJoinNodeIds(
    nodeIds,
    collectJoinIds(previousRecord, currentRecord, readPartitionId),
    serviceKeysByPartitionId,
    mapGet(sourceRowsByTable, TABLES.SERVICES),
    (row) => row?.[COLUMN.NODE_ID],
    () => {
      workCounts.joinServiceRowsVisited += 1;
    },
  );
}

function collectOperationReservationNodeIds(
  nodeIds,
  previousRecord,
  currentRecord,
  sourceRowsByTable,
  reservationKeysByOperationId,
  workCounts,
) {
  collectIndexedJoinNodeIds(
    nodeIds,
    collectJoinIds(previousRecord, currentRecord, readOperationId),
    reservationKeysByOperationId,
    mapGet(sourceRowsByTable, TABLES.STORAGE_RESERVATIONS),
    (row) => row?.[COLUMN.TARGET_NODE_ID],
    () => {
      workCounts.joinReservationRowsVisited += 1;
    },
  );
}

function collectJoinedCapacityNodeIds(
  nodeIds,
  tableName,
  previousRecord,
  currentRecord,
  owner,
) {
  if (tableName === TABLES.NODES || tableName === TABLES.SERVICES) {
    collectDirectNodeIds(nodeIds, previousRecord, currentRecord);
    return;
  }
  if (tableName === TABLES.STORAGE_RESERVATIONS) {
    collectReservationNodeIds(nodeIds, previousRecord, currentRecord);
    return;
  }
  if (tableName === TABLES.PARTITIONS) {
    collectPartitionServiceNodeIds(
      nodeIds,
      previousRecord,
      currentRecord,
      owner.sourceRowsByTable,
      owner.serviceKeysByPartitionId,
      owner.workCounts,
    );
    return;
  }
  if (tableName === TABLES.REPLICA_OPERATIONS) {
    collectOperationReservationNodeIds(
      nodeIds,
      previousRecord,
      currentRecord,
      owner.sourceRowsByTable,
      owner.reservationKeysByOperationId,
      owner.workCounts,
    );
  }
}

class StorageCapacitySemanticProjectionOwner {
  constructor(options = {}) {
    this.service = options.service;
    this.workCounts = options.workCounts || createCapacityWorkCounts();
    this.tracksProjectionBuildsLocally = !options.workCounts;
    this.recordsByNodeId = new MapConstructor();
    this.appliedEpochByNodeId = new MapConstructor();
    this.listeners = new SetConstructor();
    this.pendingChangesBySequence = new MapConstructor();
    this.changeEnqueueSequence = 0;
    this.changeDispatchSequence = 0;
    this.dispatchingChanges = false;
    this.sourceRowsByTable = new MapConstructor();
    this.serviceKeysByPartitionId = new MapConstructor();
    this.reservationKeysByOperationId = new MapConstructor();
    this.shadowCacheRef = null;
    this.sourceShadowEstablished = false;
    this.timeSource = resolveTimeSource(options);
    this.now = () => this.timeSource.now();
    this.setTimeoutFn = (callback, delayMs) =>
      this.timeSource.setTimeout(callback, delayMs);
    this.clearTimeoutFn = (handle) => this.timeSource.clearTimeout(handle);
    this.timerHandle = null;
    this.timerDeadlineAtMs = null;
    this.timerRevision = 0;
    this.stopped = false;
    this.configure(options);
  }

  getDiagnostics() {
    return objectFreeze({...this.workCounts});
  }

  configure(options = {}) {
    if (this.stopped) return;
    this.clearTimer();
    if (options.timeSource && typeof options.timeSource.now === 'function') {
      this.timeSource = options.timeSource;
    }
    this.now = typeof options.now === 'function' ?
      options.now : () => this.timeSource.now();
    this.setTimeoutFn = typeof options.setTimeoutFn === 'function' ?
      options.setTimeoutFn :
      (callback, delayMs) => this.timeSource.setTimeout(callback, delayMs);
    this.clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ?
      options.clearTimeoutFn :
      (handle) => this.timeSource.clearTimeout(handle);
    this.resetSourceShadow();
    this.reprojectKnownNodes(normalizeNowMs(this.now()));
  }

  resetSourceShadow() {
    this.sourceRowsByTable = new MapConstructor();
    this.serviceKeysByPartitionId = new MapConstructor();
    this.reservationKeysByOperationId = new MapConstructor();
    this.shadowCacheRef = null;
    this.sourceShadowEstablished = false;
  }

  establishSourceShadow() {
    const currentCacheRef = this.service?.systemTableCache || null;
    if (this.sourceShadowEstablished &&
        this.shadowCacheRef === currentCacheRef) {
      return true;
    }
    const candidate = new MapConstructor();
    try {
      for (let index = 0; index < CAPACITY_SOURCE_TABLES.length; index += 1) {
        const tableName = CAPACITY_SOURCE_TABLES[index];
        const rows = this.service.getSystemTableRowsSync(tableName);
        const byKey = copyRowsByKey(tableName, rows);
        if (!byKey) return false;
        mapSet(candidate, tableName, byKey);
      }
    } catch {
      return false;
    }
    this.sourceRowsByTable = candidate;
    this.serviceKeysByPartitionId = buildReverseIndex(
      mapGet(candidate, TABLES.SERVICES),
      readPartitionId,
    );
    this.reservationKeysByOperationId = buildReverseIndex(
      mapGet(candidate, TABLES.STORAGE_RESERVATIONS),
      readOperationId,
    );
    this.shadowCacheRef = currentCacheRef;
    this.sourceShadowEstablished = true;
    return true;
  }

  recordSourceReplacement(nowMs = this.now()) {
    if (this.stopped) return;
    mapClear(this.appliedEpochByNodeId);
    this.resetSourceShadow();
    this.establishSourceShadow();
    this.reprojectKnownNodes(normalizeNowMs(nowMs));
  }

  subscribe(listener) {
    if (typeof listener !== 'function' || this.stopped) return () => {};
    setAdd(this.listeners, listener);
    return () => setDelete(this.listeners, listener);
  }

  needsNodeReprojection(key, normalizedNowMs) {
    const existing = mapGet(this.recordsByNodeId, key);
    if (!existing) return true;
    const requiredApplyEpoch =
      this.service?.readNodeRequiredApplyEpoch?.(key) ?? 0;
    const existingApplyEpoch = mapGet(this.appliedEpochByNodeId, key) ?? 0;
    if (existingApplyEpoch < requiredApplyEpoch) return true;
    const deadline = existing.projection.nextSemanticChangeAtMs;
    return numberIsFinite(deadline) && normalizedNowMs >= deadline;
  }

  formatIdentityRecord(current) {
    return objectFreeze({
      generation: current?.generation || 0,
      readinessGeneration: current?.readinessGeneration || 0,
      projection: current?.projection || null,
    });
  }

  getIdentity(nodeId, nowMs = this.now()) {
    const key = normalizeNodeId(nodeId);
    if (this.stopped) return this.formatIdentityRecord(null);
    const normalizedNowMs = normalizeNowMs(nowMs);
    this.establishSourceShadow();
    if (this.needsNodeReprojection(key, normalizedNowMs)) {
      this.reprojectNode(key, normalizedNowMs);
    }
    return this.formatIdentityRecord(mapGet(this.recordsByNodeId, key));
  }

  recordNonApplySourceClassification(
    tableName,
    key,
    operation,
    currentRecord,
    semanticChanged,
  ) {
    if (this.service?.hasApplyObserverAttached?.()) return;
    this.service?.recordClassifiedSourceDelta?.(
      tableName,
      key,
      operation,
      currentRecord,
      semanticChanged,
    );
    if (!semanticChanged) this.workCounts.sourceSemanticNoops += 1;
  }

  recordSourceChange(
    tableName,
    operation,
    record,
    nowMs = this.now(),
  ) {
    if (this.stopped) return;
    const normalizedNowMs = normalizeNowMs(nowMs);
    if (!this.establishSourceShadow()) {
      this.workCounts.sourceRevisionGapRebuilds += 1;
      this.reprojectKnownNodes(normalizedNowMs);
      return;
    }
    const source = copyStrictOwnDataRecord(record);
    const byKey = mapGet(this.sourceRowsByTable, tableName);
    const key = readCapacitySourceRowKey(tableName, source);
    if (!source || !byKey || key === null) {
      this.resetSourceShadowAndReproject(normalizedNowMs);
      return;
    }
    const changedRows = this.applySourceShadowChange(
      tableName,
      byKey,
      key,
      operation,
      source,
    );
    if (!changedRows) {
      this.resetSourceShadowAndReproject(normalizedNowMs);
      return;
    }
    const {previousRecord, currentRecord} = changedRows;
    const semanticChanged = isCapacityRowSemanticChange(
      tableName,
      previousRecord,
      currentRecord,
    );
    this.recordNonApplySourceClassification(
      tableName,
      key,
      operation,
      currentRecord,
      semanticChanged,
    );
    if (!semanticChanged) return;
    const affectedNodeIds = new SetConstructor();
    collectJoinedCapacityNodeIds(
      affectedNodeIds,
      tableName,
      previousRecord,
      currentRecord,
      this,
    );
    if (affectedNodeIds.size === 0) return;
    this.reprojectNodeIds(affectedNodeIds, normalizedNowMs);
  }

  resetSourceShadowAndReproject(nowMs) {
    this.workCounts.sourceRevisionGapRebuilds += 1;
    this.resetSourceShadow();
    this.reprojectKnownNodes(nowMs);
  }

  applySourceShadowChange(tableName, byKey, key, operation, source) {
    const previousRecord = mapGet(byKey, key) || null;
    if (operation === CDC_OPERATION.DELETE) {
      mapDelete(byKey, key);
    } else if (operation === CDC_OPERATION.INSERT ||
        operation === CDC_OPERATION.UPDATE ||
        operation === CDC_OPERATION.UPSERT) {
      mapSet(byKey, key, objectFreeze(source));
    } else {
      return null;
    }
    const currentRecord = operation === CDC_OPERATION.DELETE ?
      null : mapGet(byKey, key);
    this.syncShadowReverseIndexes(
      tableName,
      key,
      previousRecord,
      currentRecord,
    );
    return objectFreeze({
      previousRecord,
      currentRecord,
    });
  }

  syncShadowReverseIndexes(tableName, key, previousRecord, currentRecord) {
    if (tableName === TABLES.SERVICES) {
      updateReverseIndex(
        this.serviceKeysByPartitionId,
        key,
        readPartitionId(previousRecord),
        readPartitionId(currentRecord),
      );
      return;
    }
    if (tableName === TABLES.STORAGE_RESERVATIONS) {
      updateReverseIndex(
        this.reservationKeysByOperationId,
        key,
        readOperationId(previousRecord),
        readOperationId(currentRecord),
      );
    }
  }

  reprojectKnownNodes(nowMs) {
    const nodeIds = new SetConstructor();
    mapForEach(this.recordsByNodeId, (_record, nodeId) => {
      setAdd(nodeIds, nodeId);
    });
    this.reprojectNodeIds(nodeIds, nowMs);
  }

  reprojectNodeIds(nodeIds, nowMs) {
    if (this.stopped) return;
    let firstError = null;
    try {
      setForEach(nodeIds, (nodeId) => {
        try {
          this.reprojectNode(nodeId, nowMs, false);
        } catch (error) {
          firstError = firstError || error;
        }
      });
    } finally {
      this.armEarliestTimer(nowMs);
    }
    if (firstError) throw firstError;
  }

  recordProjectionTransitionCounts(changed, readinessSemanticChanged) {
    if (changed) this.workCounts.projectionExactChanges += 1;
    if (readinessSemanticChanged) {
      this.workCounts.projectionReadinessChanges += 1;
    }
  }

  reprojectNode(nodeId, nowMs, rearm = true) {
    if (this.stopped || !nodeId) return null;
    if (this.tracksProjectionBuildsLocally) {
      this.workCounts.projectionBuilds += 1;
    }
    const projection = this.service.buildCapacitySemanticProjection(
      nodeId,
      nowMs,
    );
    const appliedEpoch = this.service?.readCurrentApplyEpoch?.() ?? 0;
    const previous = mapGet(this.recordsByNodeId, nodeId);
    const {changed, readinessSemanticChanged, current} =
      buildNodeProjectionRecord(previous, projection);
    this.recordProjectionTransitionCounts(changed, readinessSemanticChanged);
    mapSet(this.recordsByNodeId, nodeId, current);
    mapSet(this.appliedEpochByNodeId, nodeId, appliedEpoch);
    if (rearm) this.armEarliestTimer(nowMs);
    if (changed) {
      this.publishChange(
        nodeId,
        previous || null,
        current,
        readinessSemanticChanged,
      );
    }
    return projection;
  }

  publishChange(nodeId, previous, current, readinessSemanticChanged = true) {
    const change = objectFreeze({
      generation: current.generation,
      readinessGeneration: current.readinessGeneration,
      readinessSemanticChanged: readinessSemanticChanged === true,
      nodeId,
      previousProjection: previous?.projection || null,
      projection: current.projection,
    });
    if (!this.dispatchingChanges) {
      this.changeEnqueueSequence = 0;
      this.changeDispatchSequence = 0;
      mapClear(this.pendingChangesBySequence);
    }
    this.changeEnqueueSequence += 1;
    mapSet(this.pendingChangesBySequence, this.changeEnqueueSequence, change);
    if (this.dispatchingChanges) return;

    this.dispatchingChanges = true;
    let firstError = null;
    try {
      while (this.changeDispatchSequence < this.changeEnqueueSequence) {
        this.changeDispatchSequence += 1;
        const queued = mapGet(
          this.pendingChangesBySequence,
          this.changeDispatchSequence,
        );
        mapDelete(
          this.pendingChangesBySequence,
          this.changeDispatchSequence,
        );
        if (!queued) continue;
        setForEach(this.listeners, (listener) => {
          try {
            listener(queued);
          } catch (error) {
            firstError = firstError || error;
          }
        });
      }
    } finally {
      this.dispatchingChanges = false;
      mapClear(this.pendingChangesBySequence);
    }
    if (firstError) throw firstError;
  }

  findEarliestDeadline() {
    let earliest = null;
    mapForEach(this.recordsByNodeId, (record) => {
      this.workCounts.timerNodeRecordsVisited += 1;
      const deadline = record.projection.nextSemanticChangeAtMs;
      if (!numberIsFinite(deadline)) return;
      if (earliest === null || deadline < earliest) earliest = deadline;
    });
    return earliest;
  }

  clearTimer() {
    this.timerRevision += 1;
    if (this.timerHandle !== null) this.clearTimeoutFn(this.timerHandle);
    this.timerHandle = null;
    this.timerDeadlineAtMs = null;
  }

  armEarliestTimer(nowMs) {
    if (this.stopped) return;
    const deadline = this.findEarliestDeadline();
    if (this.timerHandle !== null && this.timerDeadlineAtMs === deadline) return;
    this.clearTimer();
    if (!numberIsFinite(deadline)) return;
    const revision = this.timerRevision;
    const installation = {installed: false, firedSynchronously: false};
    const callback = this.buildTimerCallback(revision, installation);
    const handle = this.setTimeoutFn(
      callback,
      mathMax(0, deadline - nowMs),
    );
    if (this.stopped || revision !== this.timerRevision) {
      if (handle !== null && handle !== undefined) this.clearTimeoutFn(handle);
      return;
    }
    this.timerHandle = handle ?? null;
    this.timerDeadlineAtMs = deadline;
    installation.installed = true;
    this.unrefTimerHandle();
    if (installation.firedSynchronously &&
        normalizeNowMs(this.now()) >= deadline) {
      callback();
    }
  }

  buildTimerCallback(revision, installation) {
    return () => {
      if (!installation.installed) {
        installation.firedSynchronously = true;
        return;
      }
      this.handleTimer(revision);
    };
  }

  unrefTimerHandle() {
    try {
      if (typeof this.timerHandle?.unref === 'function') {
        this.timerHandle.unref();
      }
    } catch {
      // Timer ownership does not depend on optional process-liveness hints;
      // record the typed outcome instead of swallowing it silently.
      this.timerUnrefUnavailable = true;
    }
  }

  handleTimer(revision) {
    if (this.stopped || revision !== this.timerRevision) return;
    this.timerRevision += 1;
    this.timerHandle = null;
    this.timerDeadlineAtMs = null;
    this.reprojectDueNodes(normalizeNowMs(this.now()));
  }

  reprojectDueNodes(nowMs) {
    const dueNodeIds = new SetConstructor();
    mapForEach(this.recordsByNodeId, (record, nodeId) => {
      this.workCounts.timerNodeRecordsVisited += 1;
      const deadline = record.projection.nextSemanticChangeAtMs;
      if (numberIsFinite(deadline) && nowMs >= deadline) {
        setAdd(dueNodeIds, nodeId);
      }
    });
    this.reprojectNodeIds(dueNodeIds, nowMs);
  }

  shutdown() {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    setClear(this.listeners);
    mapClear(this.pendingChangesBySequence);
    mapClear(this.recordsByNodeId);
    mapClear(this.appliedEpochByNodeId);
    mapClear(this.sourceRowsByTable);
    mapClear(this.serviceKeysByPartitionId);
    mapClear(this.reservationKeysByOperationId);
    this.shadowCacheRef = null;
  }
}

export {
  STORAGE_CAPACITY_NOW_MS_ERROR,
  StorageCapacitySemanticProjectionOwner,
};

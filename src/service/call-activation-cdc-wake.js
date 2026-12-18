/**
 * Event-driven local SystemTableCache wakeup for Call Cell host activation
 * waits. Subscribes only to canonical SERVICES CDC upserts matching the target
 * (serviceId, hostNodeId) and races against the bounded retry timer and abort
 * signal with unconditional listener cleanup.
 */

import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {CDC_OPERATION} from '../constants/cdc.js';
import {TRANSPORT_EVENT} from '../constants/transport.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  runtimeServiceReplicaBelongsToEntity,
} from '../rebalancer/runtime-service-replica-identity.js';

function isActiveRuntimeRowOnHost(record, serviceId, hostNodeId) {
  return Boolean(record) &&
    record.status === ReplicaStatus.ACTIVE &&
    record.node_id === hostNodeId &&
    runtimeServiceReplicaBelongsToEntity(record.service_id, serviceId);
}

function collectActiveHostReplicaIds(systemTableCache, serviceId, hostNodeId) {
  const ids = new Set();
  if (!systemTableCache || !serviceId || !hostNodeId) {
    return ids;
  }
  const rows = systemTableCache.getAll(SYSTEM_TABLE_NAME.SERVICES) || [];
  for (const row of rows) {
    if (isActiveRuntimeRowOnHost(row, serviceId, hostNodeId) && row.service_id) {
      ids.add(row.service_id);
    }
  }
  return ids;
}

function hasNewActiveHostReplica(systemTableCache, serviceId, hostNodeId, priorActiveIds) {
  for (const id of collectActiveHostReplicaIds(systemTableCache, serviceId, hostNodeId)) {
    if (!priorActiveIds.has(id)) return true;
  }
  return false;
}

function canSubscribeServiceWake(systemTableCache, serviceId, hostNodeId) {
  return Boolean(systemTableCache) && Boolean(serviceId) && Boolean(hostNodeId);
}

function waitForActivationRetryOrServiceWake(delayMs, {
  serviceId,
  hostNodeId,
  priorActiveIds,
  systemTableCache,
  signal,
  sleepAbortable,
  createAbortOrDeadlineError,
}) {
  if (signal?.aborted) {
    return Promise.reject(createAbortOrDeadlineError(signal));
  }
  if (!canSubscribeServiceWake(systemTableCache, serviceId, hostNodeId)) {
    return sleepAbortable(delayMs, signal);
  }
  if (hasNewActiveHostReplica(systemTableCache, serviceId, hostNodeId, priorActiveIds)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    function cleanup() {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener?.(TRANSPORT_EVENT.ABORT, onAbort);
      systemTableCache.offCacheChange(onCacheChange);
    }
    function finishResolve() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }
    function onAbort() {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortOrDeadlineError(signal));
    }
    function onCacheChange(tableName, cacheOperation, record) {
      if (tableName !== SYSTEM_TABLE_NAME.SERVICES ||
          cacheOperation === CDC_OPERATION.DELETE ||
          !isActiveRuntimeRowOnHost(record, serviceId, hostNodeId)) {
        return;
      }
      if (!record.service_id || !priorActiveIds.has(record.service_id)) {
        finishResolve();
      }
    }
    systemTableCache.onCacheChange(onCacheChange);
    signal?.addEventListener?.(TRANSPORT_EVENT.ABORT, onAbort, {once: true});
    timer = setTimeout(finishResolve, delayMs);
    if (hasNewActiveHostReplica(systemTableCache, serviceId, hostNodeId, priorActiveIds)) {
      finishResolve();
    }
  });
}

export {
  collectActiveHostReplicaIds,
  waitForActivationRetryOrServiceWake,
};

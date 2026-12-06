// Event-driven wake for ReplicaHandler learner-admission and voter-readiness
// loops. Keeps VOTER_READY_CHECK_INTERVAL_MS as the bounded fallback timeout
// while waking immediately on Raft consensus events, admission settlement,
// service lifecycle changes, or SERVICES cache updates.
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {TRANSPORT_EVENT} from '../constants/transport.js';
import {PARTITION_SERVICE_EVENT} from '../partition/partition-service-constants.js';

function startWakeTimer(handler, delayMs, onTimeout) {
  if (handler?.timeSource?.setTimeout) {
    return handler.timeSource.setTimeout(onTimeout, delayMs);
  }
  return setTimeout(onTimeout, delayMs);
}

function stopWakeTimer(handler, timerId) {
  if (timerId === null || timerId === undefined) return;
  if (handler?.timeSource?.clearTimeout) {
    handler.timeSource.clearTimeout(timerId);
  } else {
    clearTimeout(timerId);
  }
}

function subscribeConsensusWake(
  handler,
  replicaId,
  watchConsensus,
  shouldWakeOnConsensus,
  wake,
) {
  if (!watchConsensus) return null;
  const unsub = handler?.consensusEvents?.subscribe?.((event) => {
    if (event?.replicaId !== replicaId) return;
    if (!shouldWakeOnConsensus || shouldWakeOnConsensus(event)) wake();
  });
  return unsub ?? null;
}

function subscribeLocalServiceWake(handler, replicaId, service, wake) {
  const unsub = handler?.localServices?.subscribeServiceChanges?.((event) => {
    if (event?.replicaId !== replicaId) return;
    if (service && event.service === service) return;
    wake();
  });
  return unsub ?? null;
}

function subscribeServicesCacheWake(
  handler,
  replicaId,
  watchServicesCache,
  matchesServicesRow,
  wake,
) {
  const cache = watchServicesCache ? handler?.systemTableCache : null;
  if (!cache?.onCacheChange || !cache?.offCacheChange) {
    return null;
  }
  const listener = (tableName, _op, row) => {
    if (tableName !== SYSTEM_TABLE_NAME.SERVICES || row?.service_id !== replicaId) {
      return;
    }
    if (!matchesServicesRow || matchesServicesRow(row)) wake();
  };
  cache.onCacheChange(listener);
  return () => cache.offCacheChange(listener);
}

function subscribeServiceEventsWake(service, shouldWakeOnAdmissionSettled, wake) {
  if (!service?.on || !service?.off) {
    return null;
  }
  const onAdmissionSettled = (event) => {
    if (!shouldWakeOnAdmissionSettled || shouldWakeOnAdmissionSettled(event)) {
      wake();
    }
  };
  service.on(PARTITION_SERVICE_EVENT.REPLICA_ADMISSION_SETTLED, onAdmissionSettled);
  service.on(PARTITION_SERVICE_EVENT.SHUTDOWN_STARTED, wake);
  return () => {
    service.off(PARTITION_SERVICE_EVENT.REPLICA_ADMISSION_SETTLED, onAdmissionSettled);
    service.off(PARTITION_SERVICE_EVENT.SHUTDOWN_STARTED, wake);
  };
}

function isWakeHandlerShuttingDown(handler, signal) {
  if (handler?.shuttingDown === true) return true;
  return signal?.aborted === true;
}

function subscribeShutdownAbortWake(signal, wake) {
  if (!signal) return null;
  signal.addEventListener(TRANSPORT_EVENT.ABORT, wake, {once: true});
  return () => signal.removeEventListener(TRANSPORT_EVENT.ABORT, wake);
}

function collectWakeSubscriptions(handler, replicaId, service, options, signal, wake) {
  const {
    watchConsensus = true,
    shouldWakeOnConsensus = null,
    watchServicesCache = false,
    matchesServicesRow = null,
    shouldWakeOnAdmissionSettled = null,
  } = options;
  return [
    subscribeShutdownAbortWake(signal, wake),
    subscribeConsensusWake(handler, replicaId, watchConsensus, shouldWakeOnConsensus, wake),
    subscribeLocalServiceWake(handler, replicaId, service, wake),
    subscribeServicesCacheWake(handler, replicaId, watchServicesCache, matchesServicesRow, wake),
    subscribeServiceEventsWake(service, shouldWakeOnAdmissionSettled, wake),
  ].filter(Boolean);
}

function waitForReadinessEventOrTimeout(
  handler,
  replicaId,
  service,
  delayMs,
  options = {},
) {
  const signal = handler?.shutdownAbortController?.signal || null;
  if (isWakeHandlerShuttingDown(handler, signal)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timerId = null;
    let cleanups = [];
    const wake = () => {
      if (settled) return;
      settled = true;
      stopWakeTimer(handler, timerId);
      timerId = null;
      for (const cleanup of cleanups) cleanup();
      resolve();
    };
    cleanups = collectWakeSubscriptions(
      handler, replicaId, service, options, signal, wake);
    timerId = startWakeTimer(handler, delayMs, wake);
  });
}

export {waitForReadinessEventOrTimeout};

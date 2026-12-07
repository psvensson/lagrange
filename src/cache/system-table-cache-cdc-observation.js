import {CACHE_CDC_OPERATIONS} from './cache-constants.js';
import {
  getSystemCachePrimaryKeyFields,
  hasSystemCacheKeyDescriptor,
  resolveSystemCacheRowMergeKey,
} from './system-cache-key-descriptor.js';
import {compareSchemaVersions} from './system-table-cache-row-merge.js';

const DEFAULT_MAX_SHARED_CDC_PROCESSED_EVENT_IDS = 10_000;

function buildCdcProcessedEventId(tableName, operation, key, timestamp) {
  return `${tableName}:${operation}:${key}:${timestamp}`;
}

function recordCdcProcessedEventId(
  processedEventIds,
  eventId,
  maxEntries = DEFAULT_MAX_SHARED_CDC_PROCESSED_EVENT_IDS,
) {
  if (!(processedEventIds instanceof Set) || typeof eventId !== 'string' ||
      eventId.length === 0) {
    return false;
  }
  processedEventIds.add(eventId);
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ?
    maxEntries :
    DEFAULT_MAX_SHARED_CDC_PROCESSED_EVENT_IDS;
  while (processedEventIds.size > limit) {
    const oldest = processedEventIds.values().next().value;
    processedEventIds.delete(oldest);
  }
  return true;
}

const COMMITTED_CDC_STRING_FIELDS = Object.freeze([
  'timestamp',
  'sourcePartition',
  'sourceReplica',
  'eventKey',
  'entryId',
]);

function copyNonEmptyStringFields(target, source, fields) {
  for (const field of fields) {
    const value = source[field];
    if (typeof value === 'string' && value.length > 0) {
      target[field] = value;
    }
  }
}

function resolveOptionalSafeInteger(primary, secondary) {
  if (Number.isSafeInteger(primary)) return primary;
  return Number.isSafeInteger(secondary) ? secondary : null;
}

function buildCommittedCdcApplyOptions(cdcEvent, cdcObservedAtMs) {
  const options = {causeId: cdcEvent.causeId, cdcObservedAtMs};
  copyNonEmptyStringFields(options, cdcEvent, COMMITTED_CDC_STRING_FIELDS);
  const sourceLogIndex = resolveOptionalSafeInteger(cdcEvent.sourceLogIndex, cdcEvent.logIndex);
  if (sourceLogIndex !== null) options.sourceLogIndex = sourceLogIndex;
  const sourceOrdinal = resolveOptionalSafeInteger(cdcEvent.sourceOrdinal, cdcEvent.ordinal);
  if (sourceOrdinal !== null) options.sourceOrdinal = sourceOrdinal;
  return options;
}

function resolveSinglePkCdcEventKey(tableName, canonicalData) {
  if (!hasSystemCacheKeyDescriptor(tableName) ||
      getSystemCachePrimaryKeyFields(tableName).length !== 1) return undefined;
  return resolveSystemCacheRowMergeKey(tableName, canonicalData);
}

function recordCommittedCdcAppliedOnCache(systemTableCache, cdcEvent, canonicalData) {
  const timestamp = cdcEvent?.timestamp;
  if (typeof timestamp !== 'string' || timestamp.length === 0) return;
  systemTableCache?.recordAppliedSchemaVersion?.(cdcEvent.tableName, timestamp);
  if (!(systemTableCache?.sharedCdcProcessedEventIds instanceof Set)) return;
  const key = resolveSinglePkCdcEventKey(cdcEvent.tableName, canonicalData);
  if (key === undefined) return;
  recordCdcProcessedEventId(
    systemTableCache.sharedCdcProcessedEventIds,
    buildCdcProcessedEventId(cdcEvent.tableName, cdcEvent.operation, key, timestamp),
  );
}

function resolveCdcOriginHlc(row) {
  if (typeof row?.updated_at_hlc === 'string') {
    return row.updated_at_hlc;
  }
  return typeof row?.updatedAtHlc === 'string' ? row.updatedAtHlc : null;
}

function resolveIncomingOriginHlc(data, options) {
  const candidates = [
    data?.origin_hlc,
    data?.originHlc,
    data?.updated_at_hlc,
    data?.updatedAtHlc,
    options?.timestamp,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate;
    }
  }
  return null;
}

function getOrCreateTableRevisionWatermarks(cache) {
  if (!cache || typeof cache !== 'object') {
    return null;
  }
  if (!(cache.tableRevisionWatermarks instanceof Map)) {
    cache.tableRevisionWatermarks = new Map();
  }
  return cache.tableRevisionWatermarks;
}

function hasCdcObservationMetadata(options) {
  return Boolean(
    options &&
      (Number.isSafeInteger(options.sourceLogIndex) ||
        Number.isSafeInteger(options.sourceOrdinal) ||
        typeof options.sourcePartition === 'string' ||
        typeof options.sourceReplica === 'string' ||
        Number.isFinite(options.cdcObservedAtMs)),
  );
}

function normalizeNonEmptyWatermarkString(value, fallback = null) {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function normalizeSafeIntegerWatermark(value, fallback = null) {
  return Number.isSafeInteger(value) ? value : fallback;
}

function normalizeMonotonicSafeIntegerWatermark(incoming, previous = null) {
  if (!Number.isSafeInteger(incoming)) {
    return normalizeSafeIntegerWatermark(previous, null);
  }
  return Number.isSafeInteger(previous) ?
    Math.max(previous, incoming) :
    incoming;
}

function normalizeMonotonicObservedAtMs(incoming, previous = null) {
  const prevMs = Number.isFinite(previous) ? previous : null;
  if (!Number.isFinite(incoming) || incoming < 0) {
    return prevMs;
  }
  const normalizedIncoming = Math.floor(incoming);
  return prevMs === null ?
    normalizedIncoming :
    Math.max(prevMs, normalizedIncoming);
}

function resolveTableMutationRevision(cache, tableName, prev) {
  return typeof cache?.getTableMutationVersion === 'function' ?
    cache.getTableMutationVersion(tableName) :
    (prev?.tableMutationRevision ?? 0);
}

function resolveNextSourceOrdinal(options, prev, nextLastSourceLogIndex) {
  const fallback = normalizeSafeIntegerWatermark(prev?.lastSourceOrdinal, null);
  if (
    !Number.isSafeInteger(options?.sourceOrdinal) ||
    options?.sourceLogIndex !== nextLastSourceLogIndex
  ) {
    return fallback;
  }
  if (prev?.lastSourceLogIndex === nextLastSourceLogIndex) {
    return normalizeMonotonicSafeIntegerWatermark(
      options.sourceOrdinal,
      fallback,
    );
  }
  return options.sourceOrdinal;
}

function resolveNextOriginHlc(data, options, previousHlc = null) {
  const incomingOriginHlc = resolveIncomingOriginHlc(data, options);
  const fallback = normalizeNonEmptyWatermarkString(previousHlc, null);
  if (!incomingOriginHlc) {
    return fallback;
  }
  if (!fallback || compareSchemaVersions(incomingOriginHlc, fallback) >= 0) {
    return incomingOriginHlc;
  }
  return fallback;
}

function preserveAuthoritativeWatermarkFields(prev) {
  return {
    lastAuthoritativeTerm:
      normalizeSafeIntegerWatermark(prev?.lastAuthoritativeTerm, null),
    lastAuthoritativeAppliedIndex:
      normalizeSafeIntegerWatermark(prev?.lastAuthoritativeAppliedIndex, null),
    lastAuthoritativeCommitIndex:
      normalizeSafeIntegerWatermark(prev?.lastAuthoritativeCommitIndex, null),
    lastAuthoritativeServingNodeId:
      normalizeNonEmptyWatermarkString(
        prev?.lastAuthoritativeServingNodeId,
        null,
      ),
    lastAuthoritativePartitionId:
      normalizeNonEmptyWatermarkString(
        prev?.lastAuthoritativePartitionId,
        null,
      ),
    lastAuthoritativeObservedAtMs:
      normalizeMonotonicObservedAtMs(null, prev?.lastAuthoritativeObservedAtMs),
  };
}

function preserveCdcWatermarkFields(prev) {
  return {
    lastSourcePartition:
      normalizeNonEmptyWatermarkString(prev?.lastSourcePartition, null),
    lastSourceReplica:
      normalizeNonEmptyWatermarkString(prev?.lastSourceReplica, null),
    lastSourceLogIndex:
      normalizeSafeIntegerWatermark(prev?.lastSourceLogIndex, null),
    lastSourceOrdinal:
      normalizeSafeIntegerWatermark(prev?.lastSourceOrdinal, null),
    lastOriginHlc: normalizeNonEmptyWatermarkString(prev?.lastOriginHlc, null),
    lastCdcObservedAtMs:
      normalizeMonotonicObservedAtMs(null, prev?.lastCdcObservedAtMs),
  };
}

/**
 * Record CDC-side revision watermark observations for one system table.
 * @param {Object} cache
 * @param {string} tableName
 * @param {Object} data
 * @param {Object} [options]
 * @return {Object|null}
 */
function recordCdcTableObservation(cache, tableName, data, options = {}) {
  const watermarks = getOrCreateTableRevisionWatermarks(cache);
  if (!watermarks || !normalizeNonEmptyWatermarkString(tableName)) {
    return null;
  }
  const prev = watermarks.get(tableName) || {};
  const nextLastSourceLogIndex = normalizeMonotonicSafeIntegerWatermark(
    options?.sourceLogIndex,
    prev.lastSourceLogIndex,
  );
  const nextWatermark = {
    tableName,
    tableMutationRevision:
      resolveTableMutationRevision(cache, tableName, prev),
    lastSourcePartition: normalizeNonEmptyWatermarkString(
      options?.sourcePartition,
      normalizeNonEmptyWatermarkString(prev.lastSourcePartition, null),
    ),
    lastSourceReplica: normalizeNonEmptyWatermarkString(
      options?.sourceReplica,
      normalizeNonEmptyWatermarkString(prev.lastSourceReplica, null),
    ),
    lastSourceLogIndex: nextLastSourceLogIndex,
    lastSourceOrdinal: resolveNextSourceOrdinal(
      options,
      prev,
      nextLastSourceLogIndex,
    ),
    lastOriginHlc: resolveNextOriginHlc(data, options, prev.lastOriginHlc),
    lastCdcObservedAtMs: normalizeMonotonicObservedAtMs(
      options?.cdcObservedAtMs,
      prev.lastCdcObservedAtMs,
    ),
    ...preserveAuthoritativeWatermarkFields(prev),
  };
  watermarks.set(tableName, nextWatermark);
  return nextWatermark;
}

/**
 * Record authoritative owner read revision watermark observations for one
 * system table.
 * @param {Object} cache
 * @param {string} tableName
 * @param {number|null} observedAtMs
 * @param {Object} [options]
 * @return {Object|null}
 */
function recordAuthoritativeTableObservation(
  cache,
  tableName,
  observedAtMs,
  options = {},
) {
  const watermarks = getOrCreateTableRevisionWatermarks(cache);
  if (!watermarks || !normalizeNonEmptyWatermarkString(tableName)) {
    return null;
  }
  const prev = watermarks.get(tableName) || {};
  const nextWatermark = {
    tableName,
    tableMutationRevision:
      resolveTableMutationRevision(cache, tableName, prev),
    ...preserveCdcWatermarkFields(prev),
    lastAuthoritativeTerm: normalizeSafeIntegerWatermark(
      options?.term,
      normalizeSafeIntegerWatermark(prev.lastAuthoritativeTerm, null),
    ),
    lastAuthoritativeAppliedIndex: normalizeMonotonicSafeIntegerWatermark(
      options?.appliedIndex,
      prev.lastAuthoritativeAppliedIndex,
    ),
    lastAuthoritativeCommitIndex: normalizeMonotonicSafeIntegerWatermark(
      options?.commitIndex,
      prev.lastAuthoritativeCommitIndex,
    ),
    lastAuthoritativeServingNodeId: normalizeNonEmptyWatermarkString(
      options?.servingNodeId,
      normalizeNonEmptyWatermarkString(
        prev.lastAuthoritativeServingNodeId,
        null,
      ),
    ),
    lastAuthoritativePartitionId: normalizeNonEmptyWatermarkString(
      options?.partitionId,
      normalizeNonEmptyWatermarkString(
        prev.lastAuthoritativePartitionId,
        null,
      ),
    ),
    lastAuthoritativeObservedAtMs: normalizeMonotonicObservedAtMs(
      observedAtMs,
      prev.lastAuthoritativeObservedAtMs,
    ),
  };
  watermarks.set(tableName, nextWatermark);
  return nextWatermark;
}

/**
 * Return a shallow copy of the revision watermark for one table.
 * @param {Object} cache
 * @param {string} tableName
 * @return {Object|null}
 */
function getTableRevisionWatermarkSnapshot(cache, tableName) {
  const watermarks = cache?.tableRevisionWatermarks;
  if (!(watermarks instanceof Map)) {
    return null;
  }
  const entry = watermarks.get(tableName);
  return entry ? {...entry} : null;
}

/**
 * Return a plain object mapping each tracked table name to its watermark.
 * @param {Object} cache
 * @return {Object<string, Object>}
 */
function getAllTableRevisionWatermarkSnapshots(cache) {
  const snapshot = {};
  const watermarks = cache?.tableRevisionWatermarks;
  if (!(watermarks instanceof Map)) {
    return snapshot;
  }
  for (const [tableName, entry] of watermarks.entries()) {
    snapshot[tableName] = {...entry};
  }
  return snapshot;
}

function buildCdcKeyObservationEntry(observedAtMs, originHlc, sourceLogIndex, options) {
  const entry = {observedAtMs, originHlc};
  if (sourceLogIndex !== null) {
    entry.sourceLogIndex = sourceLogIndex;
  }
  const sourcePartition = normalizeNonEmptyWatermarkString(
    options && options.sourcePartition,
    null,
  );
  if (sourcePartition !== null) {
    entry.sourcePartition = sourcePartition;
  }
  return entry;
}

/**
 * Retain CDC receipt provenance only when it names the accepted row origin.
 * Stale CDC backfills leave the newer row's observation untouched, while
 * non-CDC mutation owners invalidate CDC-only evidence.
 * @param {Object} apply
 */
function updateSystemTableCacheCdcObservation(apply) {
  if (
    apply.recordForNotification ||
    hasCdcObservationMetadata(apply.options)
  ) {
    recordCdcTableObservation(
      apply.cache,
      apply.tableName,
      apply.data,
      apply.options,
    );
  }
  if (!apply.recordForNotification) {
    return;
  }
  if (apply.operation === CACHE_CDC_OPERATIONS.DELETE) {
    apply.observationTable.delete(apply.key);
    return;
  }
  const sourceLogIndex = Number.isSafeInteger(apply.options?.sourceLogIndex) ?
    apply.options.sourceLogIndex :
    null;
  const observedAtMs = apply.options.cdcObservedAtMs;
  if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
    if (sourceLogIndex !== null && apply.incomingVersionAccepted) {
      apply.observationTable.set(
        apply.key,
        buildCdcKeyObservationEntry(
          null,
          resolveCdcOriginHlc(apply.resultingRow),
          sourceLogIndex,
          apply.options,
        ),
      );
    } else if (sourceLogIndex === null) {
      apply.observationTable.delete(apply.key);
    }
    return;
  }
  if (!apply.incomingVersionAccepted) {
    return;
  }
  const incomingOriginHlc = resolveCdcOriginHlc(apply.data);
  const resultingOriginHlc = resolveCdcOriginHlc(apply.resultingRow);
  if (incomingOriginHlc && incomingOriginHlc === resultingOriginHlc) {
    apply.observationTable.set(
      apply.key,
      buildCdcKeyObservationEntry(
        Math.floor(observedAtMs),
        incomingOriginHlc,
        sourceLogIndex,
        apply.options,
      ),
    );
    return;
  }
  if (sourceLogIndex !== null) {
    apply.observationTable.set(
      apply.key,
      buildCdcKeyObservationEntry(
        Math.floor(observedAtMs),
        null,
        sourceLogIndex,
        apply.options,
      ),
    );
    return;
  }
  apply.observationTable.delete(apply.key);
}

export {
  buildCdcProcessedEventId,
  buildCommittedCdcApplyOptions,
  getAllTableRevisionWatermarkSnapshots,
  getTableRevisionWatermarkSnapshot,
  recordAuthoritativeTableObservation,
  recordCdcProcessedEventId,
  recordCommittedCdcAppliedOnCache,
  updateSystemTableCacheCdcObservation,
};

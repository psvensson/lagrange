import {
  CDC_OPERATION,
  CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_ERROR,
  CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_SCOPE,
  CONTROL_PLANE_CACHE_RECONCILE_DELETE_POLICY,
  CONTROL_PLANE_MUTATION_OUTCOME,
  CONTROL_PLANE_SYSTEM_TABLE_GATEWAY_LITERAL,
  buildControlPlaneCacheReconcileContract,
  canonicalizeSystemTableRow,
} from './control-plane-system-table-gateway-shared.js';
import {
  isUsableSystemCacheKey,
  resolveSystemCacheRowMergeKey,
} from '../cache/system-cache-key-descriptor.js';
import {
  buildCommittedCdcApplyOptions,
  recordCommittedCdcAppliedOnCache,
} from '../cache/system-table-cache-cdc-observation.js';
import {
  isStaleForExistingRecord,
} from '../cache/system-table-cache-row-merge.js';
import {
  SYSTEM_TABLE_CACHE_MUTATION_MODE,
} from '../cache/cache-constants.js';
import {
  areAuthoritativeSystemTableCacheRowsEqual,
  omitSystemTableCacheLocalFields,
} from '../cache/system-table-cache-authoritative-reconciliation.js';

const CACHE_RECONCILIATION_DIAGNOSTIC = Object.freeze({
  MAX_DIVERGENT_FIELDS: 8,
  FIELD_SEPARATOR: ',',
  UNKNOWN_FIELDS: 'unknown_fields',
  UNCLASSIFIED_POST_APPLY_DIVERGENCE:
    'post_apply_cache_divergence=unclassified',
});
const LOCAL_STR_APPLYSYSTEMTABLECHANGE = 'applySystemTableChange';
const PRE_APPLY_INVALID_OR_DUPLICATE_KEYS = 'pre_apply_invalid_or_duplicate_keys';

// The cache's own causal order (HLC / updated_at / nodes heartbeat watermark)
// is the authority on row supersession. A cached row that this order proves
// newer than the authoritative read explains its own divergence: the read was
// complete at read time and the cache has since advanced through CDC. Only
// unexplained divergence (a dropped write, a genuinely stale cache) may block
// complete-table observation publication.
function cachedRowSupersedesAuthoritativeRow(
  tableName,
  cachedRow,
  authoritativeRow,
) {
  return Boolean(cachedRow) &&
    isStaleForExistingRecord(tableName, cachedRow, authoritativeRow);
}

function buildAuthoritativeObservationFailure(
  tableName,
  reconcileIntent,
  mutationCount,
  error,
  reconciliationReason = null,
) {
  return {
    success: false,
    tableName,
    reconcileIntent,
    mutationCount,
    authoritativeObservedAtMs: null,
    outcome: CONTROL_PLANE_MUTATION_OUTCOME.OWNER_NOT_READY,
    error,
    reconciliationReason,
  };
}

function buildCacheUnavailableFailure(tableName) {
  return {
    success: false,
    tableName,
    mutationCount: 0,
    outcome: CONTROL_PLANE_MUTATION_OUTCOME.OWNER_NOT_READY,
    error:
      CONTROL_PLANE_SYSTEM_TABLE_GATEWAY_LITERAL.SYSTEM_TABLE_CACHE_UNAVAILABLE,
  };
}

function isWritableCacheTarget(cache) {
  return Boolean(
    cache &&
    typeof cache === 'object' &&
    LOCAL_STR_APPLYSYSTEMTABLECHANGE in cache &&
    typeof cache.applySystemTableChange === 'function',
  );
}

function resolveWritableCacheTarget(gateway, candidate) {
  if (isWritableCacheTarget(candidate)) return candidate;
  const ownedTarget = gateway?.resolveCdcIntegrationService?.()?.cacheMutationTarget;
  return isWritableCacheTarget(ownedTarget) ? ownedTarget : null;
}

function resolveCacheTargets(gateway, options) {
  const defaultCache = gateway.resolveSystemTableCache();
  return {
    writableCache: resolveWritableCacheTarget(
      gateway, options?.cacheMutationTarget || defaultCache,
    ),
    readableCache:
      options?.systemTableCache || defaultCache || options?.cacheMutationTarget,
  };
}

// All gateway-owned cache ingress shares this primitive. Error custody stays
// with the input wrapper: full reconciliation and committed CDC propagate;
// authoritative subset repair logs per row and continues.
function applyCacheRow(target, tableName, operation, row, options) {
  return target.applySystemTableChange(tableName, operation, row, options);
}

const CACHE_APPLY_FAILED = 'control_plane_gateway_apply_cache_failed';

function logCacheApplyError(gateway, tableName, error) {
  const errorMsg = error ? error.message : null;
  gateway?.logger?.debug?.(CACHE_APPLY_FAILED, {
    tableName, error: errorMsg ?? String(error),
  });
}

function applyBestEffortRows(gateway, writableCache, tableName, rows, operation, options) {
  const target = resolveWritableCacheTarget(gateway, writableCache);
  if (!target || !Array.isArray(rows)) return false;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    try {
      applyCacheRow(target, tableName, operation, row, options);
    } catch (error) {
      logCacheApplyError(gateway, tableName, error);
    }
  }
  return true;
}

function applyAuthoritativeSystemTableRowsToCache(
  gateway, writableCache, tableName, rows, options,
) {
  return applyBestEffortRows(
    gateway, writableCache, tableName, rows, CDC_OPERATION.UPSERT, options,
  );
}

function evictAuthoritativeAbsentSystemTableRowsFromCache(
  gateway, writableCache, tableName, rows, options,
) {
  const deleteOptions = options ? {
    mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_ABSENCE_RECONCILIATION,
    ...options,
  } : {
    mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_ABSENCE_RECONCILIATION,
  };
  return applyBestEffortRows(
    gateway, writableCache, tableName, rows, CDC_OPERATION.DELETE, deleteOptions,
  );
}

function resolveCommittedCdcObservedAtMs(observedAtMs, nowFn) {
  if (Number.isFinite(observedAtMs)) {
    return observedAtMs;
  }
  if (typeof nowFn !== 'function') {
    return Date.now();
  }
  return nowFn();
}

function applyCommittedPartitionCdcEventToCache(
  systemTableCache, cdcEvent, observedAtMs, nowFn,
) {
  if (!isWritableCacheTarget(systemTableCache) || !cdcEvent?.tableName ||
      !cdcEvent?.operation || !cdcEvent?.data) return;
  const canonicalData = canonicalizeSystemTableRow(cdcEvent.tableName, cdcEvent.data);
  const applied = applyCacheRow(
    systemTableCache, cdcEvent.tableName, cdcEvent.operation, canonicalData,
    buildCommittedCdcApplyOptions(
      cdcEvent, resolveCommittedCdcObservedAtMs(observedAtMs, nowFn),
    ),
  );
  if (applied === true) {
    recordCommittedCdcAppliedOnCache(systemTableCache, cdcEvent, canonicalData);
  }
}

function hasUsableCacheTargets(writableCache, readableCache) {
  return Boolean(
    isWritableCacheTarget(writableCache) &&
    readableCache,
  );
}

function resolveCachedEntries(readableCache, tableName, options) {
  if (Array.isArray(options?.cachedRows)) {
    return options.cachedRows;
  }
  if (
    typeof options?.cachedRowFilter === 'function' &&
    typeof readableCache.filter === 'function'
  ) {
    return readableCache.filter(tableName, options.cachedRowFilter) || [];
  }
  if (typeof readableCache.getAll === 'function') {
    return readableCache.getAll(tableName) || [];
  }
  return [];
}

function hasValidObservationTime(receipt) {
  const observedAtMs = Number(receipt?.observedAtMs);
  return Number.isFinite(observedAtMs) && observedAtMs >= 0;
}

function hasValidReadStartTime(receipt) {
  const readStartedAtMs = Number(receipt?.readStartedAtMs);
  return Number.isFinite(readStartedAtMs) && readStartedAtMs >= 0;
}

function hasValidObservationCause(receipt) {
  return typeof receipt?.causeId === 'string' && receipt.causeId.length > 0;
}

function hasCompleteObservationReceipt(receipt, tableName) {
  return Boolean(
    receipt?.scope ===
      CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_SCOPE.COMPLETE_TABLE &&
    receipt?.tableName === tableName &&
    receipt?.rowSetComplete === true &&
    hasValidObservationTime(receipt) &&
    hasValidReadStartTime(receipt) &&
    hasValidObservationCause(receipt),
  );
}

function hasCompleteObservationInputs(
  authoritativeRows,
  options,
  readableCache,
) {
  return Boolean(
    Array.isArray(authoritativeRows) &&
    Array.isArray(options?.cachedRows) &&
    typeof options?.cachedRowFilter !== 'function' &&
    typeof readableCache.getAll === 'function',
  );
}

function hasAuthoritativeObservationStorage(writableCache, readableCache) {
  return Boolean(
    typeof writableCache.recordAuthoritativeObservation === 'function' &&
    typeof readableCache.getLastAuthoritativeObservedAtMs === 'function' &&
    typeof readableCache.getLastAuthoritativeObservedCauseId === 'function',
  );
}

function observationAdvancesStoredFrontier(receipt, tableName, readableCache) {
  const currentObservedAtMs =
    readableCache.getLastAuthoritativeObservedAtMs(tableName);
  const incomingObservedAtMs = Math.floor(Number(receipt.observedAtMs));
  return !Number.isFinite(currentObservedAtMs) ||
    incomingObservedAtMs > currentObservedAtMs;
}

function validateObservationRequest(options) {
  if (!options.observationRequested) {
    return null;
  }
  const contractValid =
    options.receiptMinted === true &&
    hasCompleteObservationReceipt(options.receipt, options.tableName) &&
    hasCompleteObservationInputs(
      options.authoritativeRows,
      options.reconcileOptions,
      options.readableCache,
    );
  if (!contractValid) {
    return CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_ERROR.CONTRACT_INVALID;
  }
  if (!hasAuthoritativeObservationStorage(
    options.writableCache,
    options.readableCache,
  )) {
    return CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_ERROR.STORAGE_UNAVAILABLE;
  }
  if (!observationAdvancesStoredFrontier(
    options.receipt,
    options.tableName,
    options.readableCache,
  )) {
    return CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_ERROR.CONTRACT_INVALID;
  }
  return null;
}

function buildCachedRowIndex(tableName, rows) {
  const rowsByKey = new Map();
  let invalidKeyCount = 0;
  for (const row of rows) {
    const key = resolveSystemCacheRowMergeKey(tableName, row);
    if (!isUsableSystemCacheKey(key)) {
      invalidKeyCount += 1;
      continue;
    }
    rowsByKey.set(String(key), row);
  }
  return {rowsByKey, invalidKeyCount};
}

function buildAuthoritativeRowIndex(tableName, rows) {
  const rowsByKey = new Map();
  const keys = new Set();
  let invalidKeyCount = 0;
  let duplicateKeyCount = 0;
  for (const row of rows) {
    const canonicalRow = canonicalizeSystemTableRow(tableName, row);
    const key = resolveSystemCacheRowMergeKey(tableName, canonicalRow);
    if (!isUsableSystemCacheKey(key)) {
      invalidKeyCount += 1;
      continue;
    }
    const normalizedKey = String(key);
    if (keys.has(normalizedKey)) {
      duplicateKeyCount += 1;
    }
    keys.add(normalizedKey);
    rowsByKey.set(normalizedKey, canonicalRow);
  }
  return {rowsByKey, keys, invalidKeyCount, duplicateKeyCount};
}

function countUnreconciledCachedKeys(
  cachedRowsByKey,
  authoritativeKeys,
  deleteMissingPolicy,
) {
  if (
    deleteMissingPolicy ===
    CONTROL_PLANE_CACHE_RECONCILE_DELETE_POLICY.DELETE_MISSING
  ) {
    return 0;
  }
  return [...cachedRowsByKey.keys()].filter(
    (key) => !authoritativeKeys.has(key),
  ).length;
}

function canPublishCompleteObservation(indexState) {
  const invalidKeyCount =
    indexState.invalidAuthoritativeKeyCount +
    indexState.invalidCachedKeyCount +
    indexState.duplicateAuthoritativeKeyCount;
  return invalidKeyCount === 0 &&
    indexState.unreconciledCachedKeyCount === 0;
}

function applyAuthoritativeUpserts(options) {
  let mutationCount = 0;
  for (const [normalizedKey, canonicalRow] of
    options.authoritativeRowsByKey) {
    const cachedRow = options.cachedRowsByKey.get(normalizedKey) || null;
    if (options.rowComparator(cachedRow, canonicalRow)) {
      continue;
    }
    if (cachedRowSupersedesAuthoritativeRow(
      options.tableName,
      cachedRow,
      canonicalRow,
    )) {
      continue;
    }
    applyCacheRow(
      options.writableCache,
      options.tableName,
      CDC_OPERATION.UPSERT,
      canonicalRow,
      options.upsertOptions,
    );
    if (Array.isArray(options.changedRowIds)) {
      options.changedRowIds.push(normalizedKey);
    }
    mutationCount += 1;
  }
  return mutationCount;
}

function applyMissingRowDeletes(options) {
  if (
    options.deleteMissingPolicy !==
    CONTROL_PLANE_CACHE_RECONCILE_DELETE_POLICY.DELETE_MISSING
  ) {
    return 0;
  }
  let mutationCount = 0;
  for (const cachedRow of options.cachedEntries) {
    const key = resolveSystemCacheRowMergeKey(options.tableName, cachedRow);
    if (
      !isUsableSystemCacheKey(key) ||
      options.authoritativeKeys.has(String(key))
    ) {
      continue;
    }
    applyCacheRow(
      options.writableCache,
      options.tableName,
      CDC_OPERATION.DELETE,
      cachedRow,
      options.deleteOptions || options.causeOptions,
    );
    if (Array.isArray(options.changedRowIds)) {
      options.changedRowIds.push(String(key));
    }
    mutationCount += 1;
  }
  return mutationCount;
}

function cacheExactlyMatchesAuthoritativeRows(options) {
  const reconciledEntries = options.readableCache.getAll(options.tableName) ||
    [];
  const reconciledIndex = buildCachedRowIndex(
    options.tableName,
    reconciledEntries,
  );
  if (
    reconciledIndex.invalidKeyCount > 0 ||
    reconciledIndex.rowsByKey.size !== options.authoritativeRowsByKey.size
  ) {
    return false;
  }
  return [...options.authoritativeRowsByKey].every(([key, row]) => {
    const reconciledRow = reconciledIndex.rowsByKey.get(key) || null;
    return options.rowComparator(reconciledRow, row) ||
      cachedRowSupersedesAuthoritativeRow(
        options.tableName,
        reconciledRow,
        row,
      );
  });
}

function fieldValuesEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function buildPostApplyCacheDivergenceReason(context, indexes) {
  const reconciledEntries =
    context.readableCache.getAll(context.tableName) || [];
  const reconciledIndex = buildCachedRowIndex(
    context.tableName,
    reconciledEntries,
  );
  const divergentRows = [];
  for (const [key, authoritativeRow] of
    indexes.authoritativeIndex.rowsByKey) {
    const reconciledRow = reconciledIndex.rowsByKey.get(key) || null;
    if (
      context.rowComparator(reconciledRow, authoritativeRow) ||
      cachedRowSupersedesAuthoritativeRow(
        context.tableName,
        reconciledRow,
        authoritativeRow,
      )
    ) {
      continue;
    }
    if (!reconciledRow) {
      divergentRows.push(`${key}[missing_cached_row]`);
      continue;
    }
    const comparableReconciledRow = omitSystemTableCacheLocalFields(
      reconciledRow,
      authoritativeRow,
    );
    const divergentFields = [
      ...new Set([
        ...Object.keys(comparableReconciledRow),
        ...Object.keys(authoritativeRow),
      ]),
    ].filter((fieldName) => !fieldValuesEqual(
      comparableReconciledRow[fieldName],
      authoritativeRow[fieldName],
    ));
    divergentRows.push(
      `${key}[${
        divergentFields
          .slice(
            0,
            CACHE_RECONCILIATION_DIAGNOSTIC.MAX_DIVERGENT_FIELDS,
          )
          .join(CACHE_RECONCILIATION_DIAGNOSTIC.FIELD_SEPARATOR) ||
        CACHE_RECONCILIATION_DIAGNOSTIC.UNKNOWN_FIELDS
      }]`,
    );
  }
  const details = divergentRows.slice(0, 3).join(';');
  return details.length > 0 ?
    `post_apply_cache_divergence=${details}` :
    CACHE_RECONCILIATION_DIAGNOSTIC.UNCLASSIFIED_POST_APPLY_DIVERGENCE;
}

function buildPublishedAuthoritativeObservationPayload(
  requestedObservedAtMs,
  receipt = {},
) {
  return {
    observedAtMs: requestedObservedAtMs,
    causeId: receipt.causeId,
    term: receipt.term ?? null,
    appliedIndex: receipt.appliedIndex ?? null,
    commitIndex: receipt.commitIndex ?? null,
    servingNodeId: receipt.servingNodeId ?? null,
    partitionId: receipt.partitionId ?? null,
  };
}

function publishAuthoritativeObservation(options) {
  if (!options.observationRequested) {
    return {success: true, observedAtMs: null};
  }
  const requestedObservedAtMs = Math.floor(
    Number(options.receipt.observedAtMs),
  );
  let observedAtMs = null;
  let persistedObservedAtMs = null;
  let persistedCauseId = null;
  try {
    observedAtMs = options.writableCache.recordAuthoritativeObservation(
      options.tableName,
      buildPublishedAuthoritativeObservationPayload(
        requestedObservedAtMs,
        options.receipt,
      ),
    );
    persistedObservedAtMs =
      options.readableCache.getLastAuthoritativeObservedAtMs(
        options.tableName,
      );
    persistedCauseId =
      options.readableCache.getLastAuthoritativeObservedCauseId(
        options.tableName,
      );
  } catch (_error) {
    return {success: false, observedAtMs: null};
  }
  const storedTimeConfirmed = Number.isFinite(observedAtMs) &&
    observedAtMs === persistedObservedAtMs &&
    persistedObservedAtMs >= requestedObservedAtMs;
  const storedCauseConfirmed = persistedObservedAtMs > requestedObservedAtMs ?
    typeof persistedCauseId === 'string' && persistedCauseId.length > 0 :
    persistedCauseId === options.receipt.causeId;
  return {
    success: storedTimeConfirmed && storedCauseConfirmed,
    observedAtMs: storedTimeConfirmed && storedCauseConfirmed ?
      persistedObservedAtMs :
      null,
  };
}

function buildReconciliationContext(options) {
  const authoritativeEntries = Array.isArray(options.authoritativeRows) ?
    options.authoritativeRows :
    [];
  const cachedEntries = resolveCachedEntries(
    options.readableCache,
    options.tableName,
    options.reconcileOptions,
  );
  const authoritativeRowComparator = (left, right) =>
    areAuthoritativeSystemTableCacheRowsEqual(
      options.tableName,
      left,
      right,
    );
  const rowComparator =
    !options.observationRequested &&
    typeof options.reconcileOptions?.areRowsEqual === 'function' ?
      options.reconcileOptions.areRowsEqual :
      authoritativeRowComparator;
  const causeOptions =
    typeof options.reconcileOptions?.causeId === 'string' &&
    options.reconcileOptions.causeId.length > 0 ?
      {causeId: options.reconcileOptions.causeId} :
      undefined;
  return {
    ...options,
    authoritativeEntries,
    cachedEntries,
    rowComparator,
    causeOptions,
    changedRowIds: [],
  };
}

function buildReconciliationIndexes(context) {
  const cachedIndex = buildCachedRowIndex(
    context.tableName,
    context.cachedEntries,
  );
  const authoritativeIndex = buildAuthoritativeRowIndex(
    context.tableName,
    context.authoritativeEntries,
  );
  const unreconciledCachedKeyCount = countUnreconciledCachedKeys(
    cachedIndex.rowsByKey,
    authoritativeIndex.keys,
    context.deleteMissingPolicy,
  );
  return {
    cachedIndex,
    authoritativeIndex,
    unreconciledCachedKeyCount,
    publishable: canPublishCompleteObservation({
      invalidAuthoritativeKeyCount: authoritativeIndex.invalidKeyCount,
      invalidCachedKeyCount: cachedIndex.invalidKeyCount,
      duplicateAuthoritativeKeyCount: authoritativeIndex.duplicateKeyCount,
      unreconciledCachedKeyCount,
    }),
  };
}

function applyCacheReconciliation(context, indexes) {
  const receiptEvidence = context.observationRequested ? {
    authoritativeObservedAtMs: context.receipt.observedAtMs,
    authoritativeAppliedIndex: context.receipt.appliedIndex ?? null,
    authoritativePartitionId: context.receipt.partitionId ?? null,
  } : null;
  const upsertOptions = receiptEvidence ? {
    ...(context.causeOptions || {}),
    ...receiptEvidence,
    mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_OBSERVATION_RECONCILIATION,
    authoritativeReadStartedAtMs: context.receipt.readStartedAtMs,
  } : context.causeOptions;
  const deleteOptions = receiptEvidence ?
    {...(context.causeOptions || {}), ...receiptEvidence} : context.causeOptions;
  const mutationOptions = {
    tableName: context.tableName,
    authoritativeRowsByKey: indexes.authoritativeIndex.rowsByKey,
    authoritativeKeys: indexes.authoritativeIndex.keys,
    cachedRowsByKey: indexes.cachedIndex.rowsByKey,
    cachedEntries: context.cachedEntries,
    rowComparator: context.rowComparator,
    writableCache: context.writableCache,
    causeOptions: context.causeOptions,
    upsertOptions, deleteOptions,
    deleteMissingPolicy: context.deleteMissingPolicy,
    changedRowIds: context.changedRowIds,
  };
  return applyAuthoritativeUpserts(mutationOptions) + applyMissingRowDeletes(mutationOptions);
}

function observationCacheIsVerified(context, indexes) {
  if (!context.observationRequested) {
    return true;
  }
  return cacheExactlyMatchesAuthoritativeRows({
    tableName: context.tableName,
    authoritativeRowsByKey: indexes.authoritativeIndex.rowsByKey,
    readableCache: context.readableCache,
    rowComparator: context.rowComparator,
  });
}

function buildReconciliationSuccess(context, mutationCount, publication) {
  return {
    success: true,
    tableName: context.tableName,
    reconcileIntent: context.reconcileIntent,
    mutationCount,
    changedRowIds: [...context.changedRowIds],
    authoritativeObservedAtMs: publication.observedAtMs,
    outcome: mutationCount > 0 ?
      CONTROL_PLANE_MUTATION_OUTCOME.APPLIED :
      CONTROL_PLANE_MUTATION_OUTCOME.NO_OP,
  };
}

function resolvePreApplyReconciliationReason(indexes) {
  return indexes.unreconciledCachedKeyCount > 0 ?
    `pre_apply_unreconciled_cached_keys=${indexes.unreconciledCachedKeyCount}` :
    PRE_APPLY_INVALID_OR_DUPLICATE_KEYS;
}

const controlPlaneSystemTableGatewayCacheReconciliationMethods = {
  /**
   * Reconcile authoritative rows into the writable system-table cache.
   * This is the only runtime cache-repair ingress outside CDC delivery.
   *
   * @param {string} tableName
   * @param {Object[]} authoritativeRows
   * @param {Object} [options={}]
   * @return {Promise<Object>}
   */
  async reconcileAuthoritativeCacheRows(
    tableName,
    authoritativeRows = null,
    options = {},
  ) {
    const {writableCache, readableCache} = resolveCacheTargets(this, options);
    if (!hasUsableCacheTargets(writableCache, readableCache)) {
      return buildCacheUnavailableFailure(tableName);
    }

    const {reconcileIntent, deleteMissingPolicy} =
      buildControlPlaneCacheReconcileContract(options);
    const receipt = options?.authoritativeObservation || null;
    const observationRequested = receipt !== null;
    const receiptMinted = !observationRequested ||
      this.consumeAuthoritativeObservationReceipt(
        receipt,
        tableName,
        authoritativeRows,
      );
    const observationError = validateObservationRequest({
      observationRequested,
      receiptMinted,
      receipt,
      tableName,
      authoritativeRows,
      reconcileOptions: options,
      readableCache,
      writableCache,
    });
    if (observationError) {
      return buildAuthoritativeObservationFailure(
        tableName,
        reconcileIntent,
        0,
        observationError,
      );
    }

    const context = buildReconciliationContext({
      tableName,
      authoritativeRows,
      reconcileOptions: options,
      reconcileIntent,
      deleteMissingPolicy,
      observationRequested,
      receipt,
      readableCache,
      writableCache,
    });
    const indexes = buildReconciliationIndexes(context);
    if (observationRequested && !indexes.publishable) {
      return buildAuthoritativeObservationFailure(
        tableName, reconcileIntent, 0,
        CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_ERROR.CACHE_NOT_RECONCILED,
        resolvePreApplyReconciliationReason(indexes),
      );
    }

    const mutationCount = applyCacheReconciliation(context, indexes);
    if (!observationCacheIsVerified(context, indexes)) {
      return buildAuthoritativeObservationFailure(
        tableName,
        reconcileIntent,
        mutationCount,
        CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_ERROR.CACHE_NOT_RECONCILED,
        buildPostApplyCacheDivergenceReason(context, indexes),
      );
    }

    const publication = publishAuthoritativeObservation({...context});
    if (!publication.success) {
      return buildAuthoritativeObservationFailure(
        tableName, reconcileIntent, mutationCount,
        CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_ERROR.STORAGE_UNAVAILABLE,
      );
    }

    return buildReconciliationSuccess(context, mutationCount, publication);
  },

  applyCommittedPartitionCdcEventToCache(systemTableCache, cdcEvent, observedAtMs) {
    applyCommittedPartitionCdcEventToCache(
      systemTableCache, cdcEvent, observedAtMs, this.now,
    );
  },
};

function assignControlPlaneSystemTableGatewayCacheReconciliation(targetClass) {
  Object.assign(
    targetClass.prototype,
    controlPlaneSystemTableGatewayCacheReconciliationMethods,
  );
}

export {
  applyAuthoritativeSystemTableRowsToCache,
  applyCommittedPartitionCdcEventToCache,
  assignControlPlaneSystemTableGatewayCacheReconciliation,
  evictAuthoritativeAbsentSystemTableRowsFromCache,
};

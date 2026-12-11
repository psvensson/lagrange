/**
 * Bounded keyed-invocation revision pin and tenant-key scope bookkeeping for
 * RequestCellHttpAdapter (R13 bounded memory).
 *
 * Evicts the oldest inactive entries (FIFO insertion order) whenever occupancy
 * reaches maxEntries, strictly protecting every entry currently tracked in
 * inFlightKeyedWaiters so active coalescing and cancellation never lose their
 * pinned revision or scope mapping.
 */

import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  createInvocationIdentity,
  createRoutingFailure,
} from './request-cell-routing-contract.js';

const DEFAULT_MAX_KEYED_PIN_ENTRIES = 4096;
const KEY_SCOPE_DELIMITER = ':';
const HTTP_STATUS_CONFLICT = 409;
const HTTP_STATUS_GONE = 410;
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503;

function evictInactiveOldestEntries(map, targetSize, isProtected) {
  if (map.size <= targetSize) {
    return;
  }
  for (const [key, value] of map) {
    if (map.size <= targetSize) {
      break;
    }
    if (isProtected(key, value)) {
      continue;
    }
    map.delete(key);
  }
}

function collectInFlightTenantKeys(inFlightKeyedWaiters) {
  const tenantKeys = new Set();
  for (const entry of inFlightKeyedWaiters.values()) {
    if (typeof entry?.tenantKey === 'string') {
      tenantKeys.add(entry.tenantKey);
    }
  }
  return tenantKeys;
}

function isPrimaryTenantKeyProtected(inFlightKeyedWaiters) {
  let activeTenantKeys = null;
  return (tenantKey, primaryScope) => {
    if (inFlightKeyedWaiters.has(primaryScope)) {
      return true;
    }
    if (inFlightKeyedWaiters.size === 0) {
      return false;
    }
    if (activeTenantKeys === null) {
      activeTenantKeys = collectInFlightTenantKeys(inFlightKeyedWaiters);
    }
    return activeTenantKeys.has(tenantKey);
  };
}

function isPinnedKeyScopeProtected(inFlightKeyedWaiters) {
  return (keyScope) => inFlightKeyedWaiters.has(keyScope);
}

function trimKeyedPinMapsToCap(
  pinnedRevisionsByKeyScope,
  primaryKeyScopeByTenantKey,
  inFlightKeyedWaiters,
  maxEntries,
) {
  evictInactiveOldestEntries(
    pinnedRevisionsByKeyScope,
    maxEntries,
    isPinnedKeyScopeProtected(inFlightKeyedWaiters),
  );
  evictInactiveOldestEntries(
    primaryKeyScopeByTenantKey,
    maxEntries,
    isPrimaryTenantKeyProtected(inFlightKeyedWaiters),
  );
}

function resolveScopedInvocationIdBounded({
  baseInvocationId = null,
  bindingScope,
  inFlightKeyedWaiters,
  maxEntries,
  pinnedRevisionsByKeyScope = null,
  primaryKeyScopeByTenantKey,
  rawKey,
  securityContext,
}) {
  const baseId = baseInvocationId || createInvocationIdentity(securityContext.tenantId, rawKey);
  if (typeof rawKey !== 'string' || rawKey.length === 0) {
    return {invocationId: baseId, keyScope: null, tenantKey: null};
  }
  const tenantKey = [securityContext.tenantId, rawKey].join(KEY_SCOPE_DELIMITER);
  const keyScope = [
    securityContext.tenantId,
    securityContext.principal,
    bindingScope,
    rawKey,
  ].join(KEY_SCOPE_DELIMITER);
  const existingPin = pinnedRevisionsByKeyScope?.get(keyScope);
  if (existingPin) {
    return {
      invocationId: existingPin.invocationId,
      keyScope,
      tenantKey,
    };
  }
  const primaryScope = primaryKeyScopeByTenantKey.get(tenantKey);
  if (!primaryScope) {
    evictInactiveOldestEntries(
      primaryKeyScopeByTenantKey,
      maxEntries - 1,
      isPrimaryTenantKeyProtected(inFlightKeyedWaiters),
    );
    primaryKeyScopeByTenantKey.set(tenantKey, keyScope);
    return {invocationId: baseId, keyScope, tenantKey};
  }
  if (primaryScope === keyScope) {
    return {invocationId: baseId, keyScope, tenantKey};
  }
  return {
    invocationId: createInvocationIdentity(
      securityContext.tenantId,
      rawKey,
      {bindingId: bindingScope, principal: securityContext.principal},
    ),
    keyScope,
    tenantKey,
  };
}

function validateOrRecordPinnedKeyBounded({
  explicitBindingVersionId,
  inFlightKeyedWaiters,
  invocationId,
  keyScope,
  maxEntries,
  messages,
  nowMs,
  pinnedRevisionsByKeyScope,
  retentionWindowMs,
  route,
  semanticIntentDigest,
  tenantId,
}) {
  if (!keyScope) {
    return null;
  }
  const existing = pinnedRevisionsByKeyScope.get(keyScope);
  if (!existing) {
    evictInactiveOldestEntries(
      pinnedRevisionsByKeyScope,
      maxEntries - 1,
      isPinnedKeyScopeProtected(inFlightKeyedWaiters),
    );
    const record = {
      bindingId: route.bindingId || route.serviceId,
      bindingVersionId: route.bindingVersionId,
      invocationId,
      recordedAt: nowMs,
      semanticIntentDigest,
      tenantId,
      uncertainOutcome: false,
    };
    pinnedRevisionsByKeyScope.set(keyScope, record);
    return record;
  }
  if (nowMs - existing.recordedAt > retentionWindowMs) {
    throw createRoutingFailure(
      REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_EXPIRED,
      messages.INVOCATION_EXPIRED,
      {httpStatus: HTTP_STATUS_GONE},
    );
  }
  const versionConflict =
    typeof explicitBindingVersionId === 'string' &&
    explicitBindingVersionId.length > 0 &&
    explicitBindingVersionId !== existing.bindingVersionId;
  if (existing.semanticIntentDigest !== semanticIntentDigest || versionConflict) {
    throw createRoutingFailure(
      REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_CONFLICT,
      messages.INTENT_CONFLICT,
      {httpStatus: HTTP_STATUS_CONFLICT},
    );
  }
  if (existing.uncertainOutcome === true) {
    throw createRoutingFailure(
      REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS,
      messages.OUTCOME_AMBIGUOUS,
      {
        classification: REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        invoked: true,
      },
    );
  }
  return existing;
}

export {
  DEFAULT_MAX_KEYED_PIN_ENTRIES,
  KEY_SCOPE_DELIMITER,
  resolveScopedInvocationIdBounded,
  trimKeyedPinMapsToCap,
  validateOrRecordPinnedKeyBounded,
};

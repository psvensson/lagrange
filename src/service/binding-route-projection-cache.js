/**
 * Owner-held, cache-version-fenced derived routing projections over
 * SystemTableCache.
 *
 * Each RequestBindingRouteResolver and CallBindingRouteResolver owns one
 * BindingRouteProjectionCache instance whose WeakMap tables are keyed by cache
 * identity and fenced by authoritative table mutation versions:
 * SERVICE_BINDINGS for tenant buckets and call-name indexes,
 * (SERVICE_BINDINGS, SERVICE_DEFINITIONS) for active definition matches, and
 * SERVICES for ready runtime actuals. Any mutation to service_bindings,
 * service_definitions, or services advances its table mutation version
 * synchronously inside SystemTableCache, immediately invalidating the
 * projection on the next read. Stub caches without getTableMutationVersion
 * bypass memoization completely.
 */

import {
  SYSTEM_TABLE_NAME,
} from '../bootstrap/system-table-schemas-constants.js';
import {
  UNIFIED_SERVICE_TYPE,
} from '../constants/unified-service-lifecycle.js';
import {
  projectBinding,
} from '../control-plane/owners/deployment-binding-contract.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';

const BUCKET_KEY_DELIMITER = '\0';
const EMPTY_LIST = Object.freeze([]);
const EMPTY_BINDING_BUCKET = Object.freeze({
  bindings: EMPTY_LIST,
  corrupt: false,
  corruptCause: null,
});

const numberIsSafeInteger = Number.isSafeInteger;
const objectFreeze = Object.freeze;

function readTableMutationVersion(cache, tableName) {
  const version = cache?.getTableMutationVersion?.(tableName);
  return numberIsSafeInteger(version) ? version : null;
}

function makeBucketKey(sourceKind, tenantId) {
  return `${sourceKind}${BUCKET_KEY_DELIMITER}${tenantId}`;
}

function projectBindingRows(rows) {
  if (!rows || rows.length === 0) {
    return EMPTY_BINDING_BUCKET;
  }
  const bindings = [];
  for (const row of rows) {
    try {
      bindings.push(projectBinding(row));
    } catch (cause) {
      return objectFreeze({
        bindings: EMPTY_LIST,
        corrupt: true,
        corruptCause: cause,
      });
    }
  }
  return objectFreeze({
    bindings: objectFreeze(bindings),
    corrupt: false,
    corruptCause: null,
  });
}

function groupBindingRowsByBucket(cache) {
  const rows = cache.getAll(SYSTEM_TABLE_NAME.SERVICE_BINDINGS) || EMPTY_LIST;
  const rawRowsByBucket = new Map();
  for (const row of rows) {
    if (typeof row?.source_kind !== 'string' || typeof row?.tenant_id !== 'string') {
      continue;
    }
    const key = makeBucketKey(row.source_kind, row.tenant_id);
    let bucket = rawRowsByBucket.get(key);
    if (!bucket) {
      bucket = [];
      rawRowsByBucket.set(key, bucket);
    }
    bucket.push(row);
  }
  return rawRowsByBucket;
}

function groupBindingsBySourceName(bindings) {
  const listsByName = new Map();
  for (const binding of bindings) {
    const name = binding?.declaration?.source?.name;
    if (typeof name !== 'string' || name.length === 0) {
      continue;
    }
    let list = listsByName.get(name);
    if (!list) {
      list = [];
      listsByName.set(name, list);
    }
    list.push(binding);
  }
  const bucketsByName = new Map();
  for (const [name, list] of listsByName.entries()) {
    bucketsByName.set(name, objectFreeze({
      bindings: objectFreeze(list),
      corrupt: false,
      corruptCause: null,
    }));
  }
  return bucketsByName;
}

function filterBindingsBySourceNameDirect(bindings, name) {
  const matched = [];
  for (const binding of bindings) {
    if (binding?.declaration?.source?.name === name) {
      matched.push(binding);
    }
  }
  if (matched.length === 0) {
    return EMPTY_BINDING_BUCKET;
  }
  return objectFreeze({
    bindings: objectFreeze(matched),
    corrupt: false,
    corruptCause: null,
  });
}

function scanTenantBindingsDirect(cache, sourceKind, tenantId) {
  const rows = cache.getAll(SYSTEM_TABLE_NAME.SERVICE_BINDINGS) || EMPTY_LIST;
  const matchingRows = [];
  for (const row of rows) {
    if (row?.tenant_id === tenantId && row?.source_kind === sourceKind) {
      matchingRows.push(row);
    }
  }
  return projectBindingRows(matchingRows);
}

function isReadyRuntimeServiceRow(actual) {
  return actual?.service_type === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE &&
    actual?.status === ReplicaStatus.ACTIVE &&
    typeof actual?.node_id === 'string' &&
    actual.node_id.length > 0;
}

function collectReadyRuntimeRows(cache) {
  const rows = cache.getAll(SYSTEM_TABLE_NAME.SERVICES) || EMPTY_LIST;
  const matchedRows = [];
  for (const row of rows) {
    if (isReadyRuntimeServiceRow(row)) {
      matchedRows.push(row);
    }
  }
  return matchedRows;
}

function filterActualsForService(rows, serviceId, matchesService) {
  const matched = [];
  for (const actual of rows) {
    if (matchesService(actual, serviceId)) {
      matched.push(actual);
    }
  }
  return matched.length === 0 ? EMPTY_LIST : objectFreeze(matched);
}

function readReadyRuntimeActualsDirect(cache, serviceId, matchesService) {
  const rows = cache.getAll(SYSTEM_TABLE_NAME.SERVICES) || EMPTY_LIST;
  return filterActualsForService(rows, serviceId, matchesService);
}

class BindingRouteProjectionCache {
  constructor() {
    this._bindingsByCache = new WeakMap();
    this._definitionMatchByCache = new WeakMap();
    this._readyActualsByCache = new WeakMap();
  }

  lookupTenantBindings(cache, sourceKind, tenantId) {
    const version = readTableMutationVersion(
      cache,
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    );
    if (version === null) {
      return scanTenantBindingsDirect(cache, sourceKind, tenantId);
    }
    if (typeof tenantId !== 'string' || typeof sourceKind !== 'string') {
      return EMPTY_BINDING_BUCKET;
    }
    let state = this._bindingsByCache.get(cache);
    if (!state || state.version !== version) {
      state = {
        byBucket: new Map(),
        byBucketName: new Map(),
        rawRowsByBucket: groupBindingRowsByBucket(cache),
        version,
      };
      this._bindingsByCache.set(cache, state);
    }
    const bucketKey = makeBucketKey(sourceKind, tenantId);
    let projected = state.byBucket.get(bucketKey);
    if (projected) {
      return projected;
    }
    const rawRows = state.rawRowsByBucket.get(bucketKey);
    if (!rawRows) {
      return EMPTY_BINDING_BUCKET;
    }
    projected = projectBindingRows(rawRows);
    state.byBucket.set(bucketKey, projected);
    return projected;
  }

  lookupNamedTenantBindings(cache, sourceKind, tenantId, name) {
    const bucket = this.lookupTenantBindings(cache, sourceKind, tenantId);
    if (bucket.corrupt || bucket.bindings.length === 0) {
      return bucket;
    }
    if (typeof name !== 'string' || name.length === 0) {
      return EMPTY_BINDING_BUCKET;
    }
    const version = readTableMutationVersion(
      cache,
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    );
    if (version === null) {
      return filterBindingsBySourceNameDirect(bucket.bindings, name);
    }
    const state = this._bindingsByCache.get(cache);
    if (!state || state.version !== version) {
      return filterBindingsBySourceNameDirect(bucket.bindings, name);
    }
    const bucketKey = makeBucketKey(sourceKind, tenantId);
    let byName = state.byBucketName.get(bucketKey);
    if (!byName) {
      byName = groupBindingsBySourceName(bucket.bindings);
      state.byBucketName.set(bucketKey, byName);
    }
    return byName.get(name) || EMPTY_BINDING_BUCKET;
  }

  lookupDefinitionMatch(cache, candidate, sourceKind, evaluateMatch) {
    const vBindings = readTableMutationVersion(
      cache,
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    );
    const vDefs = readTableMutationVersion(
      cache,
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    );
    if (vBindings === null || vDefs === null) {
      return evaluateMatch(cache, candidate, sourceKind);
    }
    let state = this._definitionMatchByCache.get(cache);
    if (!state || state.vBindings !== vBindings || state.vDefs !== vDefs) {
      state = {
        byKey: new Map(),
        vBindings,
        vDefs,
      };
      this._definitionMatchByCache.set(cache, state);
    }
    const lookupKey = makeBucketKey(sourceKind, candidate.bindingVersionId);
    const hit = state.byKey.get(lookupKey);
    if (hit && hit.bindingRef === candidate) {
      return hit.result;
    }
    const result = evaluateMatch(cache, candidate, sourceKind);
    state.byKey.set(lookupKey, {
      bindingRef: candidate,
      result,
    });
    return result;
  }

  lookupReadyRuntimeActuals(cache, serviceId, matchesService) {
    const version = readTableMutationVersion(cache, SYSTEM_TABLE_NAME.SERVICES);
    if (version === null) {
      return readReadyRuntimeActualsDirect(cache, serviceId, matchesService);
    }
    let state = this._readyActualsByCache.get(cache);
    if (!state || state.version !== version) {
      state = {
        byServiceId: new Map(),
        readyRuntimeRows: collectReadyRuntimeRows(cache),
        version,
      };
      this._readyActualsByCache.set(cache, state);
    }
    let matched = state.byServiceId.get(serviceId);
    if (!matched) {
      matched = filterActualsForService(
        state.readyRuntimeRows,
        serviceId,
        matchesService,
      );
      if (matched.length > 0) {
        state.byServiceId.set(serviceId, matched);
      }
    }
    return matched;
  }
}

export {
  BindingRouteProjectionCache,
  readReadyRuntimeActualsDirect,
};

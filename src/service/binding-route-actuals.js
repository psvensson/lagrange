/**
 * Shared binding-route predicates over cache-projected rows: whether a
 * service definition is the ACTIVE compilation of a specific immutable
 * Binding, and whether a services row is a ready runtime Cell actual for
 * a service. Owner-neutral — the request and call Binding route
 * resolvers parameterize only the Binding source kind they route.
 */

import {createHash} from 'node:crypto';

import {
  SYSTEM_TABLE_NAME,
} from '../bootstrap/system-table-schemas-constants.js';
import {
  UNIFIED_SERVICE_TYPE,
} from '../constants/unified-service-lifecycle.js';
import {
  canonicalJson,
} from '../control-plane/owners/deployment-binding-contract.js';
import {
  deriveRequestServiceDefinitionId,
  getBindingServiceDefinitionSourceKind,
} from
  '../control-plane/owners/request-binding-service-definition-contract.js';
import {
  runtimeServiceReplicaBelongsToEntity,
} from '../rebalancer/runtime-service-replica-identity.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  WASM_SERVICE_DEFINITION_STATUS,
} from '../wasm-service/wasm-service-constants.js';

import {
  readReadyRuntimeActualsDirect,
} from './binding-route-projection-cache.js';

const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const SELECTION_HASH_HEX_LENGTH = 12;
const SELECTION_HASH_RADIX = 16;

function normalizeExcludedReplicaIds(excludeReplicaIds) {
  if (!excludeReplicaIds) {
    return null;
  }
  if (excludeReplicaIds instanceof Set) {
    return excludeReplicaIds.size > 0 ? excludeReplicaIds : null;
  }
  if (!Array.isArray(excludeReplicaIds) || excludeReplicaIds.length === 0) {
    return null;
  }
  const normalized = new Set();
  for (const replicaId of excludeReplicaIds) {
    if (typeof replicaId === 'string' && replicaId.length > 0) {
      normalized.add(replicaId);
    }
  }
  return normalized.size > 0 ? normalized : null;
}

function filterExcludedReplicaActuals(actuals, excludeReplicaIds) {
  const excluded = normalizeExcludedReplicaIds(excludeReplicaIds);
  if (!excluded) {
    return actuals;
  }
  return actuals.filter((candidate) => !excluded.has(candidate.service_id));
}

function narrowPreferredHostActuals(actuals, preferredHostNodeId) {
  if (typeof preferredHostNodeId !== 'string' || preferredHostNodeId.length === 0) {
    return actuals;
  }
  const local = [];
  for (const candidate of actuals) {
    if (candidate?.node_id === preferredHostNodeId) {
      local.push(candidate);
    }
  }
  return local.length > 0 ? local : actuals;
}

function selectReplicaActual(actuals, selectionKey, options = {}) {
  const available = filterExcludedReplicaActuals(
    actuals,
    options.excludeReplicaIds,
  );
  if (available.length === 0) {
    return Object.freeze({
      allExcluded: actuals.length > 0,
      found: false,
    });
  }
  const candidates = narrowPreferredHostActuals(
    available,
    options.preferredHostNodeId,
  );
  const ordered = candidates.slice().sort(
    (left, right) =>
      String(left.service_id).localeCompare(String(right.service_id)),
  );
  const slotOrdinal = Number.isInteger(options.slotOrdinal) ?
    options.slotOrdinal :
    0;
  if (!selectionKey) {
    return Object.freeze({
      actual: ordered[slotOrdinal % ordered.length],
      found: true,
    });
  }
  const selectionHash = createHash(HASH_ALGORITHM)
    .update(String(selectionKey))
    .digest(HASH_ENCODING);
  const selection =
    Number.parseInt(
      selectionHash.slice(0, SELECTION_HASH_HEX_LENGTH),
      SELECTION_HASH_RADIX,
    ) +
    slotOrdinal;
  return Object.freeze({
    actual: ordered[selection % ordered.length],
    found: true,
  });
}

function filterGenerationalBindingCandidates(bindings, request, cache) {
  const byBindingId = new Map();
  for (const binding of bindings) {
    const list = byBindingId.get(binding.bindingId) || [];
    list.push(binding);
    byBindingId.set(binding.bindingId, list);
  }
  if (byBindingId.size > 1) {
    return {ambiguous: true, candidates: []};
  }
  let candidates = [...byBindingId.values()][0];
  candidates.sort((a, b) => b.generation - a.generation);

  if (request.bindingVersionId) {
    candidates = candidates.filter(
      (b) => b.bindingVersionId === request.bindingVersionId,
    );
  }
  if (request.callerServiceId) {
    const callerDef = cache.get(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      request.callerServiceId,
    );
    if (callerDef) {
      const matchingCaller = candidates.filter(
        (b) =>
          b.declaration.target.package_id === callerDef.package_id &&
          b.declaration.target.manifest_digest === callerDef.manifest_digest,
      );
      if (matchingCaller.length > 0) {
        candidates = matchingCaller;
      }
    }
  }
  return {ambiguous: false, candidates};
}

function evaluateActiveDefinitionMatch(cache, candidate, sourceKind) {
  const serviceId =
    deriveRequestServiceDefinitionId(candidate.bindingVersionId);
  const definition = cache.get(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    serviceId,
  );
  const isActive = isActiveDefinitionForBinding(
    definition,
    candidate,
    sourceKind,
  );
  return Object.freeze({definition, isActive, serviceId});
}

function findActiveReadyBindingCandidate(
  candidates,
  cache,
  sourceKind,
  projectionCache = null,
) {
  for (const candidate of candidates) {
    const {definition, isActive, serviceId} = projectionCache ?
      projectionCache.lookupDefinitionMatch(
        cache,
        candidate,
        sourceKind,
        evaluateActiveDefinitionMatch,
      ) :
      evaluateActiveDefinitionMatch(cache, candidate, sourceKind);
    if (!isActive) {
      continue;
    }
    const actuals = projectionCache ?
      projectionCache.lookupReadyRuntimeActuals(
        cache,
        serviceId,
        isReadyRuntimeActual,
      ) :
      readReadyRuntimeActualsDirect(cache, serviceId, isReadyRuntimeActual);
    if (actuals.length > 0) {
      return {
        chosenActuals: actuals,
        chosenBinding: candidate,
        chosenDefinition: definition,
        found: true,
        serviceId,
      };
    }
  }
  return {found: false};
}

function isActiveDefinitionForBinding(definition, binding, sourceKind) {
  if (
    definition?.status !== WASM_SERVICE_DEFINITION_STATUS.ACTIVE ||
    definition?.binding_version_id !== binding.bindingVersionId ||
    getBindingServiceDefinitionSourceKind(definition) !== sourceKind
  ) {
    return false;
  }
  try {
    const projection = JSON.parse(definition.binding_projection);
    return projection.binding_version_id === binding.bindingVersionId &&
      projection.tenant_id === binding.tenantId &&
      canonicalJson(projection.declaration) ===
        canonicalJson(binding.declaration);
  } catch {
    return false;
  }
}

function isReadyRuntimeActual(actual, serviceId) {
  return actual?.service_type === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE &&
    actual?.status === ReplicaStatus.ACTIVE &&
    typeof actual?.node_id === 'string' &&
    actual.node_id.length > 0 &&
    runtimeServiceReplicaBelongsToEntity(actual?.service_id, serviceId);
}

export {
  filterExcludedReplicaActuals,
  filterGenerationalBindingCandidates,
  findActiveReadyBindingCandidate,
  selectReplicaActual,
};

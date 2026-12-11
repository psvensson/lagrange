import {
  DEPLOYMENT_BINDING_SCHEMA_VERSION_V3,
  DEPLOYMENT_BINDING_SOURCE_KIND,
  canonicalizeAdmittedRequestUrl,
  matchesMountPathPrefix,
} from '../control-plane/owners/deployment-binding-contract.js';
import {
  filterGenerationalBindingCandidates,
  findActiveReadyBindingCandidate,
  selectReplicaActual,
} from './binding-route-actuals.js';
import {
  BindingRouteProjectionCache,
} from './binding-route-projection-cache.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  createRoutingFailure,
} from './request-cell-routing-contract.js';

const DEFAULT_MOUNT_HOST = '*';
const ANY_REQUEST_METHOD = 'ANY';
const ROUTE_RESOLVER_ERROR = Object.freeze({
  CACHE_REQUIRED:
    'RequestBindingRouteResolver requires a system table cache',
  CORRUPT_BINDING:
    'Matching request Binding is outside its immutable contract',
  INVALID_URL:
    'Request URL contains invalid or ambiguous path encoding',
  ROUTE_AMBIGUOUS:
    'More than one immutable request Binding matches this tenant route',
  ROUTE_NOT_FOUND:
    'No immutable request Binding matches this tenant route',
  ROUTE_UNAVAILABLE:
    'The matched request Binding has no current ready Cell',
  TARGET_STALE:
    'The selected request Cell actual is stale, moved, or superseded',
});

function canonicalizeRequestTarget(request) {
  try {
    return canonicalizeAdmittedRequestUrl(request);
  } catch (cause) {
    throw createRoutingFailure(
      REQUEST_CELL_ROUTE_ERROR_CODE.INVALID_REQUEST,
      ROUTE_RESOLVER_ERROR.INVALID_URL,
      {cause},
    );
  }
}

function matchesMountHost(sourceHost, requestHost) {
  const normalizedHost = (sourceHost ?? DEFAULT_MOUNT_HOST).toLowerCase();
  return normalizedHost === DEFAULT_MOUNT_HOST || normalizedHost === requestHost;
}

function matchesMountMethod(sourceMethod, requestMethod) {
  return (
    sourceMethod === undefined ||
    sourceMethod === ANY_REQUEST_METHOD ||
    sourceMethod === requestMethod
  );
}

function matchesRequestBindingSource(source, request, canonicalUrl) {
  if (source.path_prefix !== undefined) {
    return (
      matchesMountHost(source.host, canonicalUrl.host) &&
      matchesMountMethod(source.method, request.method) &&
      matchesMountPathPrefix(canonicalUrl.path, source.path_prefix)
    );
  }
  return (
    source.method === request.method &&
    source.path === canonicalUrl.path
  );
}

class RequestBindingRouteResolver {
  constructor(options = {}) {
    this._systemTableCacheProvider =
      typeof options.systemTableCacheProvider === 'function' ?
        options.systemTableCacheProvider :
        () => options.systemTableCache || null;
    this._projectionCache = new BindingRouteProjectionCache();
  }

  _getCache() {
    const cache = this._systemTableCacheProvider();
    if (
      !cache ||
      typeof cache.get !== 'function' ||
      typeof cache.getAll !== 'function'
    ) {
      throw createRoutingFailure(
        REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        ROUTE_RESOLVER_ERROR.CACHE_REQUIRED,
        {classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    }
    return cache;
  }

  _findMatchingBindings(cache, request, canonicalUrl) {
    const tenantId = request.securityContext?.tenantId ?? request.tenantId;
    const {bindings, corrupt, corruptCause} =
      this._projectionCache.lookupTenantBindings(
        cache,
        DEPLOYMENT_BINDING_SOURCE_KIND.REQUEST,
        tenantId,
      );
    if (corrupt) {
      throw createRoutingFailure(
        REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        ROUTE_RESOLVER_ERROR.CORRUPT_BINDING,
        {
          cause: corruptCause,
          classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        },
      );
    }
    const matches = [];
    for (const binding of bindings) {
      if (
        matchesRequestBindingSource(
          binding.declaration.source,
          request,
          canonicalUrl,
        )
      ) {
        matches.push(binding);
      }
    }
    return matches;
  }

  resolve(request) {
    const cache = this._getCache();
    const canonicalUrl = canonicalizeRequestTarget(request);
    const bindings = this._findMatchingBindings(cache, request, canonicalUrl);
    if (bindings.length === 0) {
      throw createRoutingFailure(
        REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
        ROUTE_RESOLVER_ERROR.ROUTE_NOT_FOUND,
      );
    }

    const {ambiguous, candidates} =
      filterGenerationalBindingCandidates(bindings, request, cache);
    if (ambiguous) {
      throw createRoutingFailure(
        REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_AMBIGUOUS,
        ROUTE_RESOLVER_ERROR.ROUTE_AMBIGUOUS,
      );
    }

    const active = findActiveReadyBindingCandidate(
      candidates,
      cache,
      DEPLOYMENT_BINDING_SOURCE_KIND.REQUEST,
      this._projectionCache,
    );
    if (!active.found) {
      throw createRoutingFailure(
        REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        ROUTE_RESOLVER_ERROR.ROUTE_UNAVAILABLE,
        {classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    }

    const {chosenActuals, chosenBinding, chosenDefinition, serviceId} = active;
    const pinnedActual = request.expectedReplicaId ?
      chosenActuals.find((candidate) =>
        candidate.service_id === request.expectedReplicaId &&
        (!request.expectedNodeId || candidate.node_id === request.expectedNodeId)) :
      null;
    let chosenActual = pinnedActual;
    if (!chosenActual) {
      const selection = selectReplicaActual(chosenActuals, request.invocationId, {
        excludeReplicaIds: request.excludeReplicaIds,
        preferredHostNodeId: request.preferredHostNodeId,
      });
      if (!selection.found) {
        throw createRoutingFailure(
          REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
          ROUTE_RESOLVER_ERROR.ROUTE_UNAVAILABLE,
          {classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      }
      chosenActual = selection.actual;
    }
    const handlerId =
      chosenBinding.declaration.schema_version ===
      DEPLOYMENT_BINDING_SCHEMA_VERSION_V3 ?
        chosenBinding.declaration.target.handler_id :
        null;

    return Object.freeze({
      admittedUrl: canonicalUrl.url,
      bindingDigest: chosenDefinition.binding_digest,
      bindingId: chosenBinding.bindingId,
      bindingVersionId: chosenBinding.bindingVersionId,
      generation: chosenBinding.generation,
      handlerId,
      method: request.method,
      nodeId: chosenActual.node_id,
      path: canonicalUrl.path,
      replicaId: chosenActual.service_id,
      serviceId,
      targetAddress:
        `${chosenActual.node_id}/service/runtime-service-handler`,
      targetNodeId: chosenActual.node_id,
      tenantId: chosenBinding.tenantId,
    });
  }

  assertSelectedRoute(request, expectedRoute) {
    const current = this.resolve({
      ...request,
      bindingVersionId: expectedRoute?.bindingVersionId,
      expectedNodeId: expectedRoute?.nodeId,
      expectedReplicaId: expectedRoute?.replicaId,
    });
    const fields = [
      'bindingDigest',
      'bindingVersionId',
      'handlerId',
      'method',
      'nodeId',
      'path',
      'replicaId',
      'serviceId',
      'targetAddress',
      'targetNodeId',
      'tenantId',
    ];
    if (fields.some((field) =>
      current[field] !== expectedRoute?.[field])) {
      throw createRoutingFailure(
        REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
        ROUTE_RESOLVER_ERROR.TARGET_STALE,
        {
          classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
          preserveReplicaState: true,
        },
      );
    }
    return current;
  }
}

export {RequestBindingRouteResolver};

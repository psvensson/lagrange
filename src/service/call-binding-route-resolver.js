import {SYSTEM_TABLE_NAME} from
  '../bootstrap/system-table-schemas-constants.js';
import {
  DEPLOYMENT_BINDING_SCHEMA_VERSION_V3,
  DEPLOYMENT_BINDING_SOURCE_KIND,
  projectBinding,
} from '../control-plane/owners/deployment-binding-contract.js';
import {
  filterExcludedReplicaActuals,
  filterGenerationalBindingCandidates,
  findActiveReadyBindingCandidate,
  selectReplicaActual,
} from './binding-route-actuals.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  createCallRoutingFailure,
  parseCallInvocationIdentity,
} from './call-cell-routing-contract.js';
import {
  computeParameterSchemaDigest,
} from './call-selector-parameter-contract.js';

const ROUTE_RESOLVER_ERROR = Object.freeze({
  CACHE_REQUIRED:
    'CallBindingRouteResolver requires a system table cache',
  CORRUPT_BINDING:
    'Matching call Binding is outside its immutable contract',
  NOT_INVOCABLE:
    'The matched call Binding declares no partition-local statement',
  ROUTE_AMBIGUOUS:
    'More than one immutable call Binding matches this tenant call',
  ROUTE_NOT_FOUND:
    'No immutable call Binding matches this tenant call',
  ROUTE_UNAVAILABLE:
    'The matched call Binding has no current ready Cell',
  HOST_CELL_UNAVAILABLE:
    'The matched call Binding has no ready Cell on the shard host node',
  TARGET_STALE:
    'The selected call Cell actual is stale, moved, or superseded',
});

// One invocation, many wire identities: the base identity hashes to the
// invocation's primary replica; slot-scoped identities offset from that
// primary by their slot ordinal, spreading shard runs deterministically
// across the ready replicas — every hop parsing the same wire identity
// (adapter selection, receiver re-assert) lands on the same replica.
function selectCallReplicaActual(actuals, invocationId) {
  const identity = parseCallInvocationIdentity(invocationId);
  return selectReplicaActual(actuals, identity.baseInvocationId, {
    slotOrdinal: identity.slotOrdinal,
  });
}

// The resolved route carries the bound operation id for v3 bindings
// (the generic-dispatch ABI's first argument); schema v2 keeps the
// pre-v3 invocation shape with no operation tag.
function resolvedHandlerId(binding) {
  return binding.declaration.schema_version ===
    DEPLOYMENT_BINDING_SCHEMA_VERSION_V3 ?
    binding.declaration.target.handler_id :
    null;
}

function narrowPreferredHostActuals(request, hostNodeId, selectable) {
  if (hostNodeId) return selectable;
  const preferred = request.preferredHostNodeId;
  if (typeof preferred !== 'string' || preferred.length === 0) {
    return selectable;
  }
  const local = selectable.filter((candidate) => candidate.node_id === preferred);
  return local.length > 0 ? local : selectable;
}

function selectHostScopedActual(request, chosenActuals) {
  const hostNodeId = typeof request.hostNodeId === 'string' &&
    request.hostNodeId.length > 0 ?
    request.hostNodeId :
    null;
  const selectable = hostNodeId ?
    chosenActuals.filter((candidate) => candidate.node_id === hostNodeId) :
    chosenActuals;
  if (selectable.length === 0) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
      `${ROUTE_RESOLVER_ERROR.HOST_CELL_UNAVAILABLE}: ${hostNodeId}`,
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    );
  }
  const pinnedActual = request.expectedReplicaId ?
    selectable.find((candidate) =>
      candidate.service_id === request.expectedReplicaId &&
      (!request.expectedNodeId || candidate.node_id === request.expectedNodeId)) :
    null;
  if (pinnedActual) {
    return {actual: pinnedActual, hostNodeId};
  }
  const available = filterExcludedReplicaActuals(
    selectable,
    request.excludeReplicaIds,
  );
  if (available.length === 0) {
    if (hostNodeId) {
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
        `${ROUTE_RESOLVER_ERROR.HOST_CELL_UNAVAILABLE}: ${hostNodeId}`,
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    }
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
      ROUTE_RESOLVER_ERROR.ROUTE_UNAVAILABLE,
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    );
  }
  const selectionPool = narrowPreferredHostActuals(
    request, hostNodeId, available,
  );
  const selection = selectCallReplicaActual(selectionPool, request.invocationId);
  return {
    actual: selection.actual,
    hostNodeId,
  };
}

const PAGED_ROUTE_FIELD_KEYS = Object.freeze([
  'maxPages',
  'maxShardBytes',
  'maxShardRows',
  'pageKey',
  'pageRowBound',
  'stateSchema',
]);

function resolvePagedRouteFields(source, chosenDefinition) {
  const fields = {};
  for (const key of PAGED_ROUTE_FIELD_KEYS) {
    const val = source?.[key] !== undefined ?
      source[key] :
      chosenDefinition?.[key];
    if (val !== undefined) {
      fields[key] = val;
    }
  }
  return fields;
}

function buildResolvedCallRoute(
  request,
  active,
  statement,
  hostNodeId,
  actual,
) {
  const {chosenBinding, chosenDefinition, serviceId} = active;
  const source = chosenBinding.declaration.source;
  const parameters = source.parameters;
  return Object.freeze({
    bindingDigest: chosenDefinition.binding_digest,
    bindingId: chosenBinding.bindingId,
    bindingVersionId: chosenBinding.bindingVersionId,
    generation: chosenBinding.generation,
    handlerId: resolvedHandlerId(chosenBinding),
    hostNodeId,
    name: request.name,
    nodeId: actual.node_id,
    ...resolvePagedRouteFields(source, chosenDefinition),
    ...(parameters !== undefined ? {parameters} : {}),
    replicaId: actual.service_id,
    serviceId,
    statement,
    targetAddress: `${actual.node_id}/service/runtime-service-handler`,
    targetNodeId: actual.node_id,
    tenantId: chosenBinding.tenantId,
  });
}

class CallBindingRouteResolver {
  constructor(options = {}) {
    this._systemTableCacheProvider =
      typeof options.systemTableCacheProvider === 'function' ?
        options.systemTableCacheProvider :
        () => options.systemTableCache || null;
  }

  getSystemTableCache() {
    return this._systemTableCacheProvider();
  }

  _getCache() {
    const cache = this._systemTableCacheProvider();
    if (
      !cache ||
      typeof cache.get !== 'function' ||
      typeof cache.getAll !== 'function'
    ) {
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        ROUTE_RESOLVER_ERROR.CACHE_REQUIRED,
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    }
    return cache;
  }

  _findMatchingBindings(cache, request) {
    const rows =
      cache.getAll(SYSTEM_TABLE_NAME.SERVICE_BINDINGS) || [];
    const matches = [];
    const tenantId = request.securityContext?.tenantId ?? request.tenantId;
    for (const row of rows) {
      if (
        row?.tenant_id !== tenantId ||
        row?.source_kind !== DEPLOYMENT_BINDING_SOURCE_KIND.CALL
      ) {
        continue;
      }
      try {
        const binding = projectBinding(row);
        if (binding.declaration.source.name === request.name) {
          matches.push(binding);
        }
      } catch (cause) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
          ROUTE_RESOLVER_ERROR.CORRUPT_BINDING,
          {
            cause,
            classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
          },
        );
      }
    }
    return matches;
  }

  resolve(request) {
    const cache = this._getCache();
    const bindings = this._findMatchingBindings(cache, request);
    if (bindings.length === 0) {
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
        ROUTE_RESOLVER_ERROR.ROUTE_NOT_FOUND,
      );
    }

    const {ambiguous, candidates} =
      filterGenerationalBindingCandidates(bindings, request, cache);
    if (ambiguous) {
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_AMBIGUOUS,
        ROUTE_RESOLVER_ERROR.ROUTE_AMBIGUOUS,
      );
    }

    const active = findActiveReadyBindingCandidate(
      candidates,
      cache,
      DEPLOYMENT_BINDING_SOURCE_KIND.CALL,
    );
    if (!active.found) {
      if (candidates.length > 0 &&
          candidates.every((c) => !c.declaration.source.statement)) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.NOT_INVOCABLE,
          ROUTE_RESOLVER_ERROR.NOT_INVOCABLE,
        );
      }
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        ROUTE_RESOLVER_ERROR.ROUTE_UNAVAILABLE,
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    }

    const {chosenActuals, chosenBinding} = active;
    const statement = chosenBinding.declaration.source.statement;
    if (typeof statement !== 'string' || statement.length === 0) {
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.NOT_INVOCABLE,
        ROUTE_RESOLVER_ERROR.NOT_INVOCABLE,
      );
    }

    const {actual, hostNodeId} =
      selectHostScopedActual(request, chosenActuals);
    return buildResolvedCallRoute(
      request,
      active,
      statement,
      hostNodeId,
      actual,
    );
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
      'hostNodeId',
      'name',
      'nodeId',
      'replicaId',
      'serviceId',
      'statement',
      'targetAddress',
      'targetNodeId',
      'tenantId',
    ];
    const currentParamsDigest = computeParameterSchemaDigest(
      current.parameters);
    const expectedParamsDigest = computeParameterSchemaDigest(
      expectedRoute?.parameters);
    if (currentParamsDigest !== expectedParamsDigest ||
        fields.some((field) =>
          (current[field] ?? null) !== (expectedRoute?.[field] ?? null))) {
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
        ROUTE_RESOLVER_ERROR.TARGET_STALE,
        {
          classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
          preserveReplicaState: true,
          staleKind: CALL_CELL_STALE_KIND.REPLICA,
        },
      );
    }
    return current;
  }
}

export {CallBindingRouteResolver};

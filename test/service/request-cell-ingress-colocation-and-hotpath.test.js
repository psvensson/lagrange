/**
 * Deterministic witnesses for Request-Cell ingress colocation and hot-path
 * efficiency (Quest request-cell-ingress-colocation-and-hotpath):
 *
 *  W1. BootstrapAPI wires localNodeIdProvider into RequestCellHttpAdapter,
 *      populating ingressNodeId and routing 100% of traffic locally when a
 *      ready local replica exists on a 7-node cluster (0% remote forwarding),
 *      falling back cleanly to deterministic hash when absent locally.
 *  W2. Local replica pre-execution exclusion failover (OVERLOADED / TARGET_STALE)
 *      and Idempotency-Key preservation: same-node coalescing, cross-node
 *      sequential durable replay, and cross-node concurrent durable fencing.
 *  W3. Attempt-1 context deduplication on keyed ingress: _routeResolver.resolve
 *      and _prepareAttemptContext run once (not twice) on attempt 1, and
 *      re-prepare cleanly on retries with excludeReplicaIds.
 *  W4. Fast raw-deflate (Z_BEST_SPEED) x-lagrange-runtime-execution-trace
 *      header decodes identically with inflateRawSync and preserves
 *      non-enumerable bodyBytes.
 *  W5. Bounded _pinnedRevisionsByKeyScope and _primaryKeyScopeByTenantKey
 *      (R13): FIFO eviction of inactive keys under both small explicit cap and
 *      default 4096 cap while strictly protecting in-flight keys.
 *  W6. Cache-versioned binding route projection memoization (SystemTableCache
 *      and ReadOnlySystemTableCache) with immediate same-turn invalidation on
 *      SERVICES, SERVICE_DEFINITIONS, and SERVICE_BINDINGS mutations, plus
 *      zero stale caching on stub caches without getTableMutationVersion.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {inflateRawSync} from 'node:zlib';

import {BootstrapAPI} from '../../src/bootstrap/bootstrap-api.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {createReadOnlyCache} from
  '../../src/cache/read-only-system-table-cache.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/index.js';
import {
  assertCurrentRequestCellTarget,
  handleRequestCellInvocation,
} from '../../src/node/runtime-service-request-cell-handler.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {
  BindingRouteProjectionCache,
} from '../../src/service/binding-route-projection-cache.js';
import {RequestBindingRouteResolver} from
  '../../src/service/request-binding-route-resolver.js';
import {RequestCellHttpAdapter} from
  '../../src/service/request-cell-http-adapter.js';
import {
  DEFAULT_MAX_KEYED_PIN_ENTRIES,
} from '../../src/service/request-cell-keyed-pin-store.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  createInvocationIdentity,
} from '../../src/service/request-cell-routing-contract.js';
import {
  buildDeliveryEnvelope,
} from '../../src/transport/transport-semantic-outcome.js';
import {
  initializeTestEnvironment,
} from '../bootstrap/bootstrap-api-test-fixtures.js';
import {
  buildBindingDeployment,
  createRuntimeReplicaRow,
} from './call-binding-fixture-helper.js';
import {
  MemoryInvocationJournal,
  createDeploymentRows,
  createRuntime,
} from './minimal-deployment-request-cell-routing-fixture.js';

const TENANT_ID = 'tenant-w4-hotpath';
const OTHER_TENANT_ID = 'tenant-w4-other';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});
const OTHER_SECURITY_CONTEXT = Object.freeze({
  principal: 'other-user',
  roles: Object.freeze(['application']),
  tenantId: OTHER_TENANT_ID,
});
const SEVEN_NODE_IDS = Object.freeze([
  'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7',
]);
const TRACE_HEADER_NAME = 'x-lagrange-runtime-execution-trace';

function seedRequestClusterCache(nodeIds, overrides = {}) {
  const deployment = buildBindingDeployment({
    artifactDigest: `sha256:${(overrides.digit || 'a').repeat(64)}`,
    kind: 'request',
    name: overrides.name || 'orders-request-w4',
    packageId: `service-package-${(overrides.digit || 'a').repeat(64)}`,
    path: overrides.path || '/orders',
    securityContext: overrides.securityContext || SECURITY_CONTEXT,
  });
  const cache = overrides.cache || new SystemTableCache();
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.UPSERT,
    deployment.bindingRow,
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    deployment.definition,
  );
  const serviceId = deployment.definition.service_id;
  const replicaIdByNode = new Map();
  nodeIds.forEach((nodeId, idx) => {
    const replicaId = `${serviceId}-r${idx + 1}`;
    replicaIdByNode.set(nodeId, replicaId);
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      createRuntimeReplicaRow(serviceId, replicaId, nodeId),
    );
  });
  return {cache, deployment, replicaIdByNode, serviceId};
}

function okDelivery(payload = {ok: true}) {
  return {
    answer: {
      componentResponse: {
        body: JSON.stringify(payload),
        headers: [['content-type', 'application/json']],
        status: 200,
      },
      handlerProcessed: true,
      invocationOutcome: {code: null, invoked: true},
      processed: true,
    },
  };
}

test('W1: BootstrapAPI wires localNodeIdProvider for 0% forwarding on 7 nodes and populates ingressNodeId', async () => {
  initializeTestEnvironment();
  const {cache, replicaIdByNode} = seedRequestClusterCache(SEVEN_NODE_IDS);
  const readOnlyCache = createReadOnlyCache(cache);

  const dispatchesN4 = [];
  const apiN4 = new BootstrapAPI({
    messageRouter: {
      async deliver(targetAddress, envelope) {
        dispatchesN4.push({
          replicaId: envelope.payload.route.replicaId,
          targetAddress,
          targetNodeId: envelope.payload.route.targetNodeId,
        });
        return buildDeliveryEnvelope(
          {acknowledged: true},
          okDelivery({node: envelope.payload.route.targetNodeId}).answer,
        );
      },
    },
    requestCellAuthenticateRequest: async () => SECURITY_CONTEXT,
    seedNodeAddress: 'http://n4:8080',
    seedNodeId: 'n4',
    systemTableCache: readOnlyCache,
  });
  const dispatchContextsN4 = [];
  const origDispatchN4 =
    apiN4.requestCellRoutingSurface.serviceDispatcher.dispatch.bind(
      apiN4.requestCellRoutingSurface.serviceDispatcher,
    );
  apiN4.requestCellRoutingSurface.serviceDispatcher.dispatch = (env, ctx) => {
    dispatchContextsN4.push({ingressNodeId: ctx?.nodeId ?? null});
    return origDispatchN4(env, ctx);
  };

  const dispatchesN7 = [];
  const apiN7 = new BootstrapAPI({
    messageRouter: {
      async deliver(targetAddress, envelope) {
        dispatchesN7.push({
          replicaId: envelope.payload.route.replicaId,
          targetAddress,
          targetNodeId: envelope.payload.route.targetNodeId,
        });
        return buildDeliveryEnvelope(
          {acknowledged: true},
          okDelivery({node: envelope.payload.route.targetNodeId}).answer,
        );
      },
    },
    requestCellAuthenticateRequest: async () => SECURITY_CONTEXT,
    seedNodeAddress: 'http://n7:8080',
    seedNodeId: 'n7',
    systemTableCache: readOnlyCache,
  });
  const dispatchContextsN7 = [];
  const origDispatchN7 =
    apiN7.requestCellRoutingSurface.serviceDispatcher.dispatch.bind(
      apiN7.requestCellRoutingSurface.serviceDispatcher,
    );
  apiN7.requestCellRoutingSurface.serviceDispatcher.dispatch = (env, ctx) => {
    dispatchContextsN7.push({ingressNodeId: ctx?.nodeId ?? null});
    return origDispatchN7(env, ctx);
  };

  for (let i = 0; i < 10; i += 1) {
    const resUnkeyed = await apiN4.requestCellHttpAdapter.invoke({
      body: {seq: i},
      headers: {},
      method: 'POST',
      url: 'http://n4:8080/orders',
    });
    assert.equal(resUnkeyed.status, 200);
    const resKeyed = await apiN4.requestCellHttpAdapter.invoke({
      body: {seq: i},
      headers: {'idempotency-key': `local-n4-${i}`},
      method: 'POST',
      url: 'http://n4:8080/orders',
    });
    assert.equal(resKeyed.status, 200);

    const resN7 = await apiN7.requestCellHttpAdapter.invoke({
      body: {seq: i},
      headers: {'idempotency-key': `local-n7-${i}`},
      method: 'POST',
      url: 'http://n7:8080/orders',
    });
    assert.equal(resN7.status, 200);
  }

  assert.equal(dispatchesN4.length, 20);
  assert.equal(dispatchContextsN4.length, 20);
  assert.ok(
    dispatchesN4.every(
      (d, idx) =>
        d.targetNodeId === 'n4' &&
        d.replicaId === replicaIdByNode.get('n4') &&
        dispatchContextsN4[idx].ingressNodeId === 'n4',
    ),
    '100% of n4 ingress traffic must route locally to n4 with ingressNodeId=n4',
  );
  assert.equal(dispatchesN7.length, 10);
  assert.equal(dispatchContextsN7.length, 10);
  assert.ok(
    dispatchesN7.every(
      (d, idx) =>
        d.targetNodeId === 'n7' &&
        d.replicaId === replicaIdByNode.get('n7') &&
        dispatchContextsN7[idx].ingressNodeId === 'n7',
    ),
    '100% of n7 ingress traffic must route locally to n7 with ingressNodeId=n7',
  );

  // Absent locally (n8 has no replica): falls back cleanly to ready remote replicas.
  const remoteTargets = [];
  const apiN8 = new BootstrapAPI({
    messageRouter: {
      async deliver(_targetAddress, envelope) {
        remoteTargets.push({
          targetNodeId: envelope.payload.route.targetNodeId,
        });
        return buildDeliveryEnvelope(
          {acknowledged: true},
          okDelivery({node: envelope.payload.route.targetNodeId}).answer,
        );
      },
    },
    requestCellAuthenticateRequest: async () => SECURITY_CONTEXT,
    seedNodeAddress: 'http://n8:8080',
    seedNodeId: 'n8',
    systemTableCache: readOnlyCache,
  });
  const dispatchContextsN8 = [];
  const origDispatchN8 =
    apiN8.requestCellRoutingSurface.serviceDispatcher.dispatch.bind(
      apiN8.requestCellRoutingSurface.serviceDispatcher,
    );
  apiN8.requestCellRoutingSurface.serviceDispatcher.dispatch = (env, ctx) => {
    dispatchContextsN8.push({ingressNodeId: ctx?.nodeId ?? null});
    return origDispatchN8(env, ctx);
  };
  const fallbackRes = await apiN8.requestCellHttpAdapter.invoke({
    body: {seq: 99},
    headers: {},
    method: 'POST',
    url: 'http://n8:8080/orders',
  });
  assert.equal(fallbackRes.status, 200);
  assert.equal(remoteTargets.length, 1);
  assert.equal(dispatchContextsN8[0].ingressNodeId, 'n8');
  assert.ok(SEVEN_NODE_IDS.includes(remoteTargets[0].targetNodeId));
});

test('W1b: _resolveLocalNodeId reads solely from localNodeIdProvider without request.server.nodeId fallback', async () => {
  const {cache} = seedRequestClusterCache(SEVEN_NODE_IDS);
  const realResolver = new RequestBindingRouteResolver({systemTableCache: cache});
  const observedPreferredHosts = [];
  const observedIngressNodes = [];
  const spyingResolver = {
    resolve(req) {
      observedPreferredHosts.push(req.preferredHostNodeId);
      return realResolver.resolve(req);
    },
  };
  const makeDispatcher = () => ({
    async dispatch(_envelope, ctx) {
      observedIngressNodes.push(ctx?.nodeId ?? null);
      return okDelivery({ok: true});
    },
  });

  const adapterWithoutProvider = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    routeResolver: spyingResolver,
    serviceDispatcher: makeDispatcher(),
  });
  assert.equal(
    adapterWithoutProvider._resolveLocalNodeId({server: {nodeId: 'n4'}}),
    null,
    'absent localNodeIdProvider must return null even if request.server.nodeId is set',
  );
  const res = await adapterWithoutProvider.invoke({
    body: {seq: 1},
    headers: {},
    method: 'POST',
    server: {nodeId: 'n4'},
    url: 'http://n4:8080/orders',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(observedPreferredHosts, [undefined]);
  assert.deepEqual(observedIngressNodes, [null]);

  const adapterEmptyProvider = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    localNodeIdProvider: () => '',
    routeResolver: spyingResolver,
    serviceDispatcher: makeDispatcher(),
  });
  assert.equal(
    adapterEmptyProvider._resolveLocalNodeId({server: {nodeId: 'n4'}}),
    null,
  );

  const adapterConfigured = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    localNodeIdProvider: () => 'n7',
    routeResolver: spyingResolver,
    serviceDispatcher: makeDispatcher(),
  });
  assert.equal(
    adapterConfigured._resolveLocalNodeId({server: {nodeId: 'n4'}}),
    'n7',
  );
});

test('W2: local replica exclusion fails over to remote replica and preserves Idempotency-Key replay & coalescing', async () => {
  initializeTestEnvironment();
  const {cache, replicaIdByNode} = seedRequestClusterCache(SEVEN_NODE_IDS);
  const routeResolver = new RequestBindingRouteResolver({systemTableCache: cache});
  const localReplicaId = replicaIdByNode.get('n4');

  for (const failureCode of [
    REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
    REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
  ]) {
    for (const mode of ['unkeyed', 'keyed']) {
      const attempted = [];
      const adapter = new RequestCellHttpAdapter({
        authenticateRequest: async () => SECURITY_CONTEXT,
        localNodeIdProvider: () => 'n4',
        routeResolver,
        serviceDispatcher: {
          async dispatch(envelope) {
            const {nodeId, replicaId} = envelope.payload.route;
            attempted.push({nodeId, replicaId});
            if (replicaId === localReplicaId) {
              return {
                answer: {
                  handlerProcessed: true,
                  invocationOutcome: {
                    classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                    code: failureCode,
                    invoked: false,
                    message: `local ${failureCode}`,
                  },
                  processed: false,
                },
              };
            }
            return okDelivery({servedBy: nodeId});
          },
        },
      });
      const response = await adapter.invoke({
        body: {mode, failureCode},
        headers: mode === 'keyed' ?
          {'idempotency-key': `failover-${failureCode}`} :
          {},
        method: 'POST',
        url: 'http://n4:8080/orders',
      });
      assert.equal(response.status, 200);
      assert.equal(attempted.length, 2, `${failureCode}/${mode}: 2 attempts`);
      assert.equal(attempted[0].nodeId, 'n4', 'Attempt 1 prefers local n4');
      assert.notEqual(
        attempted[1].nodeId,
        'n4',
        'Attempt 2 excludes local replica and fails over to a remote ready replica',
      );
    }
  }

  // Cross-node sequential replay + same-node coalescing through real durable journal.
  const rows = createDeploymentRows();
  const durableCache = new SystemTableCache();
  durableCache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.UPSERT,
    rows.bindingRow,
  );
  durableCache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    rows.definition,
  );
  const replicaA = `${rows.definition.service_id}-r1`;
  const replicaB = `${rows.definition.service_id}-r2`;
  durableCache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    createRuntimeReplicaRow(rows.definition.service_id, replicaA, 'node-a'),
  );
  durableCache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    createRuntimeReplicaRow(rows.definition.service_id, replicaB, 'node-b'),
  );
  const journal = new MemoryInvocationJournal();
  const runtimeA = createRuntime(rows, journal, replicaA, 'node-a');
  const runtimeB = createRuntime(rows, journal, replicaB, 'node-b');
  const durableResolver = new RequestBindingRouteResolver({
    systemTableCache: durableCache,
  });
  const makeHandler = (nodeId, replicaId, runtime) => ({
    localReplicas: new Map([[replicaId, {
      entityId: rows.definition.service_id,
      replicaHandle: runtime.replicaHandle,
      replicaId,
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId,
    requestBindingRouteResolver: durableResolver,
    serviceRuntimeLifecycle: runtime.lifecycle,
  });

  try {
    await runtimeA.lifecycle.prepare(runtimeA.replicaHandle, {});
    await runtimeA.lifecycle.start(runtimeA.replicaHandle);
    await runtimeB.lifecycle.prepare(runtimeB.replicaHandle, {});
    await runtimeB.lifecycle.start(runtimeB.replicaHandle);
    const handlerByNode = new Map([
      ['node-a', makeHandler('node-a', replicaA, runtimeA)],
      ['node-b', makeHandler('node-b', replicaB, runtimeB)],
    ]);
    const routedNodes = [];
    const makeIngressAdapter = (localNodeId) => new RequestCellHttpAdapter({
      authenticateRequest: async () => ({
        principal: 'app-user',
        roles: ['application'],
        tenantId: 'tenant-a',
      }),
      localNodeIdProvider: () => localNodeId,
      routeResolver: durableResolver,
      serviceDispatcher: {
        async dispatch(envelope) {
          const targetNodeId = envelope.payload.route.targetNodeId;
          routedNodes.push({ingress: localNodeId, target: targetNodeId});
          const answer = await handleRequestCellInvocation(
            handlerByNode.get(targetNodeId),
            envelope,
            localNodeId,
          );
          return {answer};
        },
      },
    });
    const adapterA = makeIngressAdapter('node-a');
    const adapterB = makeIngressAdapter('node-b');

    // Same-node concurrent duplicate coalesces on node-a.
    const [r1, r2] = await Promise.all([
      adapterA.invoke({
        body: {amount: 50},
        headers: {'idempotency-key': 'cross-node-idem-1'},
        method: 'POST',
        url: 'http://node-a/cell',
      }),
      adapterA.invoke({
        body: {amount: 50},
        headers: {'idempotency-key': 'cross-node-idem-1'},
        method: 'POST',
        url: 'http://node-a/cell',
      }),
    ]);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(runtimeA.componentInvocationCount, 1);
    assert.equal(runtimeB.componentInvocationCount, 0);

    // Sequential retry arriving at node-b runs locally on node-b and replays from durable journal.
    const r3 = await adapterB.invoke({
      body: {amount: 50},
      headers: {'idempotency-key': 'cross-node-idem-1'},
      method: 'POST',
      url: 'http://node-b/cell',
    });
    assert.equal(r3.status, 201);
    assert.equal(r3.body, r1.body);
    assert.equal(runtimeA.componentInvocationCount, 1);
    assert.equal(
      runtimeB.componentInvocationCount,
      0,
      'sequential retry on node-b must replay from durable wasm_operations without re-executing',
    );
    assert.deepEqual(routedNodes, [
      {ingress: 'node-a', target: 'node-a'},
      {ingress: 'node-b', target: 'node-b'},
    ]);
  } finally {
    await runtimeA.lifecycle.stop(runtimeA.replicaHandle).catch(() => {});
    await runtimeB.lifecycle.stop(runtimeB.replicaHandle).catch(() => {});
  }
});

test('W3: keyed ingress invokes _routeResolver.resolve once on attempt 1 and re-resolves on retry', async () => {
  const {cache, replicaIdByNode} = seedRequestClusterCache(['n1', 'n2']);
  const realResolver = new RequestBindingRouteResolver({systemTableCache: cache});
  let resolveCount = 0;
  const spyingResolver = {
    resolve(req) {
      resolveCount += 1;
      return realResolver.resolve(req);
    },
  };

  const adapter = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    localNodeIdProvider: () => 'n1',
    routeResolver: spyingResolver,
    serviceDispatcher: {
      async dispatch() {
        return okDelivery({ok: true});
      },
    },
  });
  let prepareCount = 0;
  const origPrepare = adapter._prepareAttemptContext.bind(adapter);
  adapter._prepareAttemptContext = (...args) => {
    prepareCount += 1;
    return origPrepare(...args);
  };

  const res = await adapter.invoke({
    body: {order: 1},
    headers: {'idempotency-key': 'dedup-key-1'},
    method: 'POST',
    url: 'http://n1/orders',
  });
  assert.equal(res.status, 200);
  assert.equal(resolveCount, 1, 'attempt 1 keyed request must resolve route exactly once');
  assert.equal(prepareCount, 1, 'attempt 1 keyed request must prepare context exactly once');

  // Retry after pre-execution TARGET_STALE re-prepares with excludeReplicaIds on attempt 2.
  resolveCount = 0;
  prepareCount = 0;
  const retryAdapter = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    localNodeIdProvider: () => 'n1',
    routeResolver: spyingResolver,
    serviceDispatcher: {
      async dispatch(envelope) {
        if (envelope.payload.route.replicaId === replicaIdByNode.get('n1')) {
          return {
            answer: {
              handlerProcessed: true,
              invocationOutcome: {
                classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                code: REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
                invoked: false,
                message: 'stale local replica',
              },
              processed: false,
            },
          };
        }
        return okDelivery({servedBy: 'n2'});
      },
    },
  });
  const retryOrigPrepare = retryAdapter._prepareAttemptContext.bind(retryAdapter);
  retryAdapter._prepareAttemptContext = (...args) => {
    prepareCount += 1;
    return retryOrigPrepare(...args);
  };

  const retryRes = await retryAdapter.invoke({
    body: {order: 2},
    headers: {'idempotency-key': 'dedup-key-retry'},
    method: 'POST',
    url: 'http://n1/orders',
  });
  assert.equal(retryRes.status, 200);
  assert.equal(JSON.parse(retryRes.body).servedBy, 'n2');
  assert.equal(resolveCount, 2, 'retry resolves once on attempt 1 and once on attempt 2');
  assert.equal(prepareCount, 2, 'retry re-prepares context for attempt 2 exclusion');
});

test('W4: receiver z1: execution-trace header uses fast deflate compatible with inflateRawSync and preserves bodyBytes', async () => {
  const {cache, deployment, replicaIdByNode, serviceId} = seedRequestClusterCache(['n1']);
  const resolver = new RequestBindingRouteResolver({systemTableCache: cache});
  const route = resolver.resolve({
    invocationId: 'trace-inv-1',
    method: 'POST',
    path: '/orders',
    preferredHostNodeId: 'n1',
    securityContext: SECURITY_CONTEXT,
    url: 'http://n1/orders',
  });
  const rawBinaryBody = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
  const sampleTrace = {
    branchTraces: [
      {
        bindingVersionId: deployment.bindingRow.binding_version_id,
        childInvocationId: 'trace-inv-1#call-1',
        clockDomain: 'node-local',
        clockUncertaintyNote: 'shared-clock-note',
        depth: 1,
        endedAtMs: 250,
        fanOutGroupId: 'fg-1',
        issuedAtMs: 100,
        lifecycleStates: ['queued', 'running', 'completed'],
        originCellWorld: 'request-cell',
        parentInvocationId: 'trace-inv-1',
        producerNodeId: 'n1',
        receiverNodeId: 'n2',
        receiverPartitionId: 'accounts-p1',
        receiverReplicaId: 'call-r1',
        runningAtMs: 120,
        selectedKeyDigest: '0123456789abcdef0123456789abcdef',
        slotIndex: 0,
        targetBindingName: 'evaluate-account',
        terminalState: 'completed',
      },
    ],
    fanOutGroups: [
      {
        branchCount: 3,
        completedAtMs: 250,
        fanOutGroupId: 'fg-1',
        maxConcurrentInFlight: 3,
        overlappingExecutionProven: true,
        startedAtMs: 110,
      },
    ],
    maxConcurrentObserved: 3,
    totalAllocatedCalls: 3,
  };
  const handler = {
    localReplicas: new Map([[replicaIdByNode.get('n1'), {
      entityId: serviceId,
      replicaHandle: {replicaId: replicaIdByNode.get('n1')},
      replicaId: replicaIdByNode.get('n1'),
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'n1',
    requestBindingRouteResolver: resolver,
    serviceRuntimeLifecycle: {
      async health() {
        return {status: HEALTH_STATUS.HEALTHY};
      },
      async invoke(_handle, invocation) {
        invocation.onExecutionTrace?.(sampleTrace);
        return {
          journaled: true,
          replayed: false,
          value: {
            body: rawBinaryBody.toString('utf8'),
            bodyBase64: rawBinaryBody.toString('base64'),
            headers: [['content-type', 'application/octet-stream']],
            status: 200,
          },
        };
      },
    },
  };

  const outcome = await handleRequestCellInvocation(handler, {
    metadata: {roles: ['application']},
    payload: {
      invocation: {
        deadlineMs: Date.now() + 30_000,
        id: 'trace-inv-1',
        intentDigest: 'intent-trace-1',
      },
      request: {
        body: null,
        headers: {},
        method: 'POST',
        path: '/orders',
        url: 'http://n1/orders',
      },
      route,
    },
    principal: SECURITY_CONTEXT.principal,
    tenantId: SECURITY_CONTEXT.tenantId,
  });

  assert.equal(outcome.processed, true);
  const traceEntry = outcome.componentResponse.headers.find(
    ([name]) => name === TRACE_HEADER_NAME,
  );
  assert.ok(traceEntry, 'trace header must be attached');
  assert.ok(traceEntry[1].startsWith('z1:'));
  const decoded = JSON.parse(
    inflateRawSync(Buffer.from(traceEntry[1].slice(3), 'base64')).toString('utf8'),
  );
  assert.equal(decoded.maxConcurrentObserved, 3);
  assert.equal(decoded.totalAllocatedCalls, 3);
  assert.equal(decoded.clockUncertaintyNote, 'shared-clock-note');
  assert.equal(decoded.branchTraces.length, 1);
  assert.equal(decoded.branchTraces[0].selectedKeyDigest, '0123456789abcdef');
  assert.equal(decoded.fanOutGroups[0].overlappingExecutionProven, true);
  assert.ok(Buffer.isBuffer(outcome.componentResponse.bodyBytes));
  assert.equal(Buffer.compare(outcome.componentResponse.bodyBytes, rawBinaryBody), 0);
});

test('W5: RequestCellHttpAdapter bounds keyed pin maps without evicting in-flight keys', async () => {
  const {cache} = seedRequestClusterCache(['n1']);
  const routeResolver = new RequestBindingRouteResolver({systemTableCache: cache});

  // Part A: Small explicit cap with an active in-flight key protected across 20 completions.
  let releaseInFlight;
  const inFlightGate = new Promise((resolve) => {
    releaseInFlight = resolve;
  });
  let notifyInFlightEntered;
  const inFlightEntered = new Promise((resolve) => {
    notifyInFlightEntered = resolve;
  });
  let inFlightDispatchCount = 0;
  const boundedAdapter = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    localNodeIdProvider: () => 'n1',
    maxKeyedPinEntries: 4,
    routeResolver,
    serviceDispatcher: {
      async dispatch(envelope) {
        if (envelope.payload.request.body?.hold === true) {
          inFlightDispatchCount += 1;
          notifyInFlightEntered();
          await inFlightGate;
          return okDelivery({held: true});
        }
        return okDelivery({seq: envelope.payload.request.body?.seq});
      },
    },
  });

  const inFlightPromise = boundedAdapter.invoke({
    body: {hold: true},
    headers: {'idempotency-key': 'k-inflight'},
    method: 'POST',
    url: 'http://n1/orders',
  });
  await inFlightEntered;

  for (let i = 0; i < 20; i += 1) {
    const res = await boundedAdapter.invoke({
      body: {seq: i},
      headers: {'idempotency-key': `k-done-${i}`},
      method: 'POST',
      url: 'http://n1/orders',
    });
    assert.equal(res.status, 200);
    assert.ok(boundedAdapter._pinnedRevisionsByKeyScope.size <= 4);
    assert.ok(boundedAdapter._primaryKeyScopeByTenantKey.size <= 4);
  }

  // In-flight key is still protected: a conflicting reuse is rejected and a matching waiter coalesces.
  await assert.rejects(
    () => boundedAdapter.invoke({
      body: {hold: false},
      headers: {'idempotency-key': 'k-inflight'},
      method: 'POST',
      url: 'http://n1/orders',
    }),
    (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_CONFLICT,
  );
  const coalescedPromise = boundedAdapter.invoke({
    body: {hold: true},
    headers: {'idempotency-key': 'k-inflight'},
    method: 'POST',
    url: 'http://n1/orders',
  });
  releaseInFlight();
  const [firstOut, secondOut] = await Promise.all([inFlightPromise, coalescedPromise]);
  assert.equal(firstOut.status, 200);
  assert.equal(secondOut.status, 200);
  assert.equal(inFlightDispatchCount, 1, 'in-flight key remained protected and coalesced');

  // Part B: Default 4096 bound holds under 4,300 distinct keys.
  const defaultAdapter = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    localNodeIdProvider: () => 'n1',
    routeResolver,
    serviceDispatcher: {
      async dispatch() {
        return okDelivery();
      },
    },
  });
  const totalKeys = DEFAULT_MAX_KEYED_PIN_ENTRIES + 204;
  for (let i = 0; i < totalKeys; i += 1) {
    const res = await defaultAdapter.invoke({
      body: {i},
      headers: {'idempotency-key': `bulk-${i}`},
      method: 'POST',
      url: 'http://n1/orders',
    });
    assert.equal(res.status, 200);
  }
  assert.equal(defaultAdapter._pinnedRevisionsByKeyScope.size, DEFAULT_MAX_KEYED_PIN_ENTRIES);
  assert.equal(defaultAdapter._primaryKeyScopeByTenantKey.size, DEFAULT_MAX_KEYED_PIN_ENTRIES);
});

test('W5b: secondary-scope in-flight retry preserves invocationId under pin-cap churn exceeding maxEntries', async () => {
  const {cache, deployment, replicaIdByNode} = seedRequestClusterCache(['n1', 'n2']);
  const routeResolver = new RequestBindingRouteResolver({systemTableCache: cache});
  const bindingId = deployment.bindingRow.binding_id;
  const principalOne = Object.freeze({
    principal: 'principal-1',
    roles: Object.freeze(['application']),
    tenantId: TENANT_ID,
  });
  const principalTwo = Object.freeze({
    principal: 'principal-2',
    roles: Object.freeze(['application']),
    tenantId: TENANT_ID,
  });

  // Part A: Secondary scope (principal-2) in-flight retry after OVERLOADED during 20x churn.
  const sharedKey = 'shared-secondary-key';
  const baseSharedId = createInvocationIdentity(TENANT_ID, sharedKey);
  const expectedP2SharedId = createInvocationIdentity(
    TENANT_ID,
    sharedKey,
    {bindingId, principal: principalTwo.principal},
  );
  assert.notEqual(expectedP2SharedId, baseSharedId);

  let releaseP2Attempt1;
  const p2Attempt1Gate = new Promise((resolve) => {
    releaseP2Attempt1 = resolve;
  });
  let notifyP2Attempt1Entered;
  const p2Attempt1Entered = new Promise((resolve) => {
    notifyP2Attempt1Entered = resolve;
  });
  const p2Attempts = [];
  const adapter = new RequestCellHttpAdapter({
    authenticateRequest: async (req) => req.securityContext,
    localNodeIdProvider: () => 'n1',
    maxKeyedPinEntries: 4,
    routeResolver,
    serviceDispatcher: {
      async dispatch(envelope) {
        if (envelope.payload.request.body?.secondaryProbe === true) {
          const {nodeId, replicaId} = envelope.payload.route;
          p2Attempts.push({
            invocationId: envelope.payload.invocation.id,
            nodeId,
            replicaId,
          });
          if (replicaId === replicaIdByNode.get('n1')) {
            notifyP2Attempt1Entered();
            await p2Attempt1Gate;
            return {
              answer: {
                handlerProcessed: true,
                invocationOutcome: {
                  classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                  code: REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
                  invoked: false,
                  message: 'local OVERLOADED',
                },
                processed: false,
              },
            };
          }
          return okDelivery({attempt: 2, nodeId});
        }
        return okDelivery({ok: true});
      },
    },
  });

  const p1Res = await adapter.invoke({
    body: {owner: 'p1'},
    headers: {'idempotency-key': sharedKey},
    method: 'POST',
    securityContext: principalOne,
    url: 'http://n1/orders',
  });
  assert.equal(p1Res.status, 200);

  const p2Promise = adapter.invoke({
    body: {secondaryProbe: true},
    headers: {'idempotency-key': sharedKey},
    method: 'POST',
    securityContext: principalTwo,
    url: 'http://n1/orders',
  });
  await p2Attempt1Entered;
  assert.equal(p2Attempts.length, 1);
  assert.equal(p2Attempts[0].invocationId, expectedP2SharedId);

  const sharedTenantKey = `${TENANT_ID}:${sharedKey}`;
  for (let i = 0; i < 20; i += 1) {
    const churnRes = await adapter.invoke({
      body: {churn: i},
      headers: {'idempotency-key': `churn-${i}`},
      method: 'POST',
      securityContext: principalOne,
      url: 'http://n1/orders',
    });
    assert.equal(churnRes.status, 200);
    assert.ok(adapter._pinnedRevisionsByKeyScope.size <= 4);
    assert.ok(adapter._primaryKeyScopeByTenantKey.size <= 4);
    assert.equal(
      adapter._primaryKeyScopeByTenantKey.has(sharedTenantKey),
      true,
      'primary tenantKey must stay protected while secondary scope is in flight',
    );
  }

  releaseP2Attempt1();
  const p2Res = await p2Promise;
  assert.equal(p2Res.status, 200);
  assert.equal(p2Attempts.length, 2);
  assert.equal(p2Attempts[0].nodeId, 'n1');
  assert.equal(p2Attempts[1].nodeId, 'n2');
  assert.equal(
    p2Attempts[1].invocationId,
    expectedP2SharedId,
    'attempt 2 retry must preserve exact secondary-scope invocationId without drift',
  );
  assert.notEqual(p2Attempts[1].invocationId, baseSharedId);

  // Once secondary scope settles, subsequent churn cleanly evicts sharedTenantKey (R13).
  for (let i = 0; i < 5; i += 1) {
    const postRes = await adapter.invoke({
      body: {postChurn: i},
      headers: {'idempotency-key': `post-churn-${i}`},
      method: 'POST',
      securityContext: principalOne,
      url: 'http://n1/orders',
    });
    assert.equal(postRes.status, 200);
  }
  assert.equal(adapter._primaryKeyScopeByTenantKey.has(sharedTenantKey), false);

  // Part B: Existing pin in _pinnedRevisionsByKeyScope preserves secondary invocationId
  // even after _primaryKeyScopeByTenantKey evicts the older tenantKey.
  const dispatchedIds = [];
  const replayAdapter = new RequestCellHttpAdapter({
    authenticateRequest: async (req) => req.securityContext,
    localNodeIdProvider: () => 'n1',
    maxKeyedPinEntries: 4,
    routeResolver,
    serviceDispatcher: {
      async dispatch(envelope) {
        dispatchedIds.push(envelope.payload.invocation.id);
        return okDelivery({ok: true});
      },
    },
  });
  const seqKey = 'seq-secondary-key';
  const expectedP2SeqId = createInvocationIdentity(
    TENANT_ID,
    seqKey,
    {bindingId, principal: principalTwo.principal},
  );
  const invokeAs = (ctx, key, body) => replayAdapter.invoke({
    body,
    headers: {'idempotency-key': key},
    method: 'POST',
    securityContext: ctx,
    url: 'http://n1/orders',
  });
  await invokeAs(principalOne, seqKey, {step: 'p1'});
  await invokeAs(principalOne, 'fill-1', {step: 'fill-1'});
  await invokeAs(principalOne, 'fill-2', {step: 'fill-2'});
  await invokeAs(principalTwo, seqKey, {step: 'p2'});
  await invokeAs(principalOne, 'fill-3', {step: 'fill-3'});
  await invokeAs(principalOne, 'fill-4', {step: 'fill-4'});

  const p2SeqKeyScope = `${TENANT_ID}:${principalTwo.principal}:${bindingId}:${seqKey}`;
  assert.equal(
    replayAdapter._primaryKeyScopeByTenantKey.has(`${TENANT_ID}:${seqKey}`),
    false,
    'primary tenantKey should have been evicted after fill-4',
  );
  assert.equal(
    replayAdapter._pinnedRevisionsByKeyScope.has(p2SeqKeyScope),
    true,
    'secondary scope pin should still be retained in _pinnedRevisionsByKeyScope',
  );
  dispatchedIds.length = 0;
  const replayRes = await invokeAs(principalTwo, seqKey, {step: 'p2'});
  assert.equal(replayRes.status, 200);
  assert.deepEqual(
    dispatchedIds,
    [expectedP2SeqId],
    'replay must reuse existingPin.invocationId rather than drifting to primary baseId',
  );
  assert.equal(
    replayAdapter._primaryKeyScopeByTenantKey.has(`${TENANT_ID}:${seqKey}`),
    false,
    'reusing secondary existingPin must not claim primary tenantKey slot',
  );
});

test('W6: version-keyed binding route projection reuses steady snapshots and invalidates immediately on any cache mutation', () => {
  const {cache, deployment, replicaIdByNode, serviceId} = seedRequestClusterCache(['n1', 'n2']);
  const readOnlyCache = createReadOnlyCache(cache);
  let bindingsGetAllCalls = 0;
  let servicesGetAllCalls = 0;
  const origGetAll = readOnlyCache.getAll.bind(readOnlyCache);
  readOnlyCache.getAll = (tableName) => {
    if (tableName === SYSTEM_TABLE_NAME.SERVICE_BINDINGS) bindingsGetAllCalls += 1;
    if (tableName === SYSTEM_TABLE_NAME.SERVICES) servicesGetAllCalls += 1;
    return origGetAll(tableName);
  };

  const resolver = new RequestBindingRouteResolver({systemTableCache: readOnlyCache});
  const request = {
    invocationId: 'proj-inv-1',
    method: 'POST',
    path: '/orders',
    preferredHostNodeId: 'n1',
    securityContext: SECURITY_CONTEXT,
    url: 'http://n1/orders',
  };

  const firstRoute = resolver.resolve(request);
  assert.equal(firstRoute.nodeId, 'n1');
  for (let i = 0; i < 10; i += 1) {
    const r = resolver.resolve({...request, invocationId: `proj-inv-${i}`});
    assert.equal(r.replicaId, firstRoute.replicaId);
    const asserted = resolver.assertSelectedRoute(request, firstRoute);
    assert.equal(asserted.replicaId, firstRoute.replicaId);
  }
  assert.equal(
    bindingsGetAllCalls,
    1,
    'steady-state SERVICE_BINDINGS scan must execute once across repeated resolves/assertions',
  );
  assert.equal(
    servicesGetAllCalls,
    1,
    'steady-state SERVICES scan must execute once across repeated resolves/assertions',
  );

  // Negative control 1: SERVICES mutation (n1 replica transitions to REMOVING) invalidates immediately.
  cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, CDC_OPERATION.UPDATE, {
    ...createRuntimeReplicaRow(serviceId, replicaIdByNode.get('n1'), 'n1'),
    status: ReplicaStatus.REMOVING,
    updated_at: Date.now() + 1000,
  });
  assert.throws(
    () => resolver.assertSelectedRoute(request, firstRoute),
    (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
    'assertSelectedRoute must immediately throw TARGET_STALE after SERVICES mutation',
  );
  assert.throws(
    () => assertCurrentRequestCellTarget(
      {
        localReplicas: new Map([[replicaIdByNode.get('n1'), {
          entityId: serviceId,
          replicaHandle: {},
          status: ReplicaStatus.ACTIVE,
        }]]),
        nodeId: 'n1',
        requestBindingRouteResolver: resolver,
      },
      request,
      firstRoute,
      {deadlineMs: Date.now() + 30_000, id: 'proj-inv-1'},
    ),
    (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
    'assertCurrentRequestCellTarget must refuse TARGET_STALE immediately on SERVICES change',
  );
  const nextRoute = resolver.resolve(request);
  assert.equal(nextRoute.nodeId, 'n2', 'new resolve routes cleanly to remaining ready replica n2');

  // Negative control 2: SERVICE_DEFINITIONS mutation (deactivated) invalidates immediately.
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPDATE,
    {
      ...deployment.definition,
      status: 'inactive',
      updated_at: Date.now() + 2000,
    },
  );
  assert.throws(
    () => resolver.resolve(request),
    (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    'deactivating definition must immediately surface ROUTE_UNAVAILABLE',
  );

  // Restore definition and test SERVICE_BINDINGS tenant isolation + deletion invalidation.
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPDATE,
    {
      ...deployment.definition,
      status: 'active',
      updated_at: Date.now() + 3000,
    },
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.UPSERT,
    {
      binding_version_id: `binding-version-${'f'.repeat(64)}`,
      declaration_json: '{corrupt-json',
      source_kind: 'request',
      tenant_id: OTHER_TENANT_ID,
    },
  );
  assert.equal(
    resolver.resolve(request).nodeId,
    'n2',
    'corrupt binding in another tenant must never break healthy tenant routing',
  );
  assert.throws(
    () => resolver.resolve({
      ...request,
      securityContext: OTHER_SECURITY_CONTEXT,
    }),
    (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    'corrupt binding in target tenant must still throw ROUTE_UNAVAILABLE',
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.DELETE,
    {
      ...deployment.bindingRow,
      updated_at: Date.now() + 4000,
    },
  );
  assert.throws(
    () => resolver.resolve(request),
    (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
    'deleting binding row must immediately surface ROUTE_NOT_FOUND',
  );

  // Negative control 3: stub cache without getTableMutationVersion never serves stale snapshots.
  const stubTables = new Map([
    [SYSTEM_TABLE_NAME.SERVICE_BINDINGS, [deployment.bindingRow]],
    [SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, [deployment.definition]],
    [SYSTEM_TABLE_NAME.SERVICES, [
      createRuntimeReplicaRow(serviceId, replicaIdByNode.get('n1'), 'n1'),
    ]],
  ]);
  const stubCache = {
    get: (tbl, key) => (stubTables.get(tbl) || []).find(
      (r) => (r.service_id || r.binding_version_id) === key,
    ) || null,
    getAll: (tbl) => stubTables.get(tbl) || [],
  };
  const stubResolver = new RequestBindingRouteResolver({systemTableCache: stubCache});
  assert.equal(stubResolver.resolve(request).nodeId, 'n1');
  stubTables.set(SYSTEM_TABLE_NAME.SERVICES, [
    createRuntimeReplicaRow(serviceId, replicaIdByNode.get('n2'), 'n2'),
  ]);
  assert.equal(
    stubResolver.resolve(request).nodeId,
    'n2',
    'stub cache without getTableMutationVersion must observe in-place mutations immediately',
  );
});

test('W6b: unknown-tenant negative lookups stay bounded in byBucket (R13) and corrupt buckets set explicit corrupt flag (R07)', () => {
  const {cache, serviceId} = seedRequestClusterCache(['n1']);
  const projectionCache = new BindingRouteProjectionCache();

  // Unknown-tenant lookups on a cold cache must never insert into byBucket.
  for (let i = 0; i < 200; i += 1) {
    const emptyBucket = projectionCache.lookupTenantBindings(
      cache,
      'request',
      `unknown-cold-${i}`,
    );
    assert.equal(emptyBucket.corrupt, false);
    assert.equal(emptyBucket.corruptCause, null);
    assert.equal(emptyBucket.bindings.length, 0);
  }
  const coldState = projectionCache._bindingsByCache.get(cache);
  assert.equal(coldState.rawRowsByBucket.size, 1);
  assert.equal(
    coldState.byBucket.size,
    0,
    'unknown-tenant negative lookups must not grow byBucket',
  );

  // Known tenant populates exactly one bucket; further unknown lookups leave size at 1.
  const knownBucket = projectionCache.lookupTenantBindings(
    cache,
    'request',
    TENANT_ID,
  );
  assert.equal(knownBucket.corrupt, false);
  assert.equal(knownBucket.corruptCause, null);
  assert.equal(knownBucket.bindings.length, 1);
  assert.equal(coldState.byBucket.size, 1);

  const resolver = new RequestBindingRouteResolver({systemTableCache: cache});
  assert.equal(
    resolver.resolve({
      invocationId: 'bound-known-1',
      method: 'POST',
      path: '/orders',
      securityContext: SECURITY_CONTEXT,
      url: 'http://n1/orders',
    }).nodeId,
    'n1',
  );
  for (let i = 0; i < 300; i += 1) {
    assert.throws(
      () => resolver.resolve({
        invocationId: `bound-unknown-${i}`,
        method: 'POST',
        path: '/orders',
        securityContext: {
          principal: 'unknown-user',
          roles: ['application'],
          tenantId: `unknown-tenant-${i}`,
        },
        url: 'http://n1/orders',
      }),
      (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
    );
  }
  const resolverState = resolver._projectionCache._bindingsByCache.get(cache);
  assert.equal(resolverState.rawRowsByBucket.size, 1);
  assert.equal(
    resolverState.byBucket.size,
    1,
    'resolver byBucket.size must never exceed rawRowsByBucket.size under unknown tenants',
  );

  // Unknown serviceId lookups also never grow ready-actuals byServiceId.
  for (let i = 0; i < 100; i += 1) {
    const emptyActuals = projectionCache.lookupReadyRuntimeActuals(
      cache,
      `unknown-service-${i}`,
      (actual, targetServiceId) => actual.definition_id === targetServiceId,
    );
    assert.equal(emptyActuals.length, 0);
  }
  assert.equal(projectionCache._readyActualsByCache.get(cache).byServiceId.size, 0);
  const foundActuals = projectionCache.lookupReadyRuntimeActuals(
    cache,
    serviceId,
    (actual, targetServiceId) => actual.definition_id === targetServiceId,
  );
  assert.equal(foundActuals.length, 1);
  assert.equal(projectionCache._readyActualsByCache.get(cache).byServiceId.size, 1);

  // Corrupt binding surfaces explicit boolean corrupt=true (R07).
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.UPSERT,
    {
      binding_version_id: `binding-version-${'e'.repeat(64)}`,
      declaration_json: '{bad-json',
      source_kind: 'request',
      tenant_id: OTHER_TENANT_ID,
    },
  );
  const corruptBucket = projectionCache.lookupTenantBindings(
    cache,
    'request',
    OTHER_TENANT_ID,
  );
  assert.equal(corruptBucket.corrupt, true);
  assert.notEqual(corruptBucket.corruptCause, null);
  assert.equal(corruptBucket.bindings.length, 0);
});

test('W6c: BindingRouteProjectionCache uses WeakMap keyed by cache identity and invalidates lookupDefinitionMatch on SERVICE_BINDINGS and SERVICE_DEFINITIONS bumps', () => {
  const projectionCache = new BindingRouteProjectionCache();
  assert.ok(projectionCache._bindingsByCache instanceof WeakMap);
  assert.ok(projectionCache._definitionMatchByCache instanceof WeakMap);
  assert.ok(projectionCache._readyActualsByCache instanceof WeakMap);
  assert.equal(projectionCache._bindingsState, undefined);
  assert.equal(projectionCache._definitionMatchState, undefined);
  assert.equal(projectionCache._readyActualsState, undefined);

  // Cache-identity isolation across two distinct SystemTableCache instances.
  const {cache: cacheA, deployment: deploymentA} = seedRequestClusterCache(['n1']);
  const {cache: cacheB} = seedRequestClusterCache(['n2'], {digit: 'b'});
  let getAllCountA = 0;
  let getAllCountB = 0;
  const origGetAllA = cacheA.getAll.bind(cacheA);
  const origGetAllB = cacheB.getAll.bind(cacheB);
  cacheA.getAll = (tbl) => {
    if (tbl === SYSTEM_TABLE_NAME.SERVICE_BINDINGS) getAllCountA += 1;
    return origGetAllA(tbl);
  };
  cacheB.getAll = (tbl) => {
    if (tbl === SYSTEM_TABLE_NAME.SERVICE_BINDINGS) getAllCountB += 1;
    return origGetAllB(tbl);
  };

  const bucketA1 = projectionCache.lookupTenantBindings(cacheA, 'request', TENANT_ID);
  const bucketB1 = projectionCache.lookupTenantBindings(cacheB, 'request', TENANT_ID);
  const bucketA2 = projectionCache.lookupTenantBindings(cacheA, 'request', TENANT_ID);
  const bucketB2 = projectionCache.lookupTenantBindings(cacheB, 'request', TENANT_ID);
  assert.equal(bucketA1, bucketA2);
  assert.equal(bucketB1, bucketB2);
  assert.equal(getAllCountA, 1);
  assert.equal(getAllCountB, 1);
  assert.equal(projectionCache._bindingsByCache.has(cacheA), true);
  assert.equal(projectionCache._bindingsByCache.has(cacheB), true);

  // lookupDefinitionMatch invalidates on SERVICE_BINDINGS bumps as well as SERVICE_DEFINITIONS.
  const candidate = bucketA1.bindings[0];
  let evalCount = 0;
  const evaluateMatch = (_c, cand, kind) => {
    evalCount += 1;
    return Object.freeze({
      bindingVersionId: cand.bindingVersionId,
      evalCount,
      sourceKind: kind,
    });
  };

  const match1 = projectionCache.lookupDefinitionMatch(
    cacheA, candidate, 'request', evaluateMatch,
  );
  const match2 = projectionCache.lookupDefinitionMatch(
    cacheA, candidate, 'request', evaluateMatch,
  );
  assert.equal(match1, match2);
  assert.equal(evalCount, 1);
  const defState1 = projectionCache._definitionMatchByCache.get(cacheA);
  assert.equal(
    defState1.vBindings,
    cacheA.getTableMutationVersion(SYSTEM_TABLE_NAME.SERVICE_BINDINGS),
  );
  assert.equal(
    defState1.vDefs,
    cacheA.getTableMutationVersion(SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS),
  );

  // Bump ONLY SERVICE_BINDINGS (SERVICE_DEFINITIONS version unchanged): must invalidate byKey.
  const otherDeployment = buildBindingDeployment({
    artifactDigest: `sha256:${'c'.repeat(64)}`,
    kind: 'request',
    name: 'other-request-w4',
    packageId: `service-package-${'c'.repeat(64)}`,
    path: '/other',
    securityContext: OTHER_SECURITY_CONTEXT,
  });
  cacheA.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.UPSERT,
    otherDeployment.bindingRow,
  );
  assert.equal(
    cacheA.getTableMutationVersion(SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS),
    defState1.vDefs,
    'SERVICE_DEFINITIONS version must remain unchanged for this negative control',
  );
  const match3 = projectionCache.lookupDefinitionMatch(
    cacheA, candidate, 'request', evaluateMatch,
  );
  assert.equal(
    evalCount,
    2,
    'lookupDefinitionMatch must invalidate immediately when SERVICE_BINDINGS version bumps',
  );
  assert.notEqual(match3, match1);
  const defState2 = projectionCache._definitionMatchByCache.get(cacheA);
  assert.notEqual(defState2, defState1);
  assert.equal(
    defState2.vBindings,
    cacheA.getTableMutationVersion(SYSTEM_TABLE_NAME.SERVICE_BINDINGS),
  );

  // Bump ONLY SERVICE_DEFINITIONS: must also invalidate byKey.
  cacheA.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPDATE,
    {
      ...deploymentA.definition,
      updated_at: Date.now() + 5000,
    },
  );
  const match4 = projectionCache.lookupDefinitionMatch(
    cacheA, candidate, 'request', evaluateMatch,
  );
  assert.equal(
    evalCount,
    3,
    'lookupDefinitionMatch must invalidate immediately when SERVICE_DEFINITIONS version bumps',
  );
  assert.notEqual(match4, match3);
  assert.notEqual(projectionCache._definitionMatchByCache.get(cacheA), defState2);

  // Partial-version cache (missing SERVICE_BINDINGS version) bypasses memoization completely.
  const partialVersionCache = {
    getTableMutationVersion(tableName) {
      return tableName === SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS ? 7 : undefined;
    },
  };
  projectionCache.lookupDefinitionMatch(
    partialVersionCache, candidate, 'request', evaluateMatch,
  );
  projectionCache.lookupDefinitionMatch(
    partialVersionCache, candidate, 'request', evaluateMatch,
  );
  assert.equal(
    evalCount,
    5,
    'missing either SERVICE_BINDINGS or SERVICE_DEFINITIONS version must bypass memoization',
  );
});

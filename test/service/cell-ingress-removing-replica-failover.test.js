/**
 * Core regression witness for Fix 5 (non-host-pinned ingress failover):
 *   1. RequestCellHttpAdapter (unkeyed AND keyed with Idempotency-Key) with 2
 *      cached ACTIVE replicas where the first hashed replica is locally
 *      REMOVING (TARGET_STALE, invoked=false): Attempt 2 excludes replica 1
 *      and succeeds on replica 2 immediately.
 *   2. RequestCellHttpAdapter with 1 cached ACTIVE replica locally REMOVING
 *      recovers via bounded backoff when CDC delivers the replacement replica.
 *   3. CallCellInvoker._executeReducePhase with 2 cached ACTIVE replicas
 *      (including when localNodeId prefers the REMOVING replica) releases the
 *      unused reduce lease on replica 1, excludes replica 1, acquires the
 *      reduce lease on replica 2, and succeeds immediately on replica 2.
 *   4. Executed (invoked=true) failures never fail over on either surface.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {CDC_OPERATION} from '../../src/constants/index.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  buildBindingDeployment,
  createRuntimeReplicaRow as createReplicaRow,
} from './call-binding-fixture-helper.js';
import {CallBindingRouteResolver} from
  '../../src/service/call-binding-route-resolver.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CallCellStatementAdapter,
} from '../../src/service/call-cell-statement-adapter.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
} from '../../src/service/call-cell-routing-contract.js';
import {RequestBindingRouteResolver} from
  '../../src/service/request-binding-route-resolver.js';
import {RequestCellHttpAdapter} from
  '../../src/service/request-cell-http-adapter.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
} from '../../src/service/request-cell-routing-contract.js';

const TENANT_ID = 'tenant-failover';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});

function buildDeployment({kind, name, path, statement}) {
  return buildBindingDeployment({
    artifactDigest: `sha256:${(kind === 'request' ? 'e' : 'f').repeat(64)}`,
    kind,
    name,
    packageId: `service-package-${(kind === 'request' ? '1' : '2').repeat(64)}`,
    path,
    securityContext: SECURITY_CONTEXT,
    statement,
  });
}

function createReduceTestInvoker(
  routeResolver, reduceCoordinator, statementAdapter, options = {},
) {
  return new CallCellInvoker({
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({shards: [{partitionId: 'orders-p1'}], tableName: 'orders'}),
    },
    batchRowBound: 64,
    emitBudget: 8,
    localNodeId: 'node-1',
    nestedCallBudget: 4,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: 'node-2',
        partitionId,
        partitionState: 'NORMAL',
        partitionVersion: 1,
      }),
    },
    reduceCoordinator,
    routeResolver,
    statementAdapter,
    ...options,
  });
}

function createTrackingReduceCoordinator({onReduceAcquire} = {}) {
  const leaseEvents = [];
  const activeLeaseBySlot = new Map();
  const hasActiveReduceLease = () =>
    [...activeLeaseBySlot.keys()].some((key) => key.endsWith(':2'));
  return {
    activeLeaseBySlot,
    coordinator: {
      acquireReduceLease: async (invId, replicaId, slotId) => {
        const key = `${invId}:${slotId}`;
        const holder = activeLeaseBySlot.get(key);
        if (holder && holder !== replicaId) {
          throw new Error(`reduce slot ${slotId} already held by ${holder}`);
        }
        activeLeaseBySlot.set(key, replicaId);
        leaseEvents.push({action: 'acquire', replicaId, slotId});
        if (slotId === 2 && onReduceAcquire) {
          onReduceAcquire({invId, replicaId, slotId});
        }
        return {replica_id: replicaId, slot_id: slotId};
      },
      publishFinalSnapshot: async () => {},
      publishPartial: async () => {},
      releaseReduceLease: async (invId, replicaId, slotId) => {
        const key = `${invId}:${slotId}`;
        if (activeLeaseBySlot.get(key) === replicaId) {
          activeLeaseBySlot.delete(key);
        }
        leaseEvents.push({action: 'release', replicaId, slotId});
      },
      resolveCompletePartialSet: async () => ({
        partials: [['orders', 42]],
        witness: {slots: [1]},
      }),
      seedInvocation: async () => {},
    },
    hasActiveReduceLease,
    leaseEvents,
  };
}

function createReduceFailureAdapter(routeResolver, buildReduceOutcome, attempts) {
  return new CallCellStatementAdapter({
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        const {exportName} = envelope.payload.invocation;
        const {replicaId} = envelope.payload.route;
        if (exportName !== 'reduce') {
          return {
            answer: {
              componentResult: '{"ok":true}',
              handlerProcessed: true,
              partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}orders`, partial: '42'}],
              processed: true,
              replicaId,
            },
          };
        }
        attempts.push(replicaId);
        return {
          answer: {
            handlerProcessed: true,
            invocationOutcome: buildReduceOutcome(replicaId),
            partials: [],
            processed: false,
          },
        };
      },
    },
  });
}

function seedCacheWithReplicas(deployment, replicas) {
  const cache = new SystemTableCache();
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
  for (const [replicaId, nodeId] of replicas) {
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      createReplicaRow(deployment.definition.service_id, replicaId, nodeId),
    );
  }
  return cache;
}

test('RequestCellHttpAdapter excludes REMOVING replica on Attempt 2 and ' +
  'succeeds immediately on healthy replica 2 for both unkeyed and keyed requests', async () => {
  const deployment = buildDeployment({
    kind: 'request',
    name: 'orders-http',
    path: '/orders',
  });
  const serviceId = deployment.definition.service_id;
  const r1 = `${serviceId}-r1`;
  const r2 = `${serviceId}-r2`;
  const cache = seedCacheWithReplicas(deployment, [
    [r1, 'node-1'],
    [r2, 'node-2'],
  ]);
  const routeResolver = new RequestBindingRouteResolver({systemTableCache: cache});

  for (const mode of ['unkeyed', 'keyed']) {
    const attemptedReplicas = [];
    let removingReplicaId = null;
    const adapter = new RequestCellHttpAdapter({
      authenticateRequest: async () => SECURITY_CONTEXT,
      routeResolver,
      serviceDispatcher: {
        dispatch: async (envelope) => {
          const replicaId = envelope.payload.route.replicaId;
          attemptedReplicas.push(replicaId);
          // Mark whichever replica Attempt 1 picks as locally REMOVING.
          if (removingReplicaId === null) {
            removingReplicaId = replicaId;
          }
          if (replicaId === removingReplicaId) {
            return {
              answer: {
                handlerProcessed: true,
                invocationOutcome: {
                  classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                  code: REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
                  invoked: false,
                  message: 'Request Cell actual is not active in the local runtime owner',
                },
                processed: false,
              },
            };
          }
          return {
            answer: {
              componentResponse: {
                body: JSON.stringify({mode, servedBy: replicaId}),
                headers: [['content-type', 'application/json']],
                status: 200,
              },
              handlerProcessed: true,
              invocationOutcome: {code: null, invoked: true},
              processed: true,
            },
          };
        },
      },
    });

    const response = await adapter.invoke({
      body: {item: 'sku-1'},
      headers: mode === 'keyed' ? {'idempotency-key': 'idem-failover-1'} : {},
      method: 'POST',
      url: 'http://localhost/orders',
    });

    assert.equal(response.status, 200, `${mode}: succeeds on healthy replica 2`);
    assert.equal(attemptedReplicas.length, 2, `${mode}: exactly 2 attempts`);
    assert.notEqual(
      attemptedReplicas[0],
      attemptedReplicas[1],
      `${mode}: Attempt 2 excludes the REMOVING replica picked on Attempt 1`,
    );
    const body = JSON.parse(response.body);
    assert.equal(body.servedBy, attemptedReplicas[1]);
  }

  // Executed (invoked=true) TARGET_STALE never fails over to replica 2.
  let invokedAttempts = 0;
  const noRetryAdapter = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    routeResolver,
    serviceDispatcher: {
      dispatch: async () => {
        invokedAttempts += 1;
        return {
          answer: {
            handlerProcessed: true,
            invocationOutcome: {
              classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              code: REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
              invoked: true,
              message: 'failed after invoke started',
            },
            processed: false,
          },
        };
      },
    },
  });
  await assert.rejects(
    () => noRetryAdapter.invoke({
      body: {item: 'sku-2'},
      headers: {},
      method: 'POST',
      url: 'http://localhost/orders',
    }),
    (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE && err.invoked === true,
  );
  assert.equal(invokedAttempts, 1, 'invoked=true never retries on replica 2');
});

test('RequestCellHttpAdapter backs off cleanly when all cached replicas are ' +
  'excluded and succeeds once CDC delivers a fresh replica', async () => {
  const deployment = buildDeployment({
    kind: 'request',
    name: 'orders-single',
    path: '/orders-single',
  });
  const serviceId = deployment.definition.service_id;
  const r1 = `${serviceId}-r1`;
  const r2 = `${serviceId}-r2`;
  const cache = seedCacheWithReplicas(deployment, [[r1, 'node-1']]);
  const routeResolver = new RequestBindingRouteResolver({systemTableCache: cache});
  const attemptedReplicas = [];

  const adapter = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    exhaustedRetryDelayMs: 40,
    maxAttempts: 3,
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        const replicaId = envelope.payload.route.replicaId;
        attemptedReplicas.push(replicaId);
        if (replicaId === r1) {
          setTimeout(() => {
            cache.applySystemTableChange(
              SYSTEM_TABLE_NAME.SERVICES,
              CDC_OPERATION.UPSERT,
              createReplicaRow(serviceId, r1, 'node-1', ReplicaStatus.REMOVING),
            );
            cache.applySystemTableChange(
              SYSTEM_TABLE_NAME.SERVICES,
              CDC_OPERATION.UPSERT,
              createReplicaRow(serviceId, r2, 'node-2', ReplicaStatus.ACTIVE),
            );
          }, 15);
          return {
            answer: {
              handlerProcessed: true,
              invocationOutcome: {
                classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                code: REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
                invoked: false,
                message: 'Request Cell actual is not active in the local runtime owner',
              },
              processed: false,
            },
          };
        }
        return {
          answer: {
            componentResponse: {
              body: JSON.stringify({servedBy: replicaId}),
              headers: [['content-type', 'application/json']],
              status: 200,
            },
            handlerProcessed: true,
            invocationOutcome: {code: null, invoked: true},
            processed: true,
          },
        };
      },
    },
  });

  const response = await adapter.invoke({
    body: {item: 'sku-3'},
    headers: {},
    method: 'POST',
    url: 'http://localhost/orders-single',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(attemptedReplicas, [r1, r2]);
});

test('CallCellInvoker._executeReducePhase releases unused reduce lease on ' +
  'REMOVING replica 1, excludes replica 1, acquires lease on replica 2, and ' +
  'succeeds immediately on replica 2', async () => {
  const deployment = buildDeployment({
    kind: 'call',
    name: 'aggregate-orders',
    statement: 'SELECT id, amount FROM orders',
  });
  const serviceId = deployment.definition.service_id;
  const r1 = `${serviceId}-r1`;
  const r2 = `${serviceId}-r2`;
  const cache = seedCacheWithReplicas(deployment, [
    [r1, 'node-1'],
    [r2, 'node-2'],
  ]);
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});
  const reduceAttempts = [];
  const leaseEvents = [];
  const activeLeaseBySlot = new Map();

  const reduceCoordinator = {
    acquireReduceLease: async (invId, replicaId, slotId) => {
      const key = `${invId}:${slotId}`;
      const holder = activeLeaseBySlot.get(key);
      if (holder && holder !== replicaId) {
        throw new Error(`reduce slot ${slotId} already held by ${holder}`);
      }
      activeLeaseBySlot.set(key, replicaId);
      leaseEvents.push({action: 'acquire', replicaId, slotId});
      return {replica_id: replicaId, slot_id: slotId};
    },
    publishFinalSnapshot: async () => {},
    publishPartial: async () => {},
    releaseReduceLease: async (invId, replicaId, slotId) => {
      const key = `${invId}:${slotId}`;
      if (activeLeaseBySlot.get(key) === replicaId) {
        activeLeaseBySlot.delete(key);
      }
      leaseEvents.push({action: 'release', replicaId, slotId});
    },
    resolveCompletePartialSet: async () => ({
      partials: [['orders', 42]],
      witness: {slots: [1]},
    }),
    seedInvocation: async () => {},
  };

  const statementAdapter = new CallCellStatementAdapter({
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        const {exportName} = envelope.payload.invocation;
        const {replicaId} = envelope.payload.route;
        if (exportName !== 'reduce') {
          return {
            answer: {
              componentResult: '{"ok":true}',
              handlerProcessed: true,
              partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}orders`, partial: '42'}],
              processed: true,
              replicaId,
            },
          };
        }
        reduceAttempts.push(replicaId);
        // Replica 1 (on local preferred node-1) is locally REMOVING.
        if (replicaId === r1) {
          return {
            answer: {
              handlerProcessed: true,
              invocationOutcome: {
                classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
                invoked: false,
                message: 'Call Cell actual is not active in the local runtime owner',
                staleKind: CALL_CELL_STALE_KIND.REPLICA,
              },
              partials: [],
              processed: false,
            },
          };
        }
        return {
          answer: {
            componentResult: JSON.stringify({reducedBy: replicaId, sum: 42}),
            handlerProcessed: true,
            partials: [],
            processed: true,
            replicaId,
          },
        };
      },
    },
  });

  const invoker = createReduceTestInvoker(
    routeResolver, reduceCoordinator, statementAdapter,
  );

  const result = await invoker.invoke({
    argumentsJson: '{}',
    name: 'aggregate-orders',
    securityContext: SECURITY_CONTEXT,
  });

  assert.deepEqual(JSON.parse(result), {reducedBy: r2, sum: 42});
  assert.deepEqual(
    reduceAttempts,
    [r1, r2],
    'reduce Attempt 1 hit preferred REMOVING r1; Attempt 2 excluded r1 and succeeded on r2',
  );
  const reduceLeaseEvents = leaseEvents.filter((event) => event.slotId === 2);
  assert.deepEqual(
    reduceLeaseEvents,
    [
      {action: 'acquire', replicaId: r1, slotId: 2},
      {action: 'release', replicaId: r1, slotId: 2},
      {action: 'acquire', replicaId: r2, slotId: 2},
    ],
    'unused reduce lease on r1 is released before acquiring lease for r2',
  );

  // Executed (invoked=true) reduce failure on r1 never fails over to r2.
  const invokedReduceAttempts = [];
  const noRetryAdapter = new CallCellStatementAdapter({
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        const {exportName} = envelope.payload.invocation;
        const {replicaId} = envelope.payload.route;
        if (exportName !== 'reduce') {
          return {
            answer: {
              componentResult: '{"ok":true}',
              handlerProcessed: true,
              partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}orders`, partial: '42'}],
              processed: true,
              replicaId,
            },
          };
        }
        invokedReduceAttempts.push(replicaId);
        return {
          answer: {
            handlerProcessed: true,
            invocationOutcome: {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
              invoked: true,
              message: 'failed mid-reduce',
              staleKind: CALL_CELL_STALE_KIND.REPLICA,
            },
            partials: [],
            processed: false,
          },
        };
      },
    },
  });
  const noRetryInvoker = createReduceTestInvoker(
    routeResolver, reduceCoordinator, noRetryAdapter,
  );
  await assert.rejects(
    () => noRetryInvoker.invoke({
      argumentsJson: '{}',
      name: 'aggregate-orders',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE && err.invoked === true,
  );
  assert.deepEqual(
    invokedReduceAttempts,
    [r1],
    'invoked=true reduce failure never fails over to r2',
  );
});

test('CallCellInvoker._executeReducePhase fails closed for untagged and ' +
  'PARTITION_FENCE TARGET_STALE, and releases unused leases on final ' +
  'pre-execution failure and post-acquire deadline or abort', async () => {
  const deployment = buildDeployment({
    kind: 'call',
    name: 'aggregate-orders-failclosed',
    statement: 'SELECT id, amount FROM orders',
  });
  const serviceId = deployment.definition.service_id;
  const r1 = `${serviceId}-r1`;
  const r2 = `${serviceId}-r2`;
  const cache = seedCacheWithReplicas(deployment, [
    [r1, 'node-1'],
    [r2, 'node-2'],
  ]);
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});

  // 1. Untagged TARGET_STALE and PARTITION_FENCE TARGET_STALE fail closed with
  //    0 retries (attempts === 1) while releasing the unused pre-exec lease.
  //    Rationale (Quest call-cell-partition-fence-replan): reduce carries no
  //    partition fence, and the owned consequence for PARTITION_FENCE is the
  //    outer per-slot shard re-plan in CallCellInvoker /
  //    call-invoker-partition-fence-replan.js; the reduce phase intentionally
  //    remains fail-closed.
  const failClosedCases = [
    ['untagged TARGET_STALE', undefined],
    ['PARTITION_FENCE TARGET_STALE', CALL_CELL_STALE_KIND.PARTITION_FENCE],
  ];
  for (const [label, staleKind] of failClosedCases) {
    const attempts = [];
    const tracking = createTrackingReduceCoordinator();
    const adapter = createReduceFailureAdapter(
      routeResolver,
      () => ({
        classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
        invoked: false,
        message: label,
        ...(staleKind !== undefined ? {staleKind} : {}),
      }),
      attempts,
    );
    const invoker = createReduceTestInvoker(
      routeResolver, tracking.coordinator, adapter,
    );
    await assert.rejects(
      () => invoker.invoke({
        argumentsJson: '{}',
        name: 'aggregate-orders-failclosed',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      label,
    );
    assert.equal(attempts.length, 1, `${label}: 0 reduce retries`);
    assert.deepEqual(
      tracking.leaseEvents.filter((event) => event.slotId === 2),
      [
        {action: 'acquire', replicaId: r1, slotId: 2},
        {action: 'release', replicaId: r1, slotId: 2},
      ],
      `${label}: unused pre-exec reduce lease is released`,
    );
    assert.equal(tracking.hasActiveReduceLease(), false,
      `${label}: no active reduce lease remains`);
  }

  // 2. Final-attempt pre-execution reduce failure (with 3 replicas so Attempt 3
  //    acquires the lease on r3 and fails dispatch at attempt === maxAttempts)
  //    releases the unused lease on the final attempt so no stale lease stays
  //    pinned for keyed retries.
  const r3 = `${serviceId}-r3`;
  const threeReplicaCache = seedCacheWithReplicas(deployment, [
    [r1, 'node-1'],
    [r2, 'node-2'],
    [r3, 'node-3'],
  ]);
  const threeReplicaResolver = new CallBindingRouteResolver({
    systemTableCache: threeReplicaCache,
  });
  const exhaustedAttempts = [];
  const exhaustedTracking = createTrackingReduceCoordinator();
  const exhaustedAdapter = createReduceFailureAdapter(
    threeReplicaResolver,
    () => ({
      classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      invoked: false,
      message: 'replica removing on every attempt',
      staleKind: CALL_CELL_STALE_KIND.REPLICA,
    }),
    exhaustedAttempts,
  );
  const exhaustedInvoker = createReduceTestInvoker(
    threeReplicaResolver, exhaustedTracking.coordinator, exhaustedAdapter,
  );
  await assert.rejects(
    () => exhaustedInvoker.invoke({
      argumentsJson: '{}',
      name: 'aggregate-orders-failclosed',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
  );
  assert.equal(exhaustedAttempts.length, 3, 'exhausted all 3 reduce attempts');
  const exhaustedReduceEvents = exhaustedTracking.leaseEvents.filter(
    (event) => event.slotId === 2,
  );
  assert.equal(
    exhaustedReduceEvents.filter((event) => event.action === 'acquire').length,
    3,
    'reduce lease acquired on all 3 attempts',
  );
  assert.equal(
    exhaustedReduceEvents.filter((event) => event.action === 'release').length,
    3,
    'releaseReduceLease is called on every failed attempt including the final attempt',
  );
  assert.equal(exhaustedTracking.hasActiveReduceLease(), false,
    'no stale reduce lease left pinned after final pre-exec failure');

  // 3. Post-acquire deadline expiry and caller signal abort both release the
  //    newly acquired reduce lease before rethrowing DEADLINE_EXHAUSTED.
  const baseClockMs = Date.now();
  let clockMs = baseClockMs;
  const deadlineAttempts = [];
  const deadlineTracking = createTrackingReduceCoordinator({
    onReduceAcquire: () => {
      clockMs = baseClockMs + 120_000;
    },
  });
  const deadlineAdapter = createReduceFailureAdapter(
    routeResolver,
    () => ({
      classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      code: CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
      invoked: true,
      message: 'should not dispatch after deadline',
    }),
    deadlineAttempts,
  );
  const deadlineInvoker = createReduceTestInvoker(
    routeResolver, deadlineTracking.coordinator, deadlineAdapter,
    {nowProvider: () => clockMs},
  );
  await assert.rejects(
    () => deadlineInvoker.invoke({
      argumentsJson: '{}',
      deadlineMs: baseClockMs + 60_000,
      name: 'aggregate-orders-failclosed',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(deadlineAttempts.length, 0, 'aborted before reduce dispatch');
  assert.deepEqual(
    deadlineTracking.leaseEvents.filter((event) => event.slotId === 2),
    [
      {action: 'acquire', replicaId: r1, slotId: 2},
      {action: 'release', replicaId: r1, slotId: 2},
    ],
    'post-acquire deadline abort releases unused reduce lease immediately',
  );
  assert.equal(deadlineTracking.hasActiveReduceLease(), false);

  const abortController = new AbortController();
  const abortAttempts = [];
  const abortTracking = createTrackingReduceCoordinator({
    onReduceAcquire: () => {
      abortController.abort(new Error('caller aborted after lease acquire'));
    },
  });
  const abortAdapter = createReduceFailureAdapter(
    routeResolver,
    () => ({
      classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      code: CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
      invoked: true,
      message: 'should not dispatch after signal abort',
    }),
    abortAttempts,
  );
  const abortInvoker = createReduceTestInvoker(
    routeResolver, abortTracking.coordinator, abortAdapter,
  );
  await assert.rejects(
    () => abortInvoker.invoke({
      argumentsJson: '{}',
      name: 'aggregate-orders-failclosed',
      securityContext: SECURITY_CONTEXT,
      signal: abortController.signal,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(abortAttempts.length, 0);
  assert.deepEqual(
    abortTracking.leaseEvents.filter((event) => event.slotId === 2),
    [
      {action: 'acquire', replicaId: r1, slotId: 2},
      {action: 'release', replicaId: r1, slotId: 2},
    ],
    'post-acquire signal abort releases unused reduce lease immediately',
  );
  assert.equal(abortTracking.hasActiveReduceLease(), false);
});

test('direct CallCellStatementAdapter.invoke without partitionFence enforces ' +
  'fail-closed CALL_CELL_STALE_KIND', async () => {
  const deployment = buildDeployment({
    kind: 'call',
    name: 'direct-adapter-stale-kind',
    statement: 'SELECT id FROM orders',
  });
  const serviceId = deployment.definition.service_id;
  const r1 = `${serviceId}-r1`;
  const r2 = `${serviceId}-r2`;
  const cache = seedCacheWithReplicas(deployment, [
    [r1, 'node-1'],
    [r2, 'node-2'],
  ]);
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});

  // Explicit staleKind=REPLICA without partitionFence fails over to replica 2.
  const replicaAttempts = [];
  let failingReplicaId = null;
  const failoverAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        const {replicaId} = envelope.payload.route;
        replicaAttempts.push(replicaId);
        if (failingReplicaId === null) {
          failingReplicaId = replicaId;
        }
        if (replicaId === failingReplicaId) {
          return {
            answer: {
              handlerProcessed: true,
              invocationOutcome: {
                classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
                invoked: false,
                message: 'replica removing',
                staleKind: CALL_CELL_STALE_KIND.REPLICA,
              },
              partials: [],
              processed: false,
            },
          };
        }
        return {
          answer: {
            componentResult: '{"ok":true}',
            handlerProcessed: true,
            partials: [],
            processed: true,
            replicaId,
          },
        };
      },
    },
  });
  const ok = await failoverAdapter.invoke({
    argumentsJson: '{}',
    batch: [],
    name: 'direct-adapter-stale-kind',
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(ok.componentResult, '{"ok":true}');
  assert.equal(replicaAttempts.length, 2, 'REPLICA staleKind retries on healthy replica 2');
  assert.notEqual(replicaAttempts[0], replicaAttempts[1]);

  // Untagged and PARTITION_FENCE TARGET_STALE fail closed with 0 retries even
  // without partitionFence. Rationale (Quest call-cell-partition-fence-replan):
  // CallCellStatementAdapter is the per-attempt transport owner and never
  // retries PARTITION_FENCE; the owned outer per-slot re-plan lives above the
  // adapter in CallCellInvoker / call-invoker-partition-fence-replan.js.
  for (const staleKind of [undefined, CALL_CELL_STALE_KIND.PARTITION_FENCE]) {
    let dispatches = 0;
    const strictAdapter = new CallCellStatementAdapter({
      maxAttempts: 3,
      routeResolver,
      serviceDispatcher: {
        dispatch: async () => {
          dispatches += 1;
          return {
            answer: {
              handlerProcessed: true,
              invocationOutcome: {
                classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
                invoked: false,
                message: 'unqualified or fence stale target',
                ...(staleKind !== undefined ? {staleKind} : {}),
              },
              partials: [],
              processed: false,
            },
          };
        },
      },
    });
    await assert.rejects(
      () => strictAdapter.invoke({
        argumentsJson: '{}',
        batch: [],
        name: 'direct-adapter-stale-kind',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
    );
    assert.equal(
      dispatches,
      1,
      `direct adapter fails closed with 0 retries for staleKind=${String(staleKind)}`,
    );
  }
});

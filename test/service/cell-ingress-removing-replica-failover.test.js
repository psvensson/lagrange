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

function createReduceTestInvoker(routeResolver, reduceCoordinator, statementAdapter) {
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

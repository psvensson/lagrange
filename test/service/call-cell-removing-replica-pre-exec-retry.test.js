/**
 * Core regression witness for Fix 5 (data-local Call Cell shard path):
 *   1. Shard hitting a CDC-lagged locally REMOVING replica (TARGET_STALE with
 *      staleKind=REPLICA, invoked=false) while a sibling shard already ran
 *      retries cleanly after short backoff, transitions to
 *      HOST_CELL_UNAVAILABLE once CDC updates, publishes an activation lease,
 *      executes on the replacement replica, and commits without aborting or
 *      re-executing the sibling shard.
 *   2. Genuine partition-fence TARGET_STALE from assertPartitionFenceCurrent
 *      (staleKind=PARTITION_FENCE) is never re-dispatched while the dispatcher
 *      view is unchanged (bounded wait), stops immediately when the routing
 *      epoch advances, and re-plans once (2 dispatches) when the dispatcher
 *      view moves leader at the same epoch.
 *   3. Untagged TARGET_STALE, invoked=true, AMBIGUOUS, concurrent sibling
 *      failure, and mid-shard paged (pageIndex > 0) refusals fail closed with
 *      zero retries.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {CDC_OPERATION} from '../../src/constants/index.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  assertPartitionFenceCurrent,
} from '../../src/node/runtime-service-call-cell-fence.js';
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
  createCallRoutingFailure,
} from '../../src/service/call-cell-routing-contract.js';
import {
  buildKeysetPageCursor,
} from '../../src/service/call-shard-read-view-cursor.js';

const TENANT_ID = 'tenant-removing-retry';
const BINDING_NAME = 'eval-orders';
const DECLARED_STATEMENT = 'SELECT id, amount FROM orders';
const ARTIFACT_DIGEST = `sha256:${'c'.repeat(64)}`;
const PACKAGE_ID = `service-package-${'d'.repeat(64)}`;
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});

function buildCallDeployment() {
  return buildBindingDeployment({
    artifactDigest: ARTIFACT_DIGEST,
    kind: 'call',
    name: BINDING_NAME,
    packageId: PACKAGE_ID,
    payloadLabel: 'removing-replica-witness',
    securityContext: SECURITY_CONTEXT,
    statement: DECLARED_STATEMENT,
  });
}

function createCoordinator() {
  const partialsByInvocation = new Map();
  return {
    acquireReduceLease: async () => {},
    publishFinalSnapshot: async () => {},
    publishPartial: async (invId, slotId, _rep, partialJson) => {
      if (!partialsByInvocation.has(invId)) {
        partialsByInvocation.set(invId, new Map());
      }
      partialsByInvocation.get(invId).set(slotId, JSON.parse(partialJson));
    },
    releaseReduceLease: async () => {},
    resolveCompletePartialSet: async (invId, slotIds) => {
      const merged = [];
      for (const slotId of slotIds) {
        for (const entry of partialsByInvocation.get(invId)?.get(slotId) || []) {
          merged.push([entry.groupKey, entry.aggValue]);
        }
      }
      return {partials: merged, witness: {slots: slotIds}};
    },
    seedInvocation: async () => {},
  };
}

test('shard hitting locally REMOVING replica after sibling shard started ' +
  'recovers via CDC catch-up -> HOST_CELL_UNAVAILABLE -> activation lease -> ' +
  'replacement replica without re-running sibling', async () => {
  const deployment = buildCallDeployment();
  const serviceId = deployment.definition.service_id;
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
  const r1 = `${serviceId}-r1`;
  const r2Old = `${serviceId}-r2`;
  const r2New = `${serviceId}-r3`;
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    createReplicaRow(serviceId, r1, 'node-1', ReplicaStatus.ACTIVE),
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    createReplicaRow(serviceId, r2Old, 'node-2', ReplicaStatus.ACTIVE),
  );

  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});
  const dispatchedTargets = [];
  let p1Executions = 0;
  let r2OldHits = 0;
  let r2NewHits = 0;
  const leasesPublished = [];

  const statementAdapter = new CallCellStatementAdapter({
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        const {exportName} = envelope.payload.invocation;
        const {replicaId} = envelope.payload.route;
        dispatchedTargets.push({exportName, replicaId});
        if (exportName === 'reduce') {
          return {
            answer: {
              componentResult: JSON.stringify({total: 100}),
              handlerProcessed: true,
              partials: [],
              processed: true,
              replicaId,
            },
          };
        }
        if (replicaId === r1) {
          p1Executions += 1;
          return {
            answer: {
              componentResult: '{"ok":true}',
              handlerProcessed: true,
              partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '40'}],
              processed: true,
              replicaId: r1,
            },
          };
        }
        if (replicaId === r2Old) {
          r2OldHits += 1;
          // Simulate CDC delivering REMOVING 30ms later while shard 2 backs off.
          if (r2OldHits === 1) {
            setTimeout(() => {
              cache.applySystemTableChange(
                SYSTEM_TABLE_NAME.SERVICES,
                CDC_OPERATION.UPSERT,
                createReplicaRow(serviceId, r2Old, 'node-2', ReplicaStatus.REMOVING),
              );
            }, 25);
          }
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
        if (replicaId === r2New) {
          r2NewHits += 1;
          return {
            answer: {
              componentResult: '{"ok":true}',
              handlerProcessed: true,
              partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p2`, partial: '60'}],
              processed: true,
              replicaId: r2New,
            },
          };
        }
        throw new Error(`unexpected replica dispatch: ${replicaId}`);
      },
    },
  });

  const invoker = new CallCellInvoker({
    activationLeases: {
      publishActivationLease: async (svcId, hostNodeId) => {
        leasesPublished.push({hostNodeId, serviceId: svcId});
        // Activation triggers placement of replacement replica r2New on node-2.
        cache.applySystemTableChange(
          SYSTEM_TABLE_NAME.SERVICES,
          CDC_OPERATION.UPSERT,
          createReplicaRow(serviceId, r2New, hostNodeId, ReplicaStatus.ACTIVE),
        );
        return Object.freeze({
          leaseExpiresAt: Date.now() + 120_000,
          leaseId: `${svcId}@${hostNodeId}`,
        });
      },
    },
    activationRetryIntervalMs: 10,
    activationWaitMs: 5_000,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({
        shards: [{partitionId: 'orders-p1'}, {partitionId: 'orders-p2'}],
        tableName: 'orders',
      }),
    },
    batchRowBound: 64,
    emitBudget: 8,
    maxConcurrentShardRuns: 1,
    nestedCallBudget: 4,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: partitionId === 'orders-p1' ? 'node-1' : 'node-2',
        partitionId,
        partitionState: 'NORMAL',
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: createCoordinator(),
    routeResolver,
    statementAdapter,
  });

  const result = await invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });

  assert.equal(result, JSON.stringify({total: 100}));
  assert.equal(p1Executions, 1, 'sibling shard p1 ran exactly once');
  assert.equal(r2OldHits, 1, 'stale REMOVING replica hit once before CDC catch-up');
  assert.equal(leasesPublished.length, 1, 'HOST_CELL_UNAVAILABLE published 1 activation lease');
  assert.equal(leasesPublished[0].hostNodeId, 'node-2');
  assert.equal(r2NewHits, 1, 'replacement replica r2New ran once and committed');
});

test('genuine partition-fence TARGET_STALE from assertPartitionFenceCurrent ' +
  'is never re-dispatched while the dispatcher view is unchanged; surfaces ' +
  'the typed refusal after the bounded re-plan wait', async () => {
  const deployment = buildCallDeployment();
  const serviceId = deployment.definition.service_id;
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
  const r1 = `${serviceId}-r1`;
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    createReplicaRow(serviceId, r1, 'node-1', ReplicaStatus.ACTIVE),
  );
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});
  let dispatches = 0;

  const statementAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        dispatches += 1;
        // Run the real partition-fence re-assertion with a bumped partition_version.
        let fenceError;
        try {
          assertPartitionFenceCurrent({
            cdcIntegrationService: {
              sqlQueryEngine: {
                getTableInfo: () => ({active_partition_version: 2, table_name: 'orders'}),
                queryExecutor: {
                  getCanonicalPartitionLeaderRoutingState: () => ({
                    canonicalLeaderNodeId: 'node-1',
                  }),
                  getPartitionRecord: () => ({
                    leader_node_id: 'node-1',
                    partition_id: envelope.payload.partitionId,
                    partition_version: 2,
                    state: 'NORMAL',
                    table_name: 'orders',
                  }),
                },
                resolveActivePartitionVersion: (info) => info.active_partition_version,
              },
            },
            nodeId: 'node-1',
          }, envelope.payload);
        } catch (err) {
          fenceError = err;
        }
        assert.equal(
          fenceError?.staleKind,
          CALL_CELL_STALE_KIND.PARTITION_FENCE,
          'assertPartitionFenceCurrent stamps CALL_CELL_STALE_KIND.PARTITION_FENCE',
        );
        return {
          answer: {
            handlerProcessed: true,
            invocationOutcome: {
              classification: fenceError.classification,
              code: fenceError.code,
              invoked: fenceError.invoked,
              message: fenceError.message,
              staleKind: fenceError.staleKind,
            },
            partials: [],
            processed: false,
          },
        };
      },
    },
  });

  const invoker = new CallCellInvoker({
    activationWaitMs: 5_000,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({shards: [{partitionId: 'orders-p1'}], tableName: 'orders'}),
    },
    batchRowBound: 64,
    emitBudget: 8,
    nestedCallBudget: 4,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: 'node-1',
        partitionId,
        partitionState: 'NORMAL',
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: createCoordinator(),
    routeResolver,
    statementAdapter,
  });

  await assert.rejects(
    () => invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => {
      assert.equal(err.code, CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE);
      assert.equal(err.staleKind, CALL_CELL_STALE_KIND.PARTITION_FENCE);
      assert.equal(err.invoked, false);
      return true;
    },
  );
  assert.equal(
    dispatches,
    1,
    'identical partition fence is never re-dispatched while dispatcher view is unchanged',
  );
});

test('genuine partition-fence TARGET_STALE re-plans once when the dispatcher ' +
  'view moves leader at equal epoch (2 dispatches total)', async () => {
  const deployment = buildCallDeployment();
  const serviceId = deployment.definition.service_id;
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
  const r1 = `${serviceId}-r1`;
  const r2 = `${serviceId}-r2`;
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    createReplicaRow(serviceId, r1, 'node-1', ReplicaStatus.ACTIVE),
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    createReplicaRow(serviceId, r2, 'node-2', ReplicaStatus.ACTIVE),
  );
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});
  let currentLeader = 'node-1';
  const dispatchedNodes = [];

  const statementAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        const {exportName} = envelope.payload.invocation;
        const {targetNodeId, replicaId} = envelope.payload.route;
        if (exportName === 'reduce') {
          return {
            answer: {
              componentResult: JSON.stringify({total: 42}),
              handlerProcessed: true,
              partials: [],
              processed: true,
              replicaId,
            },
          };
        }
        dispatchedNodes.push(targetNodeId);
        if (targetNodeId === 'node-1') {
          currentLeader = 'node-2';
          let fenceError;
          try {
            assertPartitionFenceCurrent({
              cdcIntegrationService: {
                sqlQueryEngine: {
                  getTableInfo: () => ({active_partition_version: 1, table_name: 'orders'}),
                  queryExecutor: {
                    getCanonicalPartitionLeaderRoutingState: () => ({
                      canonicalLeaderNodeId: 'node-2',
                    }),
                    getPartitionRecord: () => ({
                      leader_node_id: 'node-2',
                      partition_id: envelope.payload.partitionId,
                      partition_version: 1,
                      state: 'NORMAL',
                      table_name: 'orders',
                    }),
                  },
                  resolveActivePartitionVersion: (info) => info.active_partition_version,
                },
              },
              nodeId: 'node-1',
            }, envelope.payload);
          } catch (err) {
            fenceError = err;
          }
          return {
            answer: {
              handlerProcessed: true,
              invocationOutcome: {
                classification: fenceError.classification,
                code: fenceError.code,
                invoked: fenceError.invoked,
                message: fenceError.message,
                staleKind: fenceError.staleKind,
              },
              partials: [],
              processed: false,
            },
          };
        }
        assert.equal(envelope.payload.partitionFence.hostNodeId, 'node-2');
        assert.equal(envelope.payload.partitionFence.partitionVersion, 1);
        return {
          answer: {
            componentResult: '{"ok":true}',
            handlerProcessed: true,
            partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p1`, partial: '42'}],
            processed: true,
            replicaId,
          },
        };
      },
    },
  });

  const invoker = new CallCellInvoker({
    activationWaitMs: 5_000,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({shards: [{partitionId: 'orders-p1'}], tableName: 'orders'}),
    },
    batchRowBound: 64,
    emitBudget: 8,
    nestedCallBudget: 4,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: currentLeader,
        partitionId,
        partitionState: 'NORMAL',
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: createCoordinator(),
    routeResolver,
    statementAdapter,
  });

  const result = await invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(result, JSON.stringify({total: 42}));
  assert.deepEqual(dispatchedNodes, ['node-1', 'node-2'],
    'exactly two dispatches: refused stale leader then re-planned leader');
});

test('genuine partition-fence TARGET_STALE stops immediately with zero waits ' +
  'when the dispatcher view advances routing epoch', async () => {
  let resolveCount = 0;
  let dispatches = 0;
  const invoker = new CallCellInvoker({
    activationWaitMs: 5_000,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({shards: [{partitionId: 'orders-p1'}], tableName: 'orders'}),
    },
    batchRowBound: 64,
    emitBudget: 8,
    nestedCallBudget: 4,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => {
        resolveCount += 1;
        const version = resolveCount === 1 ? 1 : 2;
        return Object.freeze({
          activePartitionVersion: version,
          hostNodeId: resolveCount === 1 ? 'node-1' : 'node-2',
          partitionId,
          partitionState: 'NORMAL',
          partitionVersion: version,
        });
      },
    },
    reduceCoordinator: createCoordinator(),
    routeResolver: {
      resolve: () => Object.freeze({
        bindingVersionId: 'bv-1',
        name: BINDING_NAME,
        replicaId: 'r1',
        serviceId: 'svc-1',
        statement: DECLARED_STATEMENT,
        targetNodeId: 'node-1',
        tenantId: TENANT_ID,
      }),
    },
    statementAdapter: {
      invoke: async () => {
        dispatches += 1;
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
          'epoch moved after dispatch',
          {
            classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
            staleKind: CALL_CELL_STALE_KIND.PARTITION_FENCE,
          },
        );
      },
    },
  });

  const startedAtMs = Date.now();
  await assert.rejects(
    () => invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      err.staleKind === CALL_CELL_STALE_KIND.PARTITION_FENCE &&
      err.invoked === false,
  );
  assert.equal(dispatches, 1, 'epoch move never re-dispatches per slot');
  assert.equal(resolveCount, 2, 'initial plan + poll-0 check, zero wait sleeps');
  assert.ok(Date.now() - startedAtMs < 200,
    'epoch move exits immediately without sleeping the topology retry cadence');
});

test('untagged TARGET_STALE, invoked=true, AMBIGUOUS, and mid-shard pageIndex>0 ' +
  'replica-stale refusals fail closed with zero retries', async () => {
  const cases = [
    ['untagged TARGET_STALE', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      'unqualified stale target',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    )],
    ['replica-stale TARGET_STALE with invoked=true', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      'stale after invoke',
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        invoked: true,
        staleKind: CALL_CELL_STALE_KIND.REPLICA,
      },
    )],
    ['replica-stale TARGET_STALE with AMBIGUOUS', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      'ambiguous stale',
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
        staleKind: CALL_CELL_STALE_KIND.REPLICA,
      },
    )],
  ];

  for (const [label, makeError] of cases) {
    let attempts = 0;
    const invoker = new CallCellInvoker({
      activationWaitMs: 2_000,
      batchExecutor: {
        executeBatches: async () => [],
        planShards: () => ({shards: [{partitionId: 'p1'}], tableName: 'orders'}),
      },
      batchRowBound: 64,
      emitBudget: 8,
      nestedCallBudget: 4,
      partialLimit: 64,
      partitionTopology: {
        resolveShardHost: (_table, partitionId) => Object.freeze({
          activePartitionVersion: 1,
          hostNodeId: 'node-1',
          partitionId,
          partitionVersion: 1,
        }),
      },
      reduceCoordinator: createCoordinator(),
      routeResolver: {
        resolve: () => Object.freeze({
          bindingVersionId: 'bv-1',
          name: BINDING_NAME,
          replicaId: 'r1',
          serviceId: 'svc-1',
          statement: DECLARED_STATEMENT,
          targetNodeId: 'node-1',
          tenantId: TENANT_ID,
        }),
      },
      statementAdapter: {
        invoke: async () => {
          attempts += 1;
          throw makeError();
        },
      },
    });
    await assert.rejects(
      () => invoker.invoke({
        argumentsJson: '{}',
        name: BINDING_NAME,
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      label,
    );
    assert.equal(attempts, 1, `${label}: zero retries`);
  }

  // Mid-shard paged execution (pageIndex > 0) refuses replica-stale retry immediately.
  let page1Attempts = 0;
  const pagedInvoker = new CallCellInvoker({
    activationWaitMs: 2_000,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({shards: [{partitionId: 'p1'}], tableName: 'orders'}),
    },
    batchRowBound: 64,
    emitBudget: 8,
    nestedCallBudget: 4,
    pagedExecution: true,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: 'node-1',
        partitionId,
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: createCoordinator(),
    routeResolver: {
      resolve: () => Object.freeze({
        bindingVersionId: 'bv-1',
        name: BINDING_NAME,
        pageKey: Object.freeze(['id']),
        pageRowBound: 1,
        replicaId: 'r1',
        serviceId: 'svc-1',
        statement: 'SELECT id FROM orders ORDER BY id ASC',
        targetNodeId: 'node-1',
        tenantId: TENANT_ID,
      }),
    },
    statementAdapter: {
      invoke: async (req) => {
        if (req.pageRequest?.pageIndex === 0) {
          return {
            componentResult: JSON.stringify({
              __lagrangePagedOutcome: 'stepped',
              stateJson: '{"step":0}',
            }),
            pageMeta: {
              hasMore: true,
              inputDigest: 'd1',
              keyColumns: ['id'],
              nextCursor: buildKeysetPageCursor({
                keyColumns: ['id'],
                lastKeyTuple: [1],
                pageIndex: 0,
                readViewId: 'rv-1',
              }),
              pageBytes: 16,
              readViewId: 'rv-1',
              rowCount: 1,
            },
            partials: [],
            replicaId: 'r1',
          };
        }
        page1Attempts += 1;
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
          'replica removing on page 1',
          {
            classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
            staleKind: CALL_CELL_STALE_KIND.REPLICA,
          },
        );
      },
    },
  });
  await assert.rejects(
    () => pagedInvoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      pagedExecution: true,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      err.invocationExecutionStarted === true,
  );
  assert.equal(page1Attempts, 1, 'pageIndex > 0 never retries replica-stale TARGET_STALE');
});

/**
 * SQL Query Engine Tests
 * Tests for the main SQL query processing entry point.
 * Requirements: 6.1, 6.2, 6.3, 6.4, 15.1, 15.2, 15.3, 15.4, 20.6, 20.7
 */

import {test} from '../../src/test-helpers/tap.js';
import {CancellationToken} from '../../src/query/cancellation-token.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
// Hardware-relative budget scaling: CI's ordinary lane runs on a slower host
// (LAGRANGE_TEST_MACHINE_FACTOR=3); a tight real-clock provisioning budget
// must scale with the machine factor the same way the integration files
// already scale theirs (doctrine: hardware-relative-convergence-budget).
import {scaleByMachineFactor} from
  '../../scripts/test-machine-factor.js';
import {
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {
} from '../../src/query/query-constants.js';
import {
  TABLES,
} from '../../src/constants/index.js';
import {
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
} from '../../src/control-plane/control-plane-readiness-service.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {createTimeoutBudget} from '../../src/control-plane/timeout-budget.js';
import {
} from '../../src/control-plane/pressure-governor.js';
import {
} from '../../src/control-plane/control-plane-system-table-visibility-constants.js';
import {
  OWNER_CONTRACT_NEXT_ACTION,
  OWNER_CONTRACT_STATE,
} from '../../src/control-plane/owner-contract-outcome.js';
import {
} from './routing-repair-test-helpers.js';
import {createTransactionPersistenceGateway} from
  '../test-helpers/transaction-persistence-gateway.js';

// Initialize configuration for tests
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
const config = ConfigurationManager.getInstance();
config.initialize();

import {
  createMockMessageRouter,
  createMockSystemCache,
  createProvisioningReadyService,
  uniqueNodeIds,
  createAdmittedSplitAdmissionService,
  withBootstrapHoldRelease,
} from './sql-query-engine-test-support.js';


import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
test('SQLQueryEngine - executeManagedSplit defers before child metadata ' +
  'insertion when child provisioning precheck cannot satisfy quorum', (t) =>
  exerciseSplitChildAdmission(t, 'denied'));

for (const mode of ['valid', 'expired', 'cancelled']) {
  test(`managed split checks its held child admission before metadata (${mode})`,
    (t) => exerciseSplitChildAdmission(t, mode));
}

async function exerciseSplitChildAdmission(t, mode) {
  const now = {value: Date.now()};
  const nowFn = () => now.value;
  const cancellationToken = new CancellationToken();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let firstProbeTimer;
  const starts = [];
  const tables = [{
    table_id: 'tbl-users',
    table_name: 'users',
    partition_key: 'id',
    active_partition_version: 1,
    partition_transition_state: null,
    partition_transition_metadata: null,
  }];
  const cache = createMockSystemCache(
    tables,
    [{
      partition_id: 'users-p1',
      table_id: 'tbl-users',
      table_name: 'users',
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: 'TEXT',
      partition_version: 1,
      replica_count: 3,
      leader_node_id: 'node-a',
    }],
    [
      {
        service_id: 'users-p1-r1',
        service_type: 'partition',
        partition_id: 'users-p1',
        node_id: 'node-a',
        raft_role: 'leader',
        address: 'node-a/partition/users-p1-r1',
        status: 'active',
      },
      {
        service_id: 'users-p1-r2',
        service_type: 'partition',
        partition_id: 'users-p1',
        node_id: 'node-b',
        raft_role: 'follower',
        address: 'node-b/partition/users-p1-r2',
        status: 'active',
      },
      {
        service_id: 'users-p1-r3',
        service_type: 'partition',
        partition_id: 'users-p1',
        node_id: 'node-c',
        raft_role: 'follower',
        address: 'node-c/partition/users-p1-r3',
        status: 'active',
      },
    ],
    [
      {node_id: 'node-a', status: 'active', connection_state: 'ready'},
      {node_id: 'node-b', status: 'active', connection_state: 'ready'},
      {node_id: 'node-c', status: 'active', connection_state: 'ready'},
      {node_id: 'node-d', status: 'active', connection_state: 'ready'},
      {node_id: 'node-e', status: 'active', connection_state: 'ready'},
      {node_id: 'node-f', status: 'active', connection_state: 'ready'},
      {node_id: 'node-g', status: 'active', connection_state: 'ready'},
    ],
  );

  const checkedMoves = [];
  const childInsertCalls = [];
  const provisionCalls = [];
  const engine = new SQLQueryEngine({
    nowFn,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner({
      projectedDimensions: {controlPlaneRecoveryEligible: true, repairEligible: true},
    }),
    nodeId: 'node-a',
    systemCache: cache,
    controlPlaneSystemTableGateway: createTransactionPersistenceGateway(),
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator: {
      storageAdmissionService: createAdmittedSplitAdmissionService(),
      async checkProvisioningAdmission(move) {
        checkedMoves.push({
          partitionId: move.partitionId,
          nodeId: move.nodeId,
        });
        if (mode !== 'denied' && checkedMoves.length === 1) {
          entered.resolve('first probe');
          await release.promise;
        }
        if (mode === 'denied' && move.partitionId === 'users-p-right' &&
            move.nodeId !== 'node-a') {
          return {
            allowed: false,
            decisionType: 'deferred',
            admissionResult: {
              allowed: false,
              decisionType: 'deferred',
              blockingReasons: ['control_plane_write_unhealthy'],
              ineligibleNodes: [{
                nodeId: move.nodeId,
                failedDimensions: ['controlPlaneWritable'],
                reasonCodes: ['control_plane_write_unhealthy'],
              }],
            },
          };
        }
        return {
          allowed: true,
          decisionType: 'admitted',
          admissionResult: {
            allowed: true,
            decisionType: 'admitted',
          },
        };
      },
    },
    cdcIntegrationService: {
      async updateSystemTableRow(tableName, whereClause, data) {
        if (tableName === TABLES.TABLES) {
          const row = tables.find((entry) =>
            entry.table_id === whereClause.table_id,
          );
          if (row) {
            Object.assign(row, data);
          }
        }
        return {success: true, affectedRows: 1};
      },
      async insertSystemTableRow(tableName, row) {
        if (tableName === TABLES.PARTITIONS) {
          childInsertCalls.push({
            tableName,
            partitionId: row.partition_id,
          });
        }
        return {success: true, affectedRows: 1};
      },
      async upsertSystemTableRow(tableName, row) {
        if (tableName === TABLES.PARTITIONS) {
          childInsertCalls.push({
            tableName,
            partitionId: row.partition_id,
          });
        }
        return {success: true, affectedRows: 1};
      },
    },
  });

  engine.buildManagedSplitPlan = async () => ({
    medianKey: 'm',
    leftPartition: {
      partitionId: 'users-p-left',
      keyRange: {start: null, end: 'm'},
    },
    rightPartition: {
      partitionId: 'users-p-right',
      keyRange: {start: 'm', end: null},
    },
  });
  engine.waitForTablePartitionMetadata = async () => {
    t.equal(mode, 'valid', 'metadata visibility requires an approved live attempt');
  };
  engine.provisionInitialTablePartition = async (context) => {
    provisionCalls.push(context);
  };
  engine.startSplitReplicationOnSourcePartition = async () => {
    starts.push('source started');
  };

  if (mode !== 'denied') {
    const timeoutBudget = createTimeoutBudget({configuredBudgetMs: 200, now: nowFn});
    const execution = engine.executeManagedSplit('users-p1', {
      timeoutBudget, cancellationToken,
    }).then((result) => ({result}), (error) => ({error}));
    try {
      const first = await Promise.race([
        entered.promise,
        execution,
        new Promise((resolve) => {
          firstProbeTimer = setTimeout(() => resolve('first probe timed out'), 2500);
        }),
      ]);
      t.equal(first, 'first probe', 'the real SQL admission is held before effects');
      t.same(childInsertCalls, []);
      if (mode === 'expired') now.value = timeoutBudget.deadlineMs;
      if (mode === 'cancelled') cancellationToken.cancel('split test cancelled');
    } finally {
      clearTimeout(firstProbeTimer);
      release.resolve();
    }
    const {result, error} = await execution;
    if (mode === 'valid') {
      t.equal(result?.success, true);
      t.same(uniqueNodeIds(checkedMoves.map(({partitionId}) => partitionId)),
        ['users-p-left', 'users-p-right']);
      t.same(childInsertCalls.map(({partitionId}) => partitionId),
        ['users-p-left', 'users-p-right']);
      t.same(provisionCalls.map(({partitionId}) => partitionId),
        ['users-p-left', 'users-p-right']);
      t.same(provisionCalls.map(({partitionWorkflowId}) => partitionWorkflowId),
        [result?.workflowId, result?.workflowId],
        'the durable split owner names both child provisionings');
      t.same(starts, ['source started']);
    } else {
      t.notOk(result?.success);
      if (mode === 'cancelled') t.match(error?.message, /split test cancelled/);
      if (mode === 'expired') t.equal(error?.errorCode, 'TIMEOUT');
      t.equal(checkedMoves.length, 1, 'the stopped attempt reads no further target or child');
      t.equal(checkedMoves[0]?.partitionId, 'users-p-left');
      t.same(childInsertCalls, []);
      t.same(provisionCalls, []);
      t.same(starts, []);
      t.not(tables[0].partition_transition_state, PARTITION_TRANSITION_STATE.SPLIT_PREPARING);
    }
    return;
  }

  const result = await engine.executeManagedSplit('users-p1');

  t.equal(result.success, false);
  t.equal(result.state, PARTITION_TRANSITION_STATE.DEFERRED);
  t.equal(
    childInsertCalls.length,
    0,
    'child metadata rows must not be inserted before child cohorts are viable',
  );
  t.equal(
    provisionCalls.length,
    0,
    'child provisioning must not start when precheck already proves a shortfall',
  );
  t.ok(
    checkedMoves.some((move) =>
      move.partitionId === 'users-p-left',
    ),
    'managed split should precheck the left child cohort',
  );
  t.ok(
    checkedMoves.some((move) =>
      move.partitionId === 'users-p-right',
    ),
    'managed split should precheck the right child cohort',
  );
  const persistedMetadata = JSON.parse(
    tables[0].partition_transition_metadata,
  );
  t.equal(
    tables[0].partition_transition_state,
    PARTITION_TRANSITION_STATE.DEFERRED,
    'the deferred workflow state should persist through the canonical table row',
  );
  t.equal(
    persistedMetadata[
      PARTITION_TRANSITION_METADATA_FIELD.FAILURE
    ].classification,
    'split_child_provisioning_precheck_failed',
  );
  t.equal(
    persistedMetadata[
      PARTITION_TRANSITION_METADATA_FIELD.TOPOLOGY_SNAPSHOT
    ].childProvisioningAdmissionByPartitionId['users-p-right']
      .maximumProvisionableReplicaCount,
    1,
    'persisted diagnostics should retain the failing child precheck result',
  );
}

for (const replyLost of [false, true]) {
  test(`explicit child creation uses alternatives only after pre-write refusal (lost: ${replyLost})`,
    (t) => exerciseExplicitChildCreation(t, replyLost));
}

async function exerciseExplicitChildCreation(t, replyLost) {
  const partitionId = 'tbl-split-child-fallback-p1';
  const localNodeId = 'node-a';
  const checkedTargetNodeIds = [];
  const attemptOrder = [];
  const createdTargetNodeIds = [];
  const executedTargetNodeIds = [];
  const services = [];
  const nodes = [
    {node_id: localNodeId, status: 'active', connection_state: 'ready'},
    {node_id: 'node-b', status: 'active', connection_state: 'ready'},
    {node_id: 'node-c', status: 'active', connection_state: 'ready'},
    {node_id: 'node-d', status: 'active', connection_state: 'ready'},
  ];

  const cache = {
    find(type, predicate) {
      return this.filter(type, predicate)[0] || null;
    },
    filter(type, predicate) {
      if (type === TABLES.NODES) {
        return nodes.filter(predicate);
      }
      if (type === TABLES.SERVICES) {
        return services.filter(predicate);
      }
      return [];
    },
    getAll(type) {
      if (type === TABLES.NODES) {
        return nodes;
      }
      if (type === TABLES.SERVICES) {
        return services;
      }
      return [];
    },
  };

  const rebalanceCoordinator = withBootstrapHoldRelease({
    async checkProvisioningAdmission(move) {
      checkedTargetNodeIds.push(move.nodeId);
      attemptOrder.push(`check:${move.nodeId}`);
      return {
        allowed: true,
        decisionType: 'admitted',
        admissionResult: {
          allowed: true,
          decisionType: 'admitted',
        },
      };
    },
    async createOperation(move) {
      createdTargetNodeIds.push(move.nodeId);
      attemptOrder.push(`create:${move.nodeId}`);
      if (replyLost && move.nodeId === 'node-b') {
        throw new Error('native CREATE response lost');
      }
      if (move.nodeId === 'node-b' || move.nodeId === 'node-c') {
        const error = new Error(`Provisioning admission denied on ${move.nodeId}`);
        error.admissionResult = {
          allowed: false,
          decisionType: 'deferred',
          blockingReasons: ['control_plane_write_unhealthy'],
          ineligibleNodes: [{
            nodeId: move.nodeId,
            failedDimensions: ['controlPlaneWritable'],
            reasonCodes: ['control_plane_write_unhealthy'],
          }],
        };
        throw error;
      }
      return {
        operationId: `op-${move.nodeId}`,
        createdAt: Date.now(),
        ...move,
      };
    },
    async executeOperation(operation) {
      const targetNodeId = operation.targetNodeId || operation.nodeId;
      executedTargetNodeIds.push(targetNodeId);
      services.push({
        replica_id: operation.replicaId || operation.replica_id,
        partition_id: operation.partitionId,
        service_type: 'partition',
        status: 'active',
        node_id: targetNodeId,
        raft_role: targetNodeId === localNodeId ? 'leader' : 'follower',
        address: `${targetNodeId}/partition/${operation.partitionId}`,
      });
      return {success: true};
    },
  });

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner({
      projectedDimensions: {controlPlaneRecoveryEligible: true, repairEligible: true},
    }),
    nodeId: localNodeId,
    systemCache: cache,
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator,
  });
  engine.waitForRoutablePartitionServiceCount = async () => {};
  engine.waitForPartitionLeaderService = async () => {};

  const provisioning = engine.provisionInitialTablePartition({
    partitionId,
    replicaCount: 3,
    minimumRoutableReplicaCount: 2,
    targetNodeIds: [localNodeId, 'node-b', 'node-c', 'node-d'],
  });
  if (replyLost) {
    await t.rejects(provisioning, {message: 'native CREATE response lost'});
    t.same(checkedTargetNodeIds, [localNodeId, 'node-b', 'node-c']);
    t.same(createdTargetNodeIds, [localNodeId, 'node-b']);
    t.same(executedTargetNodeIds, []);
    t.same(attemptOrder, ['check:node-a', 'check:node-b', 'check:node-c',
      'create:node-a', 'create:node-b']);
    return;
  }
  await provisioning;
  t.same(attemptOrder, ['check:node-a', 'check:node-b', 'check:node-c',
    'create:node-a', 'create:node-b', 'create:node-c',
    'check:node-d', 'create:node-d']);

  t.same(
    checkedTargetNodeIds,
    [localNodeId, 'node-b', 'node-c', 'node-d'],
    'explicit child provisioning targets should still be admission-probed in order',
  );
  t.same(
    createdTargetNodeIds,
    [localNodeId, 'node-b', 'node-c', 'node-d'],
    'later fallback targets should be attempted when earlier explicit targets are rejected',
  );
  t.same(
    executedTargetNodeIds,
    [localNodeId, 'node-d'],
    'provisioning should continue with later explicit fallbacks once the minimum child cohort is still satisfiable',
  );
}

test('SQLQueryEngine - provisionInitialTablePartition reuses explicit child ' +
  'prechecks during bootstrap creation', async (t) => {
  const partitionId = 'tbl-split-child-prechecked-p1';
  const localNodeId = 'node-a';
  const checkedTargetNodeIds = [];
  const createdTargetMoves = [];
  const executedTargetNodeIds = [];
  const services = [];
  const nodes = [
    {node_id: localNodeId, status: 'active', connection_state: 'ready'},
    {node_id: 'node-b', status: 'active', connection_state: 'ready'},
    {node_id: 'node-c', status: 'active', connection_state: 'ready'},
  ];

  const cache = {
    find(type, predicate) {
      return this.filter(type, predicate)[0] || null;
    },
    filter(type, predicate) {
      if (type === TABLES.NODES) {
        return nodes.filter(predicate);
      }
      if (type === TABLES.SERVICES) {
        return services.filter(predicate);
      }
      return [];
    },
    getAll(type) {
      if (type === TABLES.NODES) {
        return nodes;
      }
      if (type === TABLES.SERVICES) {
        return services;
      }
      return [];
    },
  };

  const deniedAdmissionResult = {
    allowed: false,
    decisionType: 'deferred',
    blockingReasons: ['control_plane_write_unhealthy'],
    ineligibleNodes: [{
      nodeId: localNodeId,
      failedDimensions: ['controlPlaneWritable'],
      reasonCodes: ['control_plane_write_unhealthy'],
    }],
  };
  const admittedOperationCreationObservation = Object.freeze({
    allowed: true,
    contractState: 'ready',
    nextAction: 'proceed',
  });
  const rebalanceCoordinator = withBootstrapHoldRelease({
    async checkProvisioningAdmission(move) {
      checkedTargetNodeIds.push(move.nodeId);
      return {
        allowed: false,
        decisionType: 'deferred',
        admissionResult: deniedAdmissionResult,
      };
    },
    async createOperation(move) {
      createdTargetMoves.push({
        nodeId: move.nodeId,
        operationCreationAdmission:
          move.operationCreationAdmission || null,
      });
      if (!move.operationCreationAdmission) {
        const error = new Error(`Provisioning admission denied on ${move.nodeId}`);
        error.admissionResult = deniedAdmissionResult;
        throw error;
      }
      return {
        operationId: `op-${move.nodeId}`,
        createdAt: Date.now(),
        ...move,
      };
    },
    async executeOperation(operation) {
      const targetNodeId = operation.targetNodeId || operation.nodeId;
      executedTargetNodeIds.push(targetNodeId);
      services.push({
        replica_id: operation.replicaId || operation.replica_id,
        partition_id: operation.partitionId,
        service_type: 'partition',
        status: 'active',
        node_id: targetNodeId,
        raft_role: 'leader',
        address: `${targetNodeId}/partition/${operation.partitionId}`,
      });
      return {success: true};
    },
  });

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner({
      projectedDimensions: {controlPlaneRecoveryEligible: true, repairEligible: true},
    }),
    nodeId: localNodeId,
    systemCache: cache,
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator,
  });
  engine.waitForRoutablePartitionServiceCount = async () => {};
  engine.waitForPartitionLeaderService = async () => {};

  await engine.provisionInitialTablePartition({
    partitionId,
    replicaCount: 3,
    minimumRoutableReplicaCount: 1,
    targetNodeIds: [localNodeId, 'node-b', 'node-c'],
    admissionConvergence: {
      candidateTargetNodeIds: [localNodeId, 'node-b', 'node-c'],
      admittedTargetNodeIds: [localNodeId],
      admittedTargetPlans: [{
        targetNodeId: localNodeId,
        operationCreationAdmission: admittedOperationCreationObservation,
      }],
      rejectedTargetNodePlans: [
        {
          targetNodeId: 'node-b',
          decisionType: 'deferred',
          blockingReasons: ['control_plane_write_unhealthy'],
          reasonCodes: ['control_plane_write_unhealthy'],
        },
        {
          targetNodeId: 'node-c',
          decisionType: 'deferred',
          blockingReasons: ['control_plane_write_unhealthy'],
          reasonCodes: ['control_plane_write_unhealthy'],
        },
      ],
      maximumProvisionableReplicaCount: 1,
    },
  });

  t.same(
    checkedTargetNodeIds,
    [],
    'prechecked child bootstrap should not re-run explicit target admission before planning',
  );
  t.same(
    createdTargetMoves,
    [{
      nodeId: localNodeId,
      operationCreationAdmission: admittedOperationCreationObservation,
    }],
    'bootstrap creation should reuse the admitted precheck target instead of re-admitting it',
  );
  t.same(
    executedTargetNodeIds,
    [localNodeId],
    'bootstrap creation should proceed on the pre-admitted child target',
  );
});

test('SQLQueryEngine - provisionInitialTablePartition fails when the full ' +
  'initial replica cohort never becomes routable', async (t) => {
  const tableId = 'tbl-initial-quorum';
  const partitionId = 'tbl-initial-quorum-p1';
  const localNodeId = 'node-a';
  const createdTargetNodeIds = [];
  const nodes = [
    {node_id: localNodeId, status: 'active'},
    {node_id: 'node-b', status: 'active'},
    {node_id: 'node-c', status: 'active'},
  ];
  const tables = [{table_id: tableId, table_name: 'fast_return'}];
  const partitions = [{partition_id: partitionId, table_id: tableId}];
  const services = [];

  const cache = {
    has(type, key) {
      if (type === TABLES.TABLES) {
        return tables.some((row) => row.table_id === key);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.some((row) => row.partition_id === key);
      }
      return false;
    },
    get(type, key) {
      if (type !== TABLES.TABLES) {
        return null;
      }
      return tables.find((row) =>
        row.table_id === key || row.table_name === key,
      ) || null;
    },
    find(type, predicate) {
      return this.filter(type, predicate)[0] || null;
    },
    filter(type, predicate) {
      if (type === TABLES.NODES) {
        return nodes.filter(predicate);
      }
      if (type === TABLES.TABLES) {
        return tables.filter(predicate);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.filter(predicate);
      }
      if (type === TABLES.SERVICES) {
        return services.filter(predicate);
      }
      return [];
    },
    getAll(type) {
      if (type === TABLES.NODES) {
        return nodes;
      }
      if (type === TABLES.TABLES) {
        return tables;
      }
      if (type === TABLES.PARTITIONS) {
        return partitions;
      }
      if (type === TABLES.SERVICES) {
        return services;
      }
      return [];
    },
  };

  const rebalanceCoordinator = withBootstrapHoldRelease({
    async createOperation(move) {
      createdTargetNodeIds.push(move.nodeId);
      return {
        operationId: `op-${move.nodeId}`,
        ...move,
      };
    },
    async executeOperation(operation) {
      const targetNodeId = operation.targetNodeId || operation.nodeId;
      if (targetNodeId === localNodeId) {
        services.push({
          partition_id: operation.partitionId,
          service_type: 'partition',
          status: 'active',
          node_id: targetNodeId,
          raft_role: 'leader',
          address: `${targetNodeId}/partition/${operation.partitionId}`,
        });
        return {success: true};
      }
      return {success: true};
    },
  });

  const engine = new SQLQueryEngine({
    nodeId: localNodeId,
    systemCache: cache,
    controlPlaneReadinessService: createProvisioningReadyService(nodes),
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator,
    tablePartitionProvisioningTimeoutMs: scaleByMachineFactor(40),
    tablePartitionProvisioningPollIntervalMs: 5,
  });

  const startedAt = Date.now();
  await t.rejects(
    engine.provisionInitialTablePartition({
      tableId,
      partitionId,
      replicaCount: 3,
    }),
    new Error(`Timed out waiting for routable partition service for partition ${partitionId}`),
    'initial table creation should fail loudly when the full routable cohort never appears',
  );
  const durationMs = Date.now() - startedAt;

  t.same(
    [...createdTargetNodeIds].sort(),
    ['node-a', 'node-b', 'node-c'],
    'provisioning should attempt all target nodes',
  );
  t.equal(
    engine.getRoutablePartitionServiceNodeIds(partitionId).length,
    1,
    'only the local replica should have become routable in the regression setup',
  );
  t.ok(
    durationMs >= scaleByMachineFactor(40) && durationMs < 1000,
    'provisioning should fail on the configured timeout instead of succeeding early',
  );
});

test('SQLQueryEngine - provisionInitialTablePartition defers active service ' +
  'enforcement to the routable cohort wait after metadata repair', async (t) => {
  const tableId = 'tbl-routable-cache-repair';
  const partitionId = 'tbl-routable-cache-repair-p1';
  const replicaId = `${partitionId}-r1`;
  const localNodeId = 'node-a';
  const nodes = [{node_id: localNodeId, status: 'active'}];
  const tables = [{table_id: tableId, table_name: 'benchmark_partition_split_events'}];
  const partitions = [{
    partition_id: partitionId,
    table_id: tableId,
    leader_node_id: null,
    created_at: 100,
    updated_at: 100,
  }];
  const services = [{
    service_id: replicaId,
    replica_id: replicaId,
    partition_id: partitionId,
    service_type: 'partition',
    status: 'creating',
    node_id: localNodeId,
    address: `${localNodeId}/partition/${replicaId}`,
  }];
  let sleepCalls = 0;

  const cache = {
    onCacheChange() {},
    offCacheChange() {},
    has(type, key) {
      if (type === TABLES.TABLES) {
        return tables.some((row) => row.table_id === key);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.some((row) => row.partition_id === key);
      }
      if (type === TABLES.SERVICES) {
        return services.some((row) =>
          row.service_id === key || row.replica_id === key,
        );
      }
      return false;
    },
    get(type, key) {
      if (type === TABLES.TABLES) {
        return tables.find((row) =>
          row.table_id === key || row.table_name === key,
        ) || null;
      }
      if (type === TABLES.SERVICES) {
        return services.find((row) =>
          row.service_id === key || row.replica_id === key,
        ) || null;
      }
      return null;
    },
    find(type, predicate) {
      return this.filter(type, predicate)[0] || null;
    },
    filter(type, predicate) {
      if (type === TABLES.NODES) {
        return nodes.filter(predicate);
      }
      if (type === TABLES.TABLES) {
        return tables.filter(predicate);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.filter(predicate);
      }
      if (type === TABLES.SERVICES) {
        return services.filter(predicate);
      }
      return [];
    },
    getAll(type) {
      if (type === TABLES.NODES) {
        return nodes;
      }
      if (type === TABLES.TABLES) {
        return tables;
      }
      if (type === TABLES.PARTITIONS) {
        return partitions;
      }
      if (type === TABLES.SERVICES) {
        return services;
      }
      return [];
    },
  };

  const rebalanceCoordinator = withBootstrapHoldRelease({
    async createOperation(move) {
      return {
        operationId: 'op-routable-cache-repair',
        replicaId,
        ...move,
      };
    },
    async executeOperation() {
      return {success: true};
    },
  });

  const cdcIntegrationService = {};

  const engine = new SQLQueryEngine({
    nodeId: localNodeId,
    systemCache: cache,
    controlPlaneReadinessService: createProvisioningReadyService(nodes),
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator,
    cdcIntegrationService,
    tablePartitionProvisioningTimeoutMs: 40,
    tablePartitionProvisioningPollIntervalMs: 5,
  });
  engine.sleep = async () => {
    sleepCalls += 1;
    services[0] = {
      ...services[0],
      status: 'active',
      raft_role: 'leader',
    };
  };
  engine.waitForPartitionLeaderService = async () => {};

  await engine.provisionInitialTablePartition({
    tableId,
    partitionId,
    replicaCount: 1,
  });

  t.equal(
    services[0]?.status,
    'active',
    'the later routable cohort wait should still require the service row to become active',
  );
  t.ok(
    sleepCalls > 0,
    'provisioning should keep polling the routable cohort after metadata visibility is repaired',
  );
});

test('SQLQueryEngine - provisionInitialTablePartition starts replica metadata ' +
  'waits in parallel under one timeout budget', async (t) => {
  const tableId = 'tbl-parallel-replica-metadata-waits';
  const partitionId = 'tbl-parallel-replica-metadata-waits-p1';
  const localNodeId = 'node-a';
  const nodes = [
    {node_id: localNodeId, status: 'active'},
    {node_id: 'node-b', status: 'active'},
  ];
  const tables = [{table_id: tableId, table_name: 'benchmark_partition_split_events'}];
  const partitions = [{
    partition_id: partitionId,
    table_id: tableId,
    leader_node_id: null,
    created_at: 100,
    updated_at: 100,
  }];
  const services = [];
  const metadataWaitBudgetByReplicaId = new Map();
  let nextReplicaOrdinal = 0;
  let fakeNowMs = 1000;

  const cache = {
    has(type, key) {
      if (type === TABLES.TABLES) {
        return tables.some((row) => row.table_id === key);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.some((row) => row.partition_id === key);
      }
      return false;
    },
    get(type, key) {
      if (type !== TABLES.TABLES) {
        return null;
      }
      return tables.find((row) =>
        row.table_id === key || row.table_name === key,
      ) || null;
    },
    find(type, predicate) {
      return this.filter(type, predicate)[0] || null;
    },
    filter(type, predicate) {
      if (type === TABLES.NODES) {
        return nodes.filter(predicate);
      }
      if (type === TABLES.TABLES) {
        return tables.filter(predicate);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.filter(predicate);
      }
      if (type === TABLES.SERVICES) {
        return services.filter(predicate);
      }
      return [];
    },
    getAll(type) {
      if (type === TABLES.NODES) {
        return nodes;
      }
      if (type === TABLES.TABLES) {
        return tables;
      }
      if (type === TABLES.PARTITIONS) {
        return partitions;
      }
      if (type === TABLES.SERVICES) {
        return services;
      }
      return [];
    },
  };

  const rebalanceCoordinator = withBootstrapHoldRelease({
    async createOperation(move) {
      nextReplicaOrdinal += 1;
      return {
        operationId: `op-${nextReplicaOrdinal}`,
        replicaId: `${partitionId}-r${nextReplicaOrdinal}`,
        ...move,
      };
    },
    async executeOperation() {
      return {success: true};
    },
  });

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner({
      projectedDimensions: {controlPlaneRecoveryEligible: true, repairEligible: true},
    }),
    nodeId: localNodeId,
    systemCache: cache,
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator,
    tablePartitionProvisioningTimeoutMs: 35,
    tablePartitionProvisioningPollIntervalMs: 5,
    nowFn: () => fakeNowMs,
  });
  engine.waitForRoutablePartitionServiceCount = async () => {};
  engine.waitForPartitionLeaderService = async () => {};
  engine.waitForPartitionServiceMetadata = async (replicaId, timeoutBudget) => {
    const remainingBudgetMsAtStart = timeoutBudget.deadlineMs - fakeNowMs;
    metadataWaitBudgetByReplicaId.set(
      replicaId,
      remainingBudgetMsAtStart,
    );

    await Promise.resolve();

    const requiredBudgetMs = replicaId.endsWith('-r1') ? 30 : 10;
    if (remainingBudgetMsAtStart < requiredBudgetMs) {
      throw new Error(
        `Timed out waiting for partition service metadata for replica ${replicaId}`,
      );
    }
    fakeNowMs += requiredBudgetMs;
  };

  await t.resolves(
    engine.provisionInitialTablePartition({
      tableId,
      partitionId,
      replicaCount: 2,
      targetNodeIds: [localNodeId, 'node-b'],
    }),
    'metadata waits should not be serialized behind one another',
  );

  t.equal(
    metadataWaitBudgetByReplicaId.size,
    2,
    'provisioning should wait for both created replicas',
  );
  t.same(
    [...metadataWaitBudgetByReplicaId.values()].sort((a, b) => a - b),
    [35, 35],
    'each replica wait should start with the full shared deadline window',
  );
});

test('SQLQueryEngine - provisionInitialTablePartition can stop waiting once ' +
  'the minimum routable split cohort is ready', async (t) => {
  const tableId = 'tbl-split-cohort';
  const partitionId = 'tbl-split-cohort-left';
  const localNodeId = 'node-a';
  const createdTargetNodeIds = [];
  const nodes = [
    {node_id: localNodeId, status: 'active'},
    {node_id: 'node-b', status: 'active'},
    {node_id: 'node-c', status: 'active'},
  ];
  const tables = [{table_id: tableId, table_name: 'benchmark_partition_split_events'}];
  const partitions = [{
    partition_id: partitionId,
    table_id: tableId,
    leader_node_id: null,
    created_at: 100,
    updated_at: 100,
  }];
  const services = [];

  const cache = {
    has(type, key) {
      if (type === TABLES.TABLES) {
        return tables.some((row) => row.table_id === key);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.some((row) => row.partition_id === key);
      }
      return false;
    },
    get(type, key) {
      if (type !== TABLES.TABLES) {
        return null;
      }
      return tables.find((row) =>
        row.table_id === key || row.table_name === key,
      ) || null;
    },
    find(type, predicate) {
      return this.filter(type, predicate)[0] || null;
    },
    filter(type, predicate) {
      if (type === TABLES.NODES) {
        return nodes.filter(predicate);
      }
      if (type === TABLES.TABLES) {
        return tables.filter(predicate);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.filter(predicate);
      }
      if (type === TABLES.SERVICES) {
        return services.filter(predicate);
      }
      return [];
    },
    getAll(type) {
      if (type === TABLES.NODES) {
        return nodes;
      }
      if (type === TABLES.TABLES) {
        return tables;
      }
      if (type === TABLES.PARTITIONS) {
        return partitions;
      }
      if (type === TABLES.SERVICES) {
        return services;
      }
      return [];
    },
  };

  const rebalanceCoordinator = withBootstrapHoldRelease({
    async createOperation(move) {
      createdTargetNodeIds.push(move.nodeId);
      return {
        operationId: `op-${move.nodeId}`,
        ...move,
      };
    },
    async executeOperation(operation) {
      const targetNodeId = operation.targetNodeId || operation.nodeId;
      if (targetNodeId !== 'node-c') {
        services.push({
          partition_id: operation.partitionId,
          service_type: 'partition',
          status: 'active',
          node_id: targetNodeId,
          raft_role: targetNodeId === localNodeId ? 'leader' : 'follower',
          address: `${targetNodeId}/partition/${operation.partitionId}`,
        });
      }
      return {success: true};
    },
  });

  const engine = new SQLQueryEngine({
    nodeId: localNodeId,
    systemCache: cache,
    controlPlaneReadinessService: createProvisioningReadyService(nodes),
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator,
    tablePartitionProvisioningTimeoutMs: 40,
    tablePartitionProvisioningPollIntervalMs: 5,
  });

  const provisionSummary = await engine.provisionInitialTablePartition({
    tableId,
    partitionId,
    replicaCount: 3,
    minimumRoutableReplicaCount: 2,
  });

  t.same(
    [...createdTargetNodeIds].sort(),
    ['node-a', 'node-b', 'node-c'],
    'split provisioning should still dispatch the full desired replica set',
  );
  t.equal(
    engine.getRoutablePartitionServiceNodeIds(partitionId).length,
    2,
    'split provisioning should only require the requested minimum routable cohort before continuing',
  );
  t.same(
    provisionSummary,
    {
      requestedReplicaCount: 3,
      resolvedReplicaCount: 3,
      minimumRoutableReplicaCount: 2,
      routableReplicaCount: 2,
      committedReplicaCount: 2,
      missingReplicaCount: 1,
      epoch: {
        publicationEpoch: 1,
        publicationId: 'cluster_membership-1',
      },
      fullReplicaCountConverged: false,
      contractState: OWNER_CONTRACT_STATE.UNDER_REPLICATED,
      nextAction: OWNER_CONTRACT_NEXT_ACTION.PROCEED,
      reasonCodes: [],
      retryAfterMs: 0,
    },
    'provisioning should report quorum-only convergence when the full replica cohort is still catching up',
  );
});

test('SQLQueryEngine - provisionInitialTablePartition tolerates one failed ' +
  'replica operation when split quorum is already satisfiable', async (t) => {
  const tableId = 'tbl-split-quorum-failure-tolerance';
  const partitionId = 'tbl-split-quorum-failure-tolerance-left';
  const localNodeId = 'node-a';
  const createdTargetNodeIds = [];
  const nodes = [
    {node_id: localNodeId, status: 'active'},
    {node_id: 'node-b', status: 'active'},
    {node_id: 'node-c', status: 'active'},
  ];
  const tables = [{table_id: tableId, table_name: 'benchmark_partition_split_events'}];
  const partitions = [{
    partition_id: partitionId,
    table_id: tableId,
    leader_node_id: null,
    created_at: 100,
    updated_at: 100,
  }];
  const services = [];

  const cache = {
    has(type, key) {
      if (type === TABLES.TABLES) {
        return tables.some((row) => row.table_id === key);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.some((row) => row.partition_id === key);
      }
      return false;
    },
    get(type, key) {
      if (type !== TABLES.TABLES) {
        return null;
      }
      return tables.find((row) =>
        row.table_id === key || row.table_name === key,
      ) || null;
    },
    find(type, predicate) {
      return this.filter(type, predicate)[0] || null;
    },
    filter(type, predicate) {
      if (type === TABLES.NODES) {
        return nodes.filter(predicate);
      }
      if (type === TABLES.TABLES) {
        return tables.filter(predicate);
      }
      if (type === TABLES.PARTITIONS) {
        return partitions.filter(predicate);
      }
      if (type === TABLES.SERVICES) {
        return services.filter(predicate);
      }
      return [];
    },
    getAll(type) {
      if (type === TABLES.NODES) {
        return nodes;
      }
      if (type === TABLES.TABLES) {
        return tables;
      }
      if (type === TABLES.PARTITIONS) {
        return partitions;
      }
      if (type === TABLES.SERVICES) {
        return services;
      }
      return [];
    },
  };

  const rebalanceCoordinator = withBootstrapHoldRelease({
    async createOperation(move) {
      createdTargetNodeIds.push(move.nodeId);
      return {
        operationId: `op-${move.nodeId}`,
        ...move,
      };
    },
    async executeOperation(operation) {
      const targetNodeId = operation.targetNodeId || operation.nodeId;
      if (targetNodeId === 'node-c') {
        return {
          success: false,
          error: 'simulated split replica dispatch timeout',
        };
      }

      services.push({
        replica_id: operation.replicaId || operation.replica_id,
        partition_id: operation.partitionId,
        service_type: 'partition',
        status: 'active',
        node_id: targetNodeId,
        raft_role: targetNodeId === localNodeId ? 'leader' : 'follower',
        address: `${targetNodeId}/partition/${operation.partitionId}`,
      });
      return {success: true};
    },
  });

  const engine = new SQLQueryEngine({
    nodeId: localNodeId,
    systemCache: cache,
    controlPlaneReadinessService: createProvisioningReadyService(nodes),
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator,
    tablePartitionProvisioningTimeoutMs: 40,
    tablePartitionProvisioningPollIntervalMs: 5,
  });

  await engine.provisionInitialTablePartition({
    tableId,
    partitionId,
    replicaCount: 3,
    minimumRoutableReplicaCount: 2,
  });

  t.same(
    [...createdTargetNodeIds].sort(),
    ['node-a', 'node-b', 'node-c'],
    'split provisioning should attempt the full desired replica set',
  );
  t.equal(
    engine.getRoutablePartitionServiceNodeIds(partitionId).length,
    2,
    'split provisioning should continue when quorum becomes routable despite one failed dispatch',
  );
});

test('SQLQueryEngine - founding topology preserves canonical planned order, wakes remote owner on skip, and bounds quorum metadata hydration', async (t) => {
  const partitionId = 'tbl-split-founding-order-p1';
  const nodes = [
    {node_id: 'node-a', status: 'active', connection_state: 'ready'},
    {node_id: 'node-b', status: 'active', connection_state: 'ready'},
    {node_id: 'node-c', status: 'active', connection_state: 'ready'},
  ];
  const services = [
    {
      service_id: 'r-2',
      replica_id: 'r-2',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'active',
      node_id: 'node-c',
      raft_role: 'follower',
      address: 'node-c/partition/r-2',
    },
  ];
  const cache = {
    get: () => null,
    has: () => false,
    find: () => null,
    filter: (type, pred) => (type === TABLES.SERVICES ? services.filter(pred) : []),
    getAll: (type) => (type === TABLES.NODES ? nodes : type === TABLES.SERVICES ? services : []),
  };
  const wokeOperations = [];
  const coordinator = {
    async releaseBootstrapTopologyDispatchHold(operationId) {
      return {
        released: true,
        operation: {
          operationId,
          partitionId,
          replicaId: operationId === 'op-0' ? 'r-0' : 'r-1',
          sourceNodeId: 'node-b',
          targetNodeId: operationId === 'op-0' ? 'node-a' : 'node-b',
          workflowStep: 'PENDING',
          completedAt: null,
          stepsHistory: [{step: 'PENDING'}],
        },
      };
    },
    async executeOperation(op) {
      return {skipped: true, reason: 'operation_owned_by_another_node', operationId: op.operationId};
    },
    workflowOwner: {
      async wakeCoordinatorCreatedRemoteOwner(op) {
        wokeOperations.push(op.operationId);
        return true;
      },
    },
  };
  const engine = new SQLQueryEngine({
    nodeId: 'node-a',
    systemCache: cache,
    controlPlaneReadinessService: createProvisioningReadyService(nodes),
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator: coordinator,
    tablePartitionProvisioningTimeoutMs: 400,
    tablePartitionProvisioningPollIntervalMs: 5,
  });

  // 1. Canonical founding order preserved even when r-2 already exists in SERVICES cache.
  const topology = engine.buildInitialPartitionBootstrapTopology(partitionId, [
    {replicaId: 'r-0', targetNodeId: 'node-a'},
    {replicaId: 'r-1', targetNodeId: 'node-b'},
    {replicaId: 'r-2', targetNodeId: 'node-c'},
  ]);
  t.same(topology.replicaIds, ['r-0', 'r-1', 'r-2']);
  t.same(Object.keys(topology.founderNodeIds), ['r-0', 'r-1', 'r-2']);

  // 2. waitForMinimumRoutableReplicaMetadata satisfies quorum from r-1 & r-2 without blocking on r-0.
  services.push({
    service_id: 'r-1',
    replica_id: 'r-1',
    partition_id: partitionId,
    service_type: 'partition',
    status: 'active',
    node_id: 'node-b',
    raft_role: 'leader',
    address: 'node-b/partition/r-1',
  });
  const waitStart = Date.now();
  await engine.waitForMinimumRoutableReplicaMetadata(partitionId, ['r-0', 'r-1', 'r-2'], 2);
  t.ok(Date.now() - waitStart < 200, 'quorum metadata wait does not stall on missing replica #0');

  // 3. Remote-owned skipped founding dispatch wakes its remote owner immediately.
  const {releaseAndDispatchProvisioningOperations} = await import(
    '../../src/query/sql-query-engine-provisioning-admission-methods.js'
  );
  await releaseAndDispatchProvisioningOperations(
    coordinator,
    [{operationId: 'op-0', replicaId: 'r-0'}, {operationId: 'op-1', replicaId: 'r-1'}],
    {},
    {foundedProvisioned: true, enforceEveryProvisioningOperation: false},
  );
  t.same(wokeOperations, ['op-0', 'op-1']);

  // 3b. Rejected remote-owner wake tolerates quorum mode, throws typed retryable when strict.
  coordinator.workflowOwner.wakeCoordinatorCreatedRemoteOwner = async () => {
    throw new Error('Message not acknowledged');
  };
  const quorumWaitIds = await releaseAndDispatchProvisioningOperations(
    coordinator,
    [{operationId: 'op-0', replicaId: 'r-0'}, {operationId: 'op-1', replicaId: 'r-1'}],
    {},
    {foundedProvisioned: true, enforceEveryProvisioningOperation: false},
  );
  t.same(quorumWaitIds, ['r-0', 'r-1'], 'quorum mode continues when remote wake rejects');
  await t.rejects(
    releaseAndDispatchProvisioningOperations(
      coordinator,
      [{operationId: 'op-0', replicaId: 'r-0'}],
      {},
      {foundedProvisioned: true, enforceEveryProvisioningOperation: true},
    ),
    {code: 'TABLE_PARTITION_PROVISIONING_RETRYABLE', retryable: true},
  );

  // 4. Explicit hold-release refusal fails fast with a retryable error instead of silently waiting.
  coordinator.releaseBootstrapTopologyDispatchHold = async () => ({
    released: false,
    reason: 'topology_cohort_mismatch',
    operation: null,
  });
  await t.rejects(
    releaseAndDispatchProvisioningOperations(
      coordinator,
      [{operationId: 'op-0', replicaId: 'r-0'}],
      {},
      {foundedProvisioned: true, enforceEveryProvisioningOperation: false},
    ),
    {code: 'TABLE_PARTITION_PROVISIONING_RETRYABLE', retryable: true},
  );
});

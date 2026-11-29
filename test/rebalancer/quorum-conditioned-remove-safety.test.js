import {
  buildInitiatedDeliveryEnvelope,
  commitRemoveSafetyStep,
} from './quorum-conditioned-remove-safety-tail-fixture-builders.js';
/**
 * RebalanceCoordinator critical REMOVE safety checks.
 */

import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {WORKFLOW_STEP, NODE_STATE} from '../../src/constants/index.js';
import {
  CONTROL_PLANE_PARTICIPATION_KIND,
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
  OperationType,
  createOperation,
} from '../../src/rebalancer/replica-status.js';
import {
  REBALANCER_SKIP_REASON,
  REBALANCE_COORDINATOR_DEFER_REASON,
} from '../../src/rebalancer/rebalancer-constants.js';
import {
  ReplicaOperationReason,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  buildMockPolicyAuthorityWitness,
  createMockPolicyService,
  createObservationOnlyMutationPort,
  createTestCoordinator as createBaseTestCoordinator,
} from './test-helpers.js';
import {registerQuorumConditionedRemoveSafetyDeferredDispatchTests} from './quorum-conditioned-remove-safety-deferred-dispatch-test-cases.js';
import {registerQuorumConditionedRemoveSafetyTailTests} from './quorum-conditioned-remove-safety-tail-test-cases.js';

let removeSafetyOpSeq = 0;

function createTestCoordinator(options = {}) {
  const coordinator = createBaseTestCoordinator(options);
  coordinator.createOperation = async (move) => {
    const partitionId = move.partitionId ?? move.entityId;
    const entityType = move.entityType || 'partition';
    const entityId = move.entityId || partitionId;
    await coordinator.ensureEntityAddLikeCreateLaneAvailable({
      move,
      normalizedMoveType: move.type,
      entityType,
      entityId,
      partitionId,
    });
    const isReplace = move.type === OperationType.REPLACE;
    const sourceReplicaId = isReplace ? move.replicaId || null : null;
    const replicaId = isReplace ?
      await coordinator.allocateCanonicalReplicaId({
        partitionId,
        entityType: move.entityType || 'partition',
        entityId: move.entityId || partitionId,
        excludeReplicaIds: sourceReplicaId ? [sourceReplicaId] : [],
      }) :
      move.replicaId || null;
    removeSafetyOpSeq += 1;
    const operation = createOperation({
      operationId:
        move.operationIntentId ||
        `op-qrs-${partitionId}-${removeSafetyOpSeq}`,
      type: move.type,
      partitionId,
      sourceNodeId: isReplace ?
        move.sourceNodeId || coordinator.nodeId :
        coordinator.nodeId,
      targetNodeId: move.nodeId,
      replicaId,
      sourceReplicaId,
    });
    operation.entityType = move.entityType || 'partition';
    operation.entityId = move.entityId || partitionId;
    await coordinator.repository.persistNewOperation(operation);
    return operation;
  };
  return coordinator;
}

const OWNER_READ_PARTICIPATION_KIND =
  CONTROL_PLANE_PARTICIPATION_KIND.REPLICA_OPERATION_OWNER_READ;
const REMOVE_SAFETY_DECISION_DIMENSION =
  CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE;
const TEST_PUBLICATION_STATUS_ACK_PENDING = 'ACK_PENDING';
const TEST_PUBLICATION_STATUS_PUBLISHED = 'PUBLISHED';
const TEST_PARTITIONS_TABLE_NAME = 'partitions';

function createReadyNode(nodeId) {
  return {
    node_id: nodeId,
    status: NODE_STATE.ACTIVE,
    connection_state: NODE_STATE.READY,
    ready_lease_expires_at: Date.now() + 60000,
  };
}

function createCriticalPartitionServiceRow({
  partitionId,
  replicaId,
  nodeId,
  raftRole,
}) {
  return {
    service_id: replicaId,
    replica_id: replicaId,
    partition_id: partitionId,
    node_id: nodeId,
    service_type: 'partition',
    status: 'active',
    raft_role: raftRole,
    address: `${nodeId}/partition/${replicaId}`,
  };
}

function createCriticalPartitionRow({
  partitionId,
  leaderNodeId,
}) {
  return {
    partition_id: partitionId,
    leader_node_id: leaderNodeId,
  };
}

function installAuthoritativeServicesRead(coordinator, rowsProvider) {
  const gateway = coordinator.controlPlaneSystemTableGateway;
  const originalReadAuthoritativeRows =
    gateway.readAuthoritativeRows.bind(gateway);
  gateway.readAuthoritativeRows = async (
    tableName,
    sql,
    params = [],
    options = {},
  ) => {
    if (tableName === 'services' &&
        String(sql).includes(
          'WHERE service_type = ? AND partition_id = ?',
        )) {
      const rows = typeof rowsProvider === 'function' ?
        rowsProvider(params[1]) :
        rowsProvider;
      return {
        success: true,
        source: 'owner_rpc_lane',
        rowSetComplete: true,
        readAuthorityWitness: buildMockPolicyAuthorityWitness('services-p1'),
        rows: Array.isArray(rows) ?
          rows.map((row) => ({...row})) :
          [],
      };
    }
    return originalReadAuthoritativeRows(
      tableName,
      sql,
      params,
      options,
    );
  };
}

test('RebalanceCoordinator - blocks REMOVE that drops critical voter quorum', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});

  const deliveries = [];
  const coordinator = createTestCoordinator({
    nodeId: 'seed-node',
    enableTimeouts: false,
    messageRouter: {
      deliver: async () => {
        deliveries.push('deliver');
        return buildDeliveryEnvelope({acknowledged: true}, {status: 'completed'});
      },
      getConnectionState: () => 'connected',
      pingNode: async () => true,
      isOutboundQueueAvailable: () => true,
    },
    tablePolicyService: createMockPolicyService({
      getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 3}),
    }),
    cacheData: {
      nodes: [
        createReadyNode('node-a'),
        createReadyNode('node-b'),
        createReadyNode('node-c'),
      ],
      services: [
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r1',
          nodeId: 'node-a',
          raftRole: 'leader',
        }),
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r2',
          nodeId: 'node-b',
          raftRole: 'follower',
        }),
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r3',
          nodeId: 'node-c',
          raftRole: 'follower',
        }),
      ],
    },
  });

  coordinator.initialize();
  try {
    const operation = await coordinator.createOperation({
      type: OperationType.REMOVE,
      partitionId: 'nodes-p1',
      nodeId: 'node-a',
      replicaId: 'nodes-p1-r1',
    });

    const result = await coordinator.executeOperation(operation);

    t.equal(result.success, false, 'should fail unsafe remove');
    t.match(
      result.error,
      /below minimum/,
      'should report quorum safety violation',
    );
    t.equal(deliveries.length, 0, 'should not dispatch unsafe operation');
  } finally {
    await coordinator.shutdown();
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
});

test('RebalanceCoordinator - logs quorum safety block as warning, not error', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});

  const coordinator = createTestCoordinator({
    nodeId: 'seed-node',
    enableTimeouts: false,
    messageRouter: {
      deliver: async () => (buildDeliveryEnvelope({acknowledged: true}, {status: 'completed'})),
      getConnectionState: () => 'connected',
      pingNode: async () => true,
      isOutboundQueueAvailable: () => true,
    },
    tablePolicyService: createMockPolicyService({
      getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 3}),
    }),
    cacheData: {
      nodes: [
        createReadyNode('node-a'),
        createReadyNode('node-b'),
        createReadyNode('node-c'),
      ],
      services: [
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r1',
          nodeId: 'node-a',
          raftRole: 'leader',
        }),
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r2',
          nodeId: 'node-b',
          raftRole: 'follower',
        }),
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r3',
          nodeId: 'node-c',
          raftRole: 'follower',
        }),
      ],
    },
  });

  const warningLogs = [];
  const errorLogs = [];
  coordinator.logger = {
    ...coordinator.logger,
    warn: (...args) => warningLogs.push(args),
    error: (...args) => errorLogs.push(args),
  };

  coordinator.initialize();
  try {
    const operation = await coordinator.createOperation({
      type: OperationType.REMOVE,
      partitionId: 'nodes-p1',
      nodeId: 'node-a',
      replicaId: 'nodes-p1-r1',
    });

    const result = await coordinator.executeOperation(operation);

    t.equal(result.success, false, 'unsafe remove should still be blocked');
    t.equal(errorLogs.length, 0, 'policy-blocked remove should not log as error');
    t.ok(warningLogs.length > 0, 'policy-blocked remove should log a warning');
  } finally {
    await coordinator.shutdown();
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
});

test('RebalanceCoordinator - lower-case remove preflight respects safety policy', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});

  const coordinator = createTestCoordinator({
    nodeId: 'seed-node',
    enableTimeouts: false,
    tablePolicyService: createMockPolicyService({
      getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 3}),
    }),
    cacheData: {
      nodes: [
        createReadyNode('node-a'),
        createReadyNode('node-b'),
        createReadyNode('node-c'),
      ],
      services: [
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r1',
          nodeId: 'node-a',
          raftRole: 'leader',
        }),
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r2',
          nodeId: 'node-b',
          raftRole: 'follower',
        }),
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r3',
          nodeId: 'node-c',
          raftRole: 'follower',
        }),
      ],
    },
  });

  coordinator.initialize();
  try {
    const safetyError = await coordinator.getMoveSafetyError({
      type: 'remove',
      partitionId: 'nodes-p1',
      entityType: 'partition',
      entityId: 'nodes-p1',
      nodeId: 'node-a',
      replicaId: 'nodes-p1-r1',
    });

    t.match(
      safetyError,
      /below minimum/,
      'lower-case remove preflight should block unsafe critical remove',
    );
  } finally {
    await coordinator.shutdown();
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
});

test('RebalanceCoordinator - normalizes object error payloads for safety-blocked failures',
  async (t) => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});

    const coordinator = createTestCoordinator({
      nodeId: 'seed-node',
      enableTimeouts: false,
      messageRouter: {
        deliver: async () => (buildDeliveryEnvelope({acknowledged: true}, {
          status: 'failed',
          error: {
            message:
              'Critical partition custom-p1 would drop voter-ready replicas below minimum (2/3)',
          },
        })),
        getConnectionState: () => 'connected',
        pingNode: async () => true,
        isOutboundQueueAvailable: () => true,
      },
      tablePolicyService: createMockPolicyService({
        getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 3}),
      }),
      cacheData: {
        nodes: [
          createReadyNode('node-a'),
          createReadyNode('node-b'),
          createReadyNode('node-c'),
        ],
        services: [
          createCriticalPartitionServiceRow({
            partitionId: 'custom-p1',
            replicaId: 'custom-p1-r1',
            nodeId: 'node-a',
            raftRole: 'leader',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'custom-p1',
            replicaId: 'custom-p1-r2',
            nodeId: 'node-b',
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'custom-p1',
            replicaId: 'custom-p1-r3',
            nodeId: 'node-c',
            raftRole: 'follower',
          }),
        ],
      },
    });

    const warningLogs = [];
    const errorLogs = [];
    coordinator.logger = {
      ...coordinator.logger,
      warn: (...args) => warningLogs.push(args),
      error: (...args) => errorLogs.push(args),
    };

    coordinator.initialize();
    try {
      const operation = await coordinator.createOperation({
        type: OperationType.REMOVE,
        partitionId: 'custom-p1',
        nodeId: 'node-a',
        replicaId: 'custom-p1-r1',
      });

      const result = await coordinator.executeOperation(operation);

      t.equal(result.success, false, 'execution should fail');
      t.match(
        result.error,
        /would drop voter-ready replicas below minimum/,
        'error should be normalized to safety string',
      );
      t.equal(errorLogs.length, 0, 'safety-blocked failure should not log as error');
      t.ok(warningLogs.length > 0, 'safety-blocked failure should log as warning');
    } finally {
      await coordinator.shutdown();
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
    }
  });

test('RebalanceCoordinator - normalizes errorMessage payloads for safety-blocked failures',
  async (t) => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});

    const coordinator = createTestCoordinator({
      nodeId: 'seed-node',
      enableTimeouts: false,
      messageRouter: {
        deliver: async () => (buildDeliveryEnvelope({acknowledged: true}, {
          status: 'failed',
          error: {
            errorMessage:
              'Critical partition custom-p1 would drop voter-ready replicas below minimum (2/3)',
          },
        })),
        getConnectionState: () => 'connected',
        pingNode: async () => true,
        isOutboundQueueAvailable: () => true,
      },
      tablePolicyService: createMockPolicyService({
        getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 3}),
      }),
      cacheData: {
        nodes: [
          createReadyNode('node-a'),
          createReadyNode('node-b'),
          createReadyNode('node-c'),
        ],
        services: [
          createCriticalPartitionServiceRow({
            partitionId: 'custom-p1',
            replicaId: 'custom-p1-r1',
            nodeId: 'node-a',
            raftRole: 'leader',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'custom-p1',
            replicaId: 'custom-p1-r2',
            nodeId: 'node-b',
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'custom-p1',
            replicaId: 'custom-p1-r3',
            nodeId: 'node-c',
            raftRole: 'follower',
          }),
        ],
      },
    });

    const warningLogs = [];
    const errorLogs = [];
    coordinator.logger = {
      ...coordinator.logger,
      warn: (...args) => warningLogs.push(args),
      error: (...args) => errorLogs.push(args),
    };

    coordinator.initialize();
    try {
      const operation = await coordinator.createOperation({
        type: OperationType.REMOVE,
        partitionId: 'custom-p1',
        nodeId: 'node-a',
        replicaId: 'custom-p1-r1',
      });

      const result = await coordinator.executeOperation(operation);

      t.equal(result.success, false, 'execution should fail');
      t.match(
        result.error,
        /would drop voter-ready replicas below minimum/,
        'error should be normalized from errorMessage field',
      );
      t.equal(errorLogs.length, 0, 'safety-blocked failure should not log as error');
      t.ok(warningLogs.length > 0, 'safety-blocked failure should log as warning');
    } finally {
      await coordinator.shutdown();
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
    }
  });

test('RebalanceCoordinator - allows REMOVE when projected quorum remains safe', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});

  const deliveries = [];
  const coordinator = createTestCoordinator({
    nodeId: 'seed-node',
    enableTimeouts: false,
    messageRouter: {
      deliver: async () => {
        deliveries.push('deliver');
        return buildDeliveryEnvelope({acknowledged: true}, {status: 'completed'});
      },
      getConnectionState: () => 'connected',
      pingNode: async () => true,
      isOutboundQueueAvailable: () => true,
    },
    tablePolicyService: createMockPolicyService({
      getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 2}),
    }),
    cacheData: {
      nodes: [
        createReadyNode('node-a'),
        createReadyNode('node-b'),
        createReadyNode('node-c'),
      ],
      services: [
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r1',
          nodeId: 'node-a',
          raftRole: 'leader',
        }),
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r2',
          nodeId: 'node-b',
          raftRole: 'follower',
        }),
        createCriticalPartitionServiceRow({
          partitionId: 'nodes-p1',
          replicaId: 'nodes-p1-r3',
          nodeId: 'node-c',
          raftRole: 'follower',
        }),
      ],
    },
  });

  coordinator.initialize();
  try {
    const move = {
      type: OperationType.REMOVE,
      partitionId: 'nodes-p1',
      nodeId: 'node-a',
      replicaId: 'nodes-p1-r1',
    };
    t.equal(await coordinator.getMoveSafetyError({...move, entityType: 'partition',
      entityId: move.partitionId}), null, 'prospective safety admits the unsaved safe REMOVE');
    const operation = await coordinator.createOperation(move);

    const result = await coordinator.executeOperation(operation);

    t.equal(result.success, true, 'should allow safe remove');
    t.equal(deliveries.length, 1, 'should dispatch safe operation');
  } finally {
    await coordinator.shutdown();
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
});

test('RebalanceCoordinator - defers REPLACE remove until replacement is voter-ready',
  async (t) => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});

    const deliveries = [];
    const coordinator = createTestCoordinator({
      nodeId: 'node-d',
      enableTimeouts: false,
      messageRouter: {
        deliver: async (_target, payload, options) => {
          deliveries.push('deliver');
          return buildInitiatedDeliveryEnvelope(payload, options);
        },
        getConnectionState: () => 'connected',
        pingNode: async () => true,
        isOutboundQueueAvailable: () => true,
      },
      tablePolicyService: createMockPolicyService({
        getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 2}),
      }),
      cacheData: {
        nodes: [
          createReadyNode('node-a'),
          createReadyNode('node-b'),
          createReadyNode('node-c'),
          createReadyNode('node-d'),
        ],
        services: [
          createCriticalPartitionServiceRow({
            partitionId: 'nodes-p1',
            replicaId: 'nodes-p1-r1',
            nodeId: 'node-a',
            raftRole: 'leader',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'nodes-p1',
            replicaId: 'nodes-p1-r2',
            nodeId: 'node-b',
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'nodes-p1',
            replicaId: 'nodes-p1-r3',
            nodeId: 'node-c',
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'nodes-p1',
            replicaId: 'nodes-p1-r4',
            nodeId: 'node-d',
            raftRole: 'learner',
          }),
        ],
      },
    });

    coordinator.initialize();
    try {
      const operation = await coordinator.createOperation({
        type: OperationType.REPLACE,
        partitionId: 'nodes-p1',
        nodeId: 'node-d',
        sourceNodeId: 'node-a',
        replicaId: 'nodes-p1-r1',
      });

      await commitRemoveSafetyStep(coordinator, operation, WORKFLOW_STEP.ACTIVE,
        'nodes-p1-r4');

      const result = await coordinator.executeOperation(operation);

      t.equal(result.success, false,
        'REPLACE remove should not dispatch while replacement is learner');
      t.equal(result.skipped, true,
        'REPLACE remove learner safety block should be deferred');
      t.equal(result.reason, REBALANCER_SKIP_REASON.SAFETY_BLOCKED,
        'defer should return canonical safety blocked reason code');
      t.equal(
        result.deferReason,
        REBALANCE_COORDINATOR_DEFER_REASON
          .REPLACE_REMOVE_SAFETY_BLOCKED,
        'defer should report canonical replace-remove safety reason',
      );
      t.match(result.error, /replacement replica/i,
        'defer should mention replacement readiness requirement');
      t.equal(deliveries.length, 0, 'should not dispatch blocked REPLACE remove');
      t.equal(operation.workflowStep, WORKFLOW_STEP.ACTIVE,
        'deferred remove should keep REPLACE in ACTIVE remove phase');

      const replacementRow = coordinator.systemTableCache.get(
        'services',
        'nodes-p1-r4',
      );
      t.ok(replacementRow, 'replacement replica row should exist in cache');
      replacementRow.raft_role = 'follower';

      const retryResult = await coordinator.executeOperation(operation);
      t.equal(retryResult.success, true,
        'remove should dispatch once replacement becomes voter-ready');
      t.equal(deliveries.length, 1,
        'remove dispatch should proceed after learner promotion');
      t.equal(operation.workflowStep, WORKFLOW_STEP.STOPPING,
        'dispatched remove phase should transition operation into STOPPING');
    } finally {
      await coordinator.shutdown();
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
    }
  });

test('RebalanceCoordinator - defers over-replicated REMOVE until quorum is voter-ready',
  async (t) => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});

    const deliveries = [];
    const coordinator = createTestCoordinator({
      nodeId: 'node-d',
      enableTimeouts: false,
      messageRouter: {
        deliver: async (_target, payload, options) => {
          deliveries.push('deliver');
          return buildInitiatedDeliveryEnvelope(payload, options);
        },
        getConnectionState: () => 'connected',
        pingNode: async () => true,
        isOutboundQueueAvailable: () => true,
      },
      tablePolicyService: createMockPolicyService({
        getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 3}),
      }),
      cacheData: {
        nodes: [
          createReadyNode('node-a'),
          createReadyNode('node-b'),
          createReadyNode('node-c'),
          createReadyNode('node-d'),
        ],
        services: [
          createCriticalPartitionServiceRow({
            partitionId: 'nodes-p1',
            replicaId: 'nodes-p1-r1',
            nodeId: 'node-a',
            raftRole: 'leader',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'nodes-p1',
            replicaId: 'nodes-p1-r2',
            nodeId: 'node-b',
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'nodes-p1',
            replicaId: 'nodes-p1-r3',
            nodeId: 'node-c',
            raftRole: 'learner',
          }),
          createCriticalPartitionServiceRow({
            partitionId: 'nodes-p1',
            replicaId: 'nodes-p1-r4',
            nodeId: 'node-d',
            raftRole: 'follower',
          }),
        ],
      },
    });

    coordinator.initialize();
    try {
      const operation = await coordinator.createOperation({
        type: OperationType.REMOVE,
        partitionId: 'nodes-p1',
        nodeId: 'node-d',
        replicaId: 'nodes-p1-r4',
      });

      const result = await coordinator.executeOperation(operation);

      t.equal(result.success, false,
        'over-replicated REMOVE should not dispatch while the remaining quorum is still below voter-ready minimum');
      t.equal(result.skipped, true,
        'over-replicated REMOVE safety block should be deferred');
      t.equal(result.reason, REBALANCER_SKIP_REASON.SAFETY_BLOCKED,
        'defer should return canonical safety blocked reason code');
      t.equal(
        result.deferReason,
        REBALANCE_COORDINATOR_DEFER_REASON
          .REMOVE_SAFETY_BLOCKED,
        'defer should report canonical remove safety reason',
      );
      t.match(result.error, /below minimum/,
        'defer should preserve the quorum safety explanation');
      t.equal(deliveries.length, 0,
        'should not dispatch blocked REMOVE while quorum is still converging');
      t.equal(operation.workflowStep, WORKFLOW_STEP.SENDING,
        'deferred REMOVE should stay in dispatch phase for retry');

      const recoveringReplica = coordinator.systemTableCache.get(
        'services',
        'nodes-p1-r3',
      );
      t.ok(recoveringReplica, 'recovering replica row should exist in cache');
      recoveringReplica.raft_role = 'follower';

      const retryResult = await coordinator.executeOperation(operation);
      t.equal(retryResult.success, true,
        'REMOVE should dispatch once quorum remains safe after trimming the extra replica');
      t.equal(deliveries.length, 1,
        'remove dispatch should proceed after the temporary learner becomes voter-ready');
      t.equal(operation.workflowStep, WORKFLOW_STEP.STOPPING,
        'dispatched REMOVE should transition into STOPPING');
    } finally {
      await coordinator.shutdown();
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
    }
  });

test('RebalanceCoordinator - defers critical REPLACE source removal until owner-read recovery eligibility is ready',
  async (t) => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});

    const PARTITION_ID = 'nodes-p1';
    const TARGET_NODE_ID = 'node-d';
    let ownerReadServeReady = false;
    const coordinator = createTestCoordinator({
      nodeId: TARGET_NODE_ID,
      enableTimeouts: false,
      readinessFixture: {callbacks: {
        getNodeReadinessSync(nodeId) {
          return {
            nodeId,
            dimensions: {
              controlPlaneRecoveryEligible: true,
              repairEligible: true,
              serveEligible: true,
            },
          };
        },
        getControlPlaneParticipationSync(nodeId, options = {}) {
          if (nodeId === TARGET_NODE_ID &&
              options?.partitionId === PARTITION_ID &&
              options?.participationKind === OWNER_READ_PARTICIPATION_KIND &&
              options?.decisionDimension ===
                REMOVE_SAFETY_DECISION_DIMENSION) {
            return {
              eligible: ownerReadServeReady,
            };
          }
          return {
            eligible: true,
          };
        },
      }},
      tablePolicyService: createMockPolicyService({
        getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 3}),
      }),
      cacheData: {
        nodes: [
          createReadyNode('node-a'),
          createReadyNode('node-b'),
          createReadyNode('node-c'),
          createReadyNode(TARGET_NODE_ID),
        ],
        services: [
          createCriticalPartitionServiceRow({
            partitionId: PARTITION_ID,
            replicaId: `${PARTITION_ID}-r1`,
            nodeId: 'node-a',
            raftRole: 'leader',
          }),
          createCriticalPartitionServiceRow({
            partitionId: PARTITION_ID,
            replicaId: `${PARTITION_ID}-r2`,
            nodeId: 'node-b',
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: PARTITION_ID,
            replicaId: `${PARTITION_ID}-r3`,
            nodeId: 'node-c',
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: PARTITION_ID,
            replicaId: `${PARTITION_ID}-r4`,
            nodeId: TARGET_NODE_ID,
            raftRole: 'follower',
          }),
        ],
      },
    });

    coordinator.initialize();
    try {
      const operation = await coordinator.createOperation({
        type: OperationType.REPLACE,
        partitionId: PARTITION_ID,
        nodeId: TARGET_NODE_ID,
        sourceNodeId: 'node-a',
        replicaId: `${PARTITION_ID}-r1`,
      });

      await commitRemoveSafetyStep(coordinator, operation, WORKFLOW_STEP.ACTIVE,
        `${PARTITION_ID}-r4`);

      const blockedEvaluation =
        await coordinator.workflowOwner.evaluateRemoveSafety(operation);

      t.equal(
        blockedEvaluation.deferReason,
        REBALANCE_COORDINATOR_DEFER_REASON
          .REPLACE_REMOVE_SAFETY_BLOCKED,
        'critical REPLACE remove should surface the canonical replace-remove defer reason while owner-read recovery eligibility is still blocked on the target',
      );
      t.equal(
        blockedEvaluation.error !== null,
        true,
        'critical REPLACE remove should stay deferred until the owner-read gate clears',
      );
      t.match(
        blockedEvaluation.error,
        /replacement replica/i,
        'the defer should still point at the replacement readiness requirement',
      );

      ownerReadServeReady = true;

      const retryEvaluation =
        await coordinator.workflowOwner.evaluateRemoveSafety(operation);

      t.equal(
        retryEvaluation.error,
        null,
        'critical REPLACE remove should become safe once owner-read recovery eligibility becomes ready',
      );
      t.equal(
        retryEvaluation.deferReason,
        null,
        'no defer reason should remain once the owner-read gate opens',
      );
    } finally {
      await coordinator.shutdown();
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
    }
  });

test('RebalanceCoordinator - dispatches priority REPLACE source removal while external serve eligibility is closed',
  async (t) => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});

    const PARTITION_ID = 'replica_operations-p1';
    const SOURCE_NODE_ID = 'node-a';
    const SECONDARY_NODE_ID = 'node-b';
    const TERTIARY_NODE_ID = 'node-c';
    const TARGET_NODE_ID = 'node-d';
    const SOURCE_REPLICA_ID = `${PARTITION_ID}-r1`;
    const SECONDARY_REPLICA_ID = `${PARTITION_ID}-r2`;
    const TERTIARY_REPLICA_ID = `${PARTITION_ID}-r3`;
    const TARGET_REPLICA_ID = `${PARTITION_ID}-r4`;
    const deliveries = [];

    const coordinator = createTestCoordinator({
      nodeId: TARGET_NODE_ID,
      enableTimeouts: false,
      messageRouter: {
        deliver: async (_target, payload, options) => {
          deliveries.push('deliver');
          return buildInitiatedDeliveryEnvelope(payload, options);
        },
        getConnectionState: () => 'connected',
        pingNode: async () => true,
        isOutboundQueueAvailable: () => true,
      },
      readinessFixture: {callbacks: {
        getNodeReadinessSync(nodeId) {
          return {
            nodeId,
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
              [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
              [CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE]: false,
            },
          };
        },
        getControlPlaneParticipationSync(nodeId, options = {}) {
          if (nodeId !== TARGET_NODE_ID) {
            return {
              eligible: true,
            };
          }
          return {
            eligible:
              options?.participationKind === OWNER_READ_PARTICIPATION_KIND &&
              options?.decisionDimension === REMOVE_SAFETY_DECISION_DIMENSION,
          };
        },
        async getPriorityRecoveryPlanningAnswerForOwnerRead(nodeId) {
          return this.getPriorityRecoveryPlanningAnswerSync(nodeId);
        },
        async getPriorityRecoveryPlanningSnapshotBestEffort(nodeId) {
          return this.getPriorityRecoveryPlanningAnswerSync(nodeId);
        },
        getPriorityRecoveryPlanningAnswerSync(nodeId) {
          return {
            publishedActiveNodeIdsPresent: true,
            publishedActiveNodeIds: Object.freeze([
              SOURCE_NODE_ID,
              SECONDARY_NODE_ID,
              TERTIARY_NODE_ID,
              TARGET_NODE_ID,
            ]),
            recoveryActiveNodeIds: Object.freeze([
              SOURCE_NODE_ID,
              SECONDARY_NODE_ID,
              TERTIARY_NODE_ID,
              TARGET_NODE_ID,
            ]),
            projectedServingNodeIds: Object.freeze([
              SOURCE_NODE_ID,
              SECONDARY_NODE_ID,
              TERTIARY_NODE_ID,
              TARGET_NODE_ID,
            ]),
            locallyEligibleNodeIds: Object.freeze([
              SOURCE_NODE_ID,
              SECONDARY_NODE_ID,
              TERTIARY_NODE_ID,
              TARGET_NODE_ID,
            ]),
            publishedMembershipIncludesTargetNode: nodeId === TARGET_NODE_ID,
            priorityPartitionSummary: Object.freeze({
              satisfied: true,
              requiredDistinctNodeCount: 3,
            }),
          };
        },
      }},
      tablePolicyService: createMockPolicyService({
        getPolicyForPartition: () => ({targetReplicaCount: 3, minReplicaCount: 3}),
      }),
      cacheData: {
        nodes: [
          createReadyNode(SOURCE_NODE_ID),
          createReadyNode(SECONDARY_NODE_ID),
          createReadyNode(TERTIARY_NODE_ID),
          createReadyNode(TARGET_NODE_ID),
        ],
        services: [
          createCriticalPartitionServiceRow({
            partitionId: PARTITION_ID,
            replicaId: SOURCE_REPLICA_ID,
            nodeId: SOURCE_NODE_ID,
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: PARTITION_ID,
            replicaId: SECONDARY_REPLICA_ID,
            nodeId: SECONDARY_NODE_ID,
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: PARTITION_ID,
            replicaId: TERTIARY_REPLICA_ID,
            nodeId: TERTIARY_NODE_ID,
            raftRole: 'follower',
          }),
          createCriticalPartitionServiceRow({
            partitionId: PARTITION_ID,
            replicaId: TARGET_REPLICA_ID,
            nodeId: TARGET_NODE_ID,
            raftRole: 'leader',
          }),
        ],
      },
    });

    coordinator.initialize();
    try {
      const operation = await coordinator.createOperation({
        type: OperationType.REPLACE,
        partitionId: PARTITION_ID,
        nodeId: TARGET_NODE_ID,
        sourceNodeId: SOURCE_NODE_ID,
        replicaId: SOURCE_REPLICA_ID,
      });

      await commitRemoveSafetyStep(coordinator, operation, WORKFLOW_STEP.ACTIVE,
        TARGET_REPLICA_ID);

      const result = await coordinator.executeOperation(operation);

      t.equal(
        result.success,
        true,
        'internal source removal should use recovery owner-read readiness instead of external serve admission',
      );
      t.equal(
        deliveries.length,
        1,
        'source removal should dispatch while external serve readiness is closed by priority recovery',
      );
      t.equal(
        operation.workflowStep,
        WORKFLOW_STEP.STOPPING,
        'the replace workflow should advance into source removal once the replacement is recovery-routable',
      );
    } finally {
      await coordinator.shutdown();
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
    }
  });

registerQuorumConditionedRemoveSafetyDeferredDispatchTests({
  test,
  ConfigurationManager,
  LoggingService,
  WORKFLOW_STEP,
  OperationType,
  REBALANCE_COORDINATOR_DEFER_REASON,
  createTestCoordinator,
  createReadyNode,
  createCriticalPartitionServiceRow,
  installAuthoritativeServicesRead,
});

registerQuorumConditionedRemoveSafetyTailTests({
  test,
  ConfigurationManager,
  LoggingService,
  WORKFLOW_STEP,
  NODE_STATE,
  CONTROL_PLANE_PARTICIPATION_KIND,
  CONTROL_PLANE_READINESS_DIMENSION,
  OperationType,
  REBALANCER_SKIP_REASON,
  REBALANCE_COORDINATOR_DEFER_REASON,
  ReplicaOperationReason,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
  createTestCoordinator,
  OWNER_READ_PARTICIPATION_KIND,
  REMOVE_SAFETY_DECISION_DIMENSION,
  TEST_PUBLICATION_STATUS_ACK_PENDING,
  TEST_PUBLICATION_STATUS_PUBLISHED,
  TEST_PARTITIONS_TABLE_NAME,
  createReadyNode,
  createCriticalPartitionServiceRow,
  createCriticalPartitionRow,
  installAuthoritativeServicesRead,
});

test('priority publication safety services row rejects partial, incomplete, and follower responses', async (t) => {
  const validRows = [
    createCriticalPartitionServiceRow({
      partitionId: 'sql_transactions-p1',
      replicaId: 'sql_transactions-p1-r1',
      nodeId: 'node-1',
      raftRole: 'leader',
    }),
  ];
  const leaderWitness = {
    state: 'observed',
    role: 'leader',
    partitionId: 'services-p1',
    servingNodeId: 'node-1',
    servingReplicaId: 'services-p1-r1',
    term: 2,
    commitIndex: 8,
    appliedIndex: 8,
    observedAtMs: 1700000000000,
  };
  for (const invalidRead of [
    {
      name: 'partial: true',
      response: {
        success: true,
        source: 'owner_rpc_lane',
        partial: true,
        rowSetComplete: true,
        readAuthorityWitness: leaderWitness,
        rows: validRows,
      },
    },
    {
      name: 'rowSetComplete: false',
      response: {
        success: true,
        source: 'owner_rpc_lane',
        rowSetComplete: false,
        readAuthorityWitness: leaderWitness,
        rows: validRows,
      },
    },
    {
      name: 'follower witness',
      response: {
        success: true,
        source: 'owner_rpc_lane',
        rowSetComplete: true,
        readAuthorityWitness: {...leaderWitness, role: 'follower'},
        rows: validRows,
      },
    },
  ]) {
    const coordinator = createTestCoordinator({
      nodeId: 'node-1',
      controlPlaneSystemTableGateway: {
        submitMutation: createObservationOnlyMutationPort('quorum invalid authoritative read'),
        async readAuthoritativeRows() {
          return invalidRead.response;
        },
      },
    });
    try {
      const rows = await coordinator.workflowOwner.getCriticalReplicaRowsForSafety(
        'sql_transactions-p1',
      );
      t.equal(
        rows.authoritativeReadAvailable,
        false,
        `${invalidRead.name} must not be accepted as authoritative SERVICES evidence`,
      );
      t.equal(rows.length, 0);
    } finally {
      await coordinator.shutdown();
    }
  }
});

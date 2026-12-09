import {createMockCoordinator} from './test-helpers.js';
import {DEFAULT_TABLE_POLICY} from '../../src/policy/policy-constants.js';
/**
 * Unit tests for UnifiedRebalancer.
 * Tests the core rebalancing logic for partitions and message groups.
 * Requirements: 8.1, 8.2, 8.3
 */

import {test} from '../../src/test-helpers/tap.js';
import {
} from '../../src/cdc/cdc-integration-service.js';
import {
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {
} from '../../src/rebalancer/replica-operation-repository.js';
import {
  UnifiedRebalancer,
  EntityType,
  TriggerType,
  MoveType,
  ReplicaStatus,
  NodeStatus,
  DEFAULT_MESSAGE_GROUP_POLICY,
} from '../../src/rebalancer/unified-rebalancer.js';
import {
} from '../../src/rebalancer/replica-status.js';
import {
  REBALANCER_SKIP_REASON,
} from '../../src/rebalancer/rebalancer-constants.js';
import {SERVICE_TYPE} from '../../src/constants/service.js';
import {
} from '../../src/control-plane/control-plane-workload-profile.js';
import {
} from '../../src/bootstrap/lifecycle-controller-constants.js';
import {
} from '../../src/rebalancer/storage-capacity-constants.js';
import {
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {
  COLUMN,
  SERVICE_STATUS,
  STATE,
  TABLES,
} from '../../src/constants/index.js';
import {
  SystemTableCache,
  CDC_OPERATIONS,
} from '../../src/cache/system-table-cache.js';

import {
  createMockCache,
  createMockCdcService,
  createMockMembershipPublicationService,
  createMockMessageRouter,
  createMockPolicyService,
  createMockControlPlaneReadinessService,
  createNodeEndpoint,
  createPostgresWireEndpoint,
  initializeTestEnvironment,
} from './unified-rebalancer-test-support.js';
import {
  createReadinessServiceForTest,
  withNodeReadinessService,
  readinessServiceFake,
} from '../helpers/readiness-service-fixture.js';

// Initialize test environment
// Create a mock system table cache
// Create mock CDC integration service
// Create mock table policy service
// Create mock message router
// Create mock rebalance coordinator
// Create a fully configured rebalancer for testing
function createTestRebalancer(options = {}) {
  const {
    entityId = 'partition-1',
    entityType = EntityType.PARTITION,
    nodeId = 'node-1',
    nodes = [],
    services = [],
    partitions = [],
    tables = [],
    replicaOperations = [],
    nodeEndpoints = [],
    serviceEndpoints = [],
    connectionState = 'connected',
    sqlQueryEngine = null,
    controlPlaneSystemTableGateway = null,
    cdcIntegrationService = null,
    messageRouter = null,
    rebalanceCoordinator = null,
    controlPlaneReadinessService = null,
    bootstrapReadinessState = null,
    nowFn = null,
    priorityRecoveryActivityStaleGraceMs = null,
  } = options;

  const mockCache = createMockCache(
    nodes,
    services,
    partitions,
    tables,
    replicaOperations,
    nodeEndpoints,
    serviceEndpoints,
  );
  const mockCdcService = cdcIntegrationService || createMockCdcService();
  const mockPolicyService = createMockPolicyService({partitions: partitions, tables: tables});
  const mockMessageRouter = messageRouter ||
    createMockMessageRouter(connectionState);
  const mockSqlQueryEngine = sqlQueryEngine || {
    async executeQuery() {
      return {success: true, rows: []};
    },
  };
  // A named hand fake is completed by the one fixture completer.
  const mockReadinessService = controlPlaneReadinessService ?
    readinessServiceFake(controlPlaneReadinessService, nowFn || undefined) :
    createMockControlPlaneReadinessService({
      systemTableCache: mockCache,
      ...(nowFn ? {now: nowFn} : {}),
    });
  const mockCoordinator = rebalanceCoordinator || createMockCoordinator({
    controlPlaneReadinessService: mockReadinessService,
  });

  return new UnifiedRebalancer({
    entityId,
    entityType,
    nodeId,
    systemTableCache: mockCache,
    cdcIntegrationService: mockCdcService,
    tablePolicyService: mockPolicyService,
    messageRouter: mockMessageRouter,
    rebalanceCoordinator: mockCoordinator,
    sqlQueryEngine: mockSqlQueryEngine,
    controlPlaneSystemTableGateway,
    controlPlaneReadinessService: mockReadinessService,
    bootstrapReadinessState,
    nowFn,
    priorityRecoveryActivityStaleGraceMs,
  });
}

test('UnifiedRebalancer serializes ordinary priority recovery moves while another ordinary priority move is already in flight',
  async (t) => {
    initializeTestEnvironment();

    const rebalancer = createTestRebalancer({
      entityId: 'sql_transactions-p1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE},
        {node_id: 'node-2', status: NodeStatus.ACTIVE},
      ],
    });
    rebalancer.controlPlaneReadinessService.membershipPublicationService =
      createMockMembershipPublicationService(
        ['node-1', 'node-2'],
        1,
        {
          priorityPartitionSummary: {
            satisfied: false,
            blockedPartitions: [{
              partitionId: 'sql_transactions-p1',
              spreadGap: 1,
            }],
          },
        },
      );
    rebalancer.rebalanceCoordinator.getConcurrentAddCountByPriorityClass =
      async () => ({
        priorityCount: 1,
        ordinaryPriorityCount: 1,
        emergencyPriorityCount: 0,
        nonPriorityCount: 0,
      });

    rebalancer.setLeader(true);
    rebalancer.getCurrentReplicas = () => [];
    rebalancer.getAvailableNodes = () => ([
      {node_id: 'node-1'},
      {node_id: 'node-2'},
    ]);
    rebalancer.movePlanner.calculateTargetState = async () => ({
      targetReplicaCount: 2,
    });
    rebalancer.movePlanner.calculateMoves = () => ([
      {
        type: MoveType.ADD,
        nodeId: 'node-2',
        replicaId: 'sql-transactions-r2',
      },
    ]);
    rebalancer.movePlanner.applyPressureGating = async (moves) => moves;
    rebalancer.movePlanner.isCriticalState = () => true;
    rebalancer.executeRebalancingMoves = async () => {
      t.fail(
        'ordinary priority recovery should not launch another move while one ordinary priority add is already in flight',
      );
    };

    const result = await rebalancer.rebalance(
      TriggerType.PERIODIC,
      {targetReplicaCount: 2, placementConstraints: {}},
    );

    t.equal(
      result.success,
      true,
      'serial ordinary priority gating should remain a clean skip',
    );
    t.equal(
      result.skipped,
      true,
      'ordinary priority recovery should defer while another ordinary priority move is in flight',
    );
    t.equal(
      result.reason,
      REBALANCER_SKIP_REASON.BUDGET_EXCEEDED,
      'serial ordinary priority gating should surface through the existing budget skip reason',
    );
    t.equal(
      result.ordinaryPriorityRecoverySerialGate?.ordinaryPriorityInFlightCount,
      1,
      'serial priority gating should expose the blocking in-flight ordinary priority count',
    );

    rebalancer.shutdown();
  });

test('UnifiedRebalancer keeps emergency priority recovery eligible while ordinary priority work is already in flight',
  async (t) => {
    initializeTestEnvironment();

    const rebalancer = createTestRebalancer({
      entityId: 'control_plane_publications-p1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE},
        {node_id: 'node-2', status: NodeStatus.ACTIVE},
      ],
    });
    rebalancer.controlPlaneReadinessService.membershipPublicationService =
      createMockMembershipPublicationService(
        ['node-1', 'node-2'],
        1,
        {
          priorityPartitionSummary: {
            satisfied: false,
            blockedPartitions: [{
              partitionId: 'control_plane_publications-p1',
              spreadGap: 1,
            }],
          },
        },
      );
    rebalancer.rebalanceCoordinator.getConcurrentAddCountByPriorityClass =
      async () => ({
        priorityCount: 1,
        ordinaryPriorityCount: 1,
        emergencyPriorityCount: 0,
        nonPriorityCount: 0,
      });

    rebalancer.setLeader(true);
    rebalancer.getCurrentReplicas = () => [];
    rebalancer.getAvailableNodes = () => ([
      {node_id: 'node-1'},
      {node_id: 'node-2'},
    ]);
    rebalancer.movePlanner.calculateTargetState = async () => ({
      targetReplicaCount: 2,
    });
    rebalancer.movePlanner.calculateMoves = () => ([
      {
        type: MoveType.ADD,
        nodeId: 'node-2',
        replicaId: 'control-plane-publications-r2',
      },
    ]);
    rebalancer.movePlanner.applyPressureGating = async (moves) => moves;
    rebalancer.movePlanner.isCriticalState = () => true;
    rebalancer.executeRebalancingMoves = async (moves) => moves.map((move) => ({
      success: true,
      skipped: false,
      operation: move.type,
      nodeId: move.nodeId,
      replicaId: move.replicaId,
    }));

    const result = await rebalancer.rebalance(
      TriggerType.PERIODIC,
      {targetReplicaCount: 2, placementConstraints: {}},
    );

    t.equal(
      result.success,
      true,
      'emergency priority recovery should still schedule work',
    );
    t.equal(
      result.moves.length,
      1,
      'emergency priority recovery should keep its bounded overflow lane',
    );
    t.equal(
      result.ordinaryPriorityRecoverySerialGate,
      undefined,
      'emergency partitions should not be blocked by the ordinary-priority serial gate',
    );

    rebalancer.shutdown();
  });

test('UnifiedRebalancer uses the canonical emergency priority classification for transport-critical recovery',
  async (t) => {
    initializeTestEnvironment();

    const rebalancer = createTestRebalancer({
      entityId: 'control_plane_publications-p1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE},
        {node_id: 'node-2', status: NodeStatus.ACTIVE},
      ],
    });
    rebalancer.controlPlaneReadinessService.membershipPublicationService =
      createMockMembershipPublicationService(
        ['node-1', 'node-2'],
        1,
        {
          priorityPartitionSummary: {
            satisfied: false,
            blockedPartitions: [{
              partitionId: 'control_plane_publications-p1',
              spreadGap: 1,
            }],
          },
        },
      );

    t.equal(
      rebalancer.getPriorityRecoveryAdmissionPlan().emergencyRecoveryActive,
      true,
      'transport-critical publication partitions should activate the emergency recovery classification',
    );

    rebalancer.shutdown();
  });

test('UnifiedRebalancer keeps reserved priority move capacity during transient publication-summary gaps',
  async (t) => {
    initializeTestEnvironment();

    let nowMs = 10_000;
    let publicationRow = {
      status: 'PUBLISHED',
      priorityPartitionSummary: {
        satisfied: false,
      },
    };
    const rebalancer = createTestRebalancer({
      entityId: 'tables-p1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      nowFn: () => nowMs,
      priorityRecoveryActivityStaleGraceMs: 15_000,
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE},
        {node_id: 'node-2', status: NodeStatus.ACTIVE},
      ],
    });
    rebalancer.controlPlaneReadinessService.membershipPublicationService = {
      getLatestClusterPublicationSync() {
        return publicationRow;
      },
    };

    t.equal(
      rebalancer.getPriorityRecoveryAdmissionPlan().recoveryActive,
      true,
      'active priority recovery should mark recovery active on the admission plan',
    );
    t.equal(
      rebalancer.getPriorityRecoveryAdmissionPlan().getReservedNonPrioritySlots(
        'tables-p1',
        'move',
      ),
      1,
      'active priority recovery should preserve reserved slot count on the admission plan',
    );

    publicationRow = null;
    nowMs += 5_000;

    t.equal(
      rebalancer.getPriorityRecoveryAdmissionPlan().recoveryActive,
      true,
      'transient publication read gaps should reuse the last active recovery plan within stale grace',
    );
    t.equal(
      rebalancer.getPriorityRecoveryAdmissionPlan().getReservedNonPrioritySlots(
        'tables-p1',
        'move',
      ),
      1,
      'transient publication read gaps should preserve reserved slots within stale grace',
    );

    nowMs += 20_000;

    t.equal(
      rebalancer.getPriorityRecoveryAdmissionPlan().recoveryActive,
      false,
      'once stale grace expires the tracked recovery plan should clear',
    );
    t.equal(
      rebalancer.getPriorityRecoveryAdmissionPlan().getReservedNonPrioritySlots(
        'tables-p1',
        'move',
      ),
      0,
      'once stale grace expires reserved slots should clear',
    );

    rebalancer.shutdown();
  });


test('UnifiedRebalancer - Policy Management', async (t) => {
  initializeTestEnvironment();

  await t.test('returns the explicit policy-owner fixture declaration', async (t) => {
    const rebalancer = createTestRebalancer({
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
    });

    const policy = await rebalancer.getPolicy();

    t.equal(policy.targetReplicaCount, 3);
    t.equal(policy.minReplicaCount, DEFAULT_TABLE_POLICY.minReplicaCount);
    t.equal(policy.maxReplicaCount, DEFAULT_TABLE_POLICY.maxReplicaCount);
  });

  await t.test('returns default message group policy', async (t) => {
    const rebalancer = createTestRebalancer({
      entityId: 'mg-1',
      entityType: EntityType.MESSAGE_GROUP,
      nodeId: 'node-1',
    });

    const policy = await rebalancer.getPolicy();

    t.equal(policy.targetReplicaCount, DEFAULT_MESSAGE_GROUP_POLICY.targetReplicaCount);
    t.equal(policy.ensureLocalAccess, DEFAULT_MESSAGE_GROUP_POLICY.ensureLocalAccess);
  });

  await t.test('returns table policy from cache', async (t) => {
    const rebalancer = createTestRebalancer({
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      partitions: [{partition_id: 'partition-1', table_id: 'table-1', replica_count: 5}],
      tables: [{
        table_id: 'table-1',
        table_policies: JSON.stringify({minReplicaCount: 3}),
      }],
    });

    const policy = await rebalancer.getPolicy();

    t.equal(policy.targetReplicaCount, 5);
    t.equal(policy.minReplicaCount, 3);
  });

  await t.test(
    'message-group local access is satisfied by any local message-group replica',
    async (t) => {
      const rebalancer = createTestRebalancer({
        entityId: 'mg-1',
        entityType: EntityType.MESSAGE_GROUP,
        nodeId: 'node-1',
        nodes: [
          {node_id: 'node-1', status: NodeStatus.ACTIVE},
          {node_id: 'node-2', status: NodeStatus.ACTIVE},
          {node_id: 'node-3', status: NodeStatus.ACTIVE},
          {node_id: 'node-4', status: NodeStatus.ACTIVE},
        ],
        services: [
          {
            service_id: 'mg-1-r1',
            group_id: 'mg-1',
            node_id: 'node-1',
            service_type: SERVICE_TYPE.MESSAGE_GROUP,
            status: ReplicaStatus.ACTIVE,
          },
          {
            service_id: 'mg-1-r2',
            group_id: 'mg-1',
            node_id: 'node-2',
            service_type: SERVICE_TYPE.MESSAGE_GROUP,
            status: ReplicaStatus.ACTIVE,
          },
          {
            service_id: 'mg-self-hosted-3-r0',
            group_id: 'mg-self-hosted-3',
            node_id: 'node-3',
            service_type: SERVICE_TYPE.MESSAGE_GROUP,
            status: ReplicaStatus.ACTIVE,
          },
          {
            service_id: 'mg-self-hosted-4-r0',
            group_id: 'mg-self-hosted-4',
            node_id: 'node-4',
            service_type: SERVICE_TYPE.MESSAGE_GROUP,
            status: ReplicaStatus.ACTIVE,
          },
        ],
      });

      const nodesWithoutReplica = rebalancer.getNodesWithoutLocalReplica(
        rebalancer.getCurrentReplicas(),
      );

      t.same(
        nodesWithoutReplica,
        [],
        'other local message-group replicas should satisfy local access',
      );
    },
  );
});

test('UnifiedRebalancer - Node Management', async (t) => {
  initializeTestEnvironment();

  await t.test('gets available nodes from cache', async (t) => {
    const rebalancer = createTestRebalancer({
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE},
        {node_id: 'node-2', status: NodeStatus.ACTIVE},
        {node_id: 'node-3', status: NodeStatus.FAILED},
      ],
    });

    const nodes = rebalancer.getAvailableNodes();

    t.equal(nodes.length, 2);
    t.ok(nodes.some((n) => n.node_id === 'node-1'));
    t.ok(nodes.some((n) => n.node_id === 'node-2'));
    t.notOk(nodes.some((n) => n.node_id === 'node-3'));
  });

  await t.test('uses published membership as steady-state topology truth',
    async (t) => {
      const readinessService = {
        ...createMockControlPlaneReadinessService({systemTableCache: createMockCache([
          {node_id: 'node-1', status: NodeStatus.ACTIVE},
          {node_id: 'node-2', status: NodeStatus.ACTIVE},
          {node_id: 'node-3', status: NodeStatus.ACTIVE},
        ])}),
        membershipPublicationService: createMockMembershipPublicationService([
          'node-1',
          'node-3',
        ]),
      };

      const rebalancer = createTestRebalancer({
        entityId: 'partition-1',
        entityType: EntityType.PARTITION,
        nodeId: 'node-1',
        nodes: [
          {node_id: 'node-1', status: NodeStatus.ACTIVE},
          {node_id: 'node-2', status: NodeStatus.ACTIVE},
          {node_id: 'node-3', status: NodeStatus.ACTIVE},
        ],
        controlPlaneReadinessService: readinessService,
      });

      const nodes = rebalancer.getAvailableNodes();

      t.same(
        nodes.map((node) => node.node_id).sort(),
        ['node-1', 'node-3'],
        'only published active nodes should be available for steady-state placement',
      );
    });

  await t.test(
    'allows priority control-plane recovery to use recovery-eligible nodes before publication spread converges',
    async (t) => {
      const readinessService = {
        ...createMockControlPlaneReadinessService({systemTableCache: createMockCache([
          {node_id: 'node-1', status: NodeStatus.ACTIVE},
          {node_id: 'node-2', status: NodeStatus.ACTIVE},
          {node_id: 'node-3', status: NodeStatus.ACTIVE},
        ])}),
        membershipPublicationService: createMockMembershipPublicationService(
          ['node-1', 'node-2'],
          3,
          {
            priorityPartitionSummary: {
              satisfied: false,
            },
          },
        ),
      };

      const rebalancer = createTestRebalancer({
        entityId: 'sql_write_operations-p1',
        entityType: EntityType.PARTITION,
        nodeId: 'node-1',
        nodes: [
          {node_id: 'node-1', status: NodeStatus.ACTIVE},
          {node_id: 'node-2', status: NodeStatus.ACTIVE},
          {node_id: 'node-3', status: NodeStatus.ACTIVE},
        ],
        partitions: [
          {
            partition_id: 'sql_write_operations-p1',
            table_id: 'sql_write_operations',
            replica_count: 3,
          },
        ],
        controlPlaneReadinessService: readinessService,
      });

      const nodes = rebalancer.getAvailableNodes();

      t.same(
        nodes.map((node) => node.node_id).sort(),
        ['node-1', 'node-2', 'node-3'],
        'priority recovery should not deadlock by filtering candidates to only published active nodes',
      );
    },
  );

  await t.test(
    'retains the latest published membership when a newer publication is still open',
    async (t) => {
      const readinessService = {
        ...createMockControlPlaneReadinessService({systemTableCache: createMockCache([
          {node_id: 'node-1', status: NodeStatus.ACTIVE},
          {node_id: 'node-2', status: NodeStatus.ACTIVE},
          {node_id: 'node-3', status: NodeStatus.ACTIVE},
          {node_id: 'node-4', status: NodeStatus.ACTIVE},
        ])}),
        membershipPublicationService: {
          getLatestClusterPublicationSync() {
            return {
              status: 'OPEN',
              publicationEpoch: 8,
              publishedActiveNodeIds: ['node-1', 'node-2', 'node-3', 'node-4'],
            };
          },
          getLatestPublishedClusterPublicationSync() {
            return {
              status: 'PUBLISHED',
              publicationEpoch: 7,
              publishedActiveNodeIds: ['node-1', 'node-3'],
            };
          },
        },
      };

      const rebalancer = createTestRebalancer({
        entityId: 'partition-1',
        entityType: EntityType.PARTITION,
        nodeId: 'node-1',
        nodes: [
          {node_id: 'node-1', status: NodeStatus.ACTIVE},
          {node_id: 'node-2', status: NodeStatus.ACTIVE},
          {node_id: 'node-3', status: NodeStatus.ACTIVE},
          {node_id: 'node-4', status: NodeStatus.ACTIVE},
        ],
        controlPlaneReadinessService: readinessService,
      });

      const nodes = rebalancer.getAvailableNodes();

      t.same(
        nodes.map((node) => node.node_id).sort(),
        ['node-1', 'node-3'],
        'steady-state availability should keep the last published membership while a newer publication remains open',
      );
    });

  await t.test('requires canonical readiness for steady-state availability',
    async (t) => {
      const rebalancer = createTestRebalancer({
        entityId: 'partition-1',
        entityType: EntityType.PARTITION,
        nodeId: 'node-1',
        nodes: [
          {node_id: 'node-1', status: NodeStatus.ACTIVE},
          {node_id: 'node-2', status: NodeStatus.ACTIVE},
        ],
        controlPlaneReadinessService: {
          getNodeReadinessSync() {
            return null;
          },
        },
      });

      const nodes = rebalancer.getAvailableNodes();

      t.same(
        nodes,
        [],
        'steady-state placement must not fall back to cache rows when canonical readiness is unavailable',
      );
    });

  await t.test('sorts nodes by load', async (t) => {
    const rebalancer = createTestRebalancer({
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE, host_cpu_utilization_percent: 80},
        {node_id: 'node-2', status: NodeStatus.ACTIVE, host_cpu_utilization_percent: 20},
        {node_id: 'node-3', status: NodeStatus.ACTIVE, host_cpu_utilization_percent: 50},
      ],
    });

    const nodes = rebalancer.getAvailableNodes();
    const sorted = rebalancer.sortNodesByLoad(nodes);

    t.equal(sorted[0].node_id, 'node-2'); // Lowest load
    t.equal(sorted[1].node_id, 'node-3');
    t.equal(sorted[2].node_id, 'node-1'); // Highest load
  });
});

test('UnifiedRebalancer - Readiness Checks', async (t) => {
  initializeTestEnvironment();

  await t.test('returns true when node is ready and connected', async (t) => {
    const rebalancer = createTestRebalancer({
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-0',
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE, connection_state: 'ready'},
      ],
      connectionState: 'connected',
    });

    const ready = await rebalancer.isNodeReady('node-1');
    t.equal(ready, true);

    rebalancer.shutdown();
  });

  await t.test('returns false when node is disconnected', async (t) => {
    const rebalancer = createTestRebalancer({
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-0',
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE, connection_state: 'ready'},
      ],
      connectionState: 'disconnected',
    });

    const ready = await rebalancer.isNodeReady('node-1');
    t.equal(ready, false);

    rebalancer.shutdown();
  });

  await t.test('returns false when readiness ping fails', async (t) => {
    const mockCache = createMockCache([
      {node_id: 'node-1', status: NodeStatus.ACTIVE, connection_state: 'ready'},
    ]);
    const mockCdcService = createMockCdcService();
    const mockPolicyService = createMockPolicyService();
    const mockCoordinator = createMockCoordinator();
    const messageRouter = {
      getConnectionState: () => 'connected',
      pingNode: async () => false,
      isOutboundQueueAvailable: () => true,
    };

    const rebalancer = new UnifiedRebalancer(withNodeReadinessService('UnifiedRebalancer', {
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-0',
      systemTableCache: mockCache,
      cdcIntegrationService: mockCdcService,
      tablePolicyService: mockPolicyService,
      messageRouter,
      rebalanceCoordinator: mockCoordinator,
    }));
    rebalancer.enableReadinessPing = true;

    const ready = await rebalancer.isNodeReady('node-1');
    t.equal(ready, false);

    rebalancer.shutdown();
  });
});

test('UnifiedRebalancer - Replica State', async (t) => {
  initializeTestEnvironment();

  await t.test('gets healthy replicas only', async (t) => {
    const replicas = [
      {replica_id: 'r1', node_id: 'node-1', status: ReplicaStatus.ACTIVE},
      {replica_id: 'r2', node_id: 'node-2', status: ReplicaStatus.FAILED},
      {replica_id: 'r3', node_id: 'node-3', status: ReplicaStatus.ACTIVE},
    ];

    const rebalancer = createTestRebalancer({
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
    });

    const healthy = rebalancer.getHealthyReplicas(replicas);

    t.equal(healthy.length, 2);
    t.ok(healthy.some((r) => r.replica_id === 'r1'));
    t.ok(healthy.some((r) => r.replica_id === 'r3'));
  });

  await t.test('detects multiple replicas on same node', async (t) => {
    const rebalancer = createTestRebalancer({
      entityId: 'partition-1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
    });

    const duplicates = [
      {replica_id: 'r1', node_id: 'node-1'},
      {replica_id: 'r2', node_id: 'node-1'},
      {replica_id: 'r3', node_id: 'node-2'},
    ];

    const noDuplicates = [
      {replica_id: 'r1', node_id: 'node-1'},
      {replica_id: 'r2', node_id: 'node-2'},
      {replica_id: 'r3', node_id: 'node-3'},
    ];

    t.equal(rebalancer.hasMultipleReplicasOnSameNode(duplicates), true);
    t.equal(rebalancer.hasMultipleReplicasOnSameNode(noDuplicates), false);
  });
});

function seedReadinessTestSystemTableCache(nodeIds, nowMs) {
  const cache = new SystemTableCache();
  for (const nodeId of nodeIds) {
    const nodeEndpoint = {
      endpoint_id: `${nodeId}-ws`,
      ...createNodeEndpoint(nodeId),
    };
    const serviceEndpoint = {
      endpoint_id: `${nodeId}-pg`,
      ...createPostgresWireEndpoint(nodeId),
    };
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATIONS.UPSERT, {
      [COLUMN.NODE_ID]: nodeId,
      node_address: `ws://${nodeId}:9000`,
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.CONNECTION_STATE]: STATE.READY,
      [COLUMN.LAST_HEARTBEAT]: nowMs,
      [COLUMN.READY_LEASE_EXPIRES_AT]: nowMs + 60_000,
      [COLUMN.STORAGE_BUDGET_BYTES]: 1_000_000_000,
      boot_incarnation: nodeEndpoint.boot_incarnation,
    });
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.UPSERT, {
      [COLUMN.SERVICE_ID]: `mg-${nodeId}`,
      [COLUMN.NODE_ID]: nodeId,
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.MESSAGE_GROUP,
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.ADDRESS]: `${nodeId}/message-group/mg-${nodeId}`,
    });
    cache.applySystemTableChange(
      TABLES.NODE_ENDPOINTS,
      CDC_OPERATIONS.UPSERT,
      nodeEndpoint,
    );
    cache.applySystemTableChange(
      TABLES.SERVICE_ENDPOINTS,
      CDC_OPERATIONS.UPSERT,
      serviceEndpoint,
    );
  }
  return cache;
}

test('UnifiedRebalancer - Readiness Owner Queue Discipline (No Inline Reconcile Bypass)',
  async (t) => {
    initializeTestEnvironment();
    const NOW_MS = 1_700_000_000_000;
    const nodeIds = ['node-1', 'node-2'];
    const cache = seedReadinessTestSystemTableCache(nodeIds, NOW_MS);
    const pendingDrains = [];
    const readiness = createReadinessServiceForTest({
      nodeId: 'node-1',
      systemTableCache: cache,
      now: () => NOW_MS,
      readinessPlanningScheduleDrainFn: (callback) => {
        pendingDrains.push(callback);
        return null;
      },
      messageRouter: {
        getConnectionState: () => 'connected',
        getConnectedNodes: () => new Set(nodeIds),
      },
    });
    const owner = readiness.readinessPlanningSnapshotOwner;
    owner.initialBootstrapConsumed = true;
    t.teardown(() => readiness.shutdown());

    const reconciledRecords = [];
    const origReconcile = owner.reconcile;
    owner.reconcile = function(ownerKey, context = {}) {
      reconciledRecords.push({
        ownerKey,
        decisionDimension: context?.options?.decisionDimension || null,
      });
      return origReconcile.call(this, ownerKey, context);
    };

    const rebalancers = Array.from({length: 5}, (_, idx) => new UnifiedRebalancer({
      entityId: `partition-${idx + 1}`,
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      systemTableCache: cache,
      cdcIntegrationService: createMockCdcService(),
      tablePolicyService: createMockPolicyService(),
      messageRouter: createMockMessageRouter('connected'),
      rebalanceCoordinator: createMockCoordinator({
        controlPlaneReadinessService: readiness,
      }),
      sqlQueryEngine: {async executeQuery() {
        return {success: true, rows: []};
      }},
      controlPlaneReadinessService: readiness,
    }));
    t.teardown(() => {
      for (const rebalancer of rebalancers) {
        rebalancer.shutdown();
      }
    });

    // 1. resolveNodeReadinessSyncSnapshot fails closed on deferred snapshot and
    // NEVER invokes owner.reconcile synchronously inline.
    const deferred = rebalancers[0].resolveNodeReadinessSyncSnapshot('node-2', {
      decisionDimension: 'repairEligible',
    });
    t.equal(
      reconciledRecords.length,
      0,
      'resolveNodeReadinessSyncSnapshot never bypasses owner queue with inline reconcile()',
    );
    t.equal(
      deferred?.readinessPlanningTokenStatus,
      'stale',
      'deferred sync readiness read returns fail-closed stale/deferred snapshot',
    );
    t.ok(
      pendingDrains.length > 0,
      'deferred sync readiness read leaves build queued for asynchronous owner drain',
    );

    // 2. Drain initial cold feedback signatures, then invalidate planning
    // generation and verify 5 concurrent partition rebalancers refreshing
    // deferred readiness coalesce onto OwnerKeyReconcileQueue
    // (maxItemsPerDrain: 1) with 0 inline reconciles and exactly 1 build/node.
    while (pendingDrains.length > 0) {
      pendingDrains.shift()();
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (const nodeId of nodeIds) {
      owner.reconcile(nodeId, {options: {decisionDimension: 'repairEligible'}});
    }
    while (pendingDrains.length > 0) {
      pendingDrains.shift()();
      await new Promise((resolve) => setImmediate(resolve));
    }
    reconciledRecords.length = 0;
    owner.recordRecoveryEpochChange();

    const refreshPromises = rebalancers.map((rebalancer) =>
      rebalancer.refreshDeferredAvailableNodeReadiness(nodeIds));
    await new Promise((resolve) => setImmediate(resolve));
    t.equal(
      reconciledRecords.length,
      0,
      'refreshDeferredAvailableNodeReadiness does not run owner.reconcile synchronously before queue drains',
    );

    // Drain one macrotask turn at a time (maxItemsPerDrain: 1).
    let drainTicks = 0;
    while (pendingDrains.length > 0 && drainTicks < 20) {
      const next = pendingDrains.shift();
      next();
      await new Promise((resolve) => setImmediate(resolve));
      drainTicks += 1;
    }
    await Promise.all(refreshPromises);

    const repairEligibleReconciles = reconciledRecords.filter(
      (record) => record.decisionDimension === 'repairEligible',
    );
    t.equal(
      repairEligibleReconciles.length,
      nodeIds.length,
      '5 concurrent partition refreshes coalesce to exactly 1 queued repairEligible reconcile per deferred node',
    );
    t.same(
      repairEligibleReconciles.map((record) => record.ownerKey).sort(),
      [...nodeIds].sort(),
      'coalesced queued reconciles cover each deferred node exactly once',
    );
    t.ok(
      drainTicks >= nodeIds.length,
      'queued refreshes yield across separate drain ticks (maxItemsPerDrain: 1)',
    );

    // 3. Finding 4: variant eviction via rememberBuildOptions settles evicted
    // pending enqueueBuildAndWait waiters cleanly to null without rejecting.
    owner.recordRecoveryEpochChange();
    const evictedWaiter = owner.enqueueBuildAndWait('node-2', 'live_veto', {
      decisionDimension: 'serveEligible',
      allowStaleOnCacheChange: false,
      requireFreshOnIneligible: false,
    });
    for (let variantIndex = 0; variantIndex < 20; variantIndex += 1) {
      owner.rememberBuildOptions(
        'node-2',
        `eviction-variant-${variantIndex}`,
        {decisionDimension: `dim-${variantIndex}`},
      );
    }
    const evictedResult = await evictedWaiter;
    t.equal(
      evictedResult,
      null,
      'variant eviction settles evicted enqueueBuildAndWait waiter cleanly to null',
    );

    // 4. Finding 4: concurrent owner.shutdown() while enqueueBuildAndWait and
    // refreshDeferredAvailableNodeReadiness are awaiting settles cleanly
    // without throwing or leaking unhandled rejections.
    owner.recordRecoveryEpochChange();
    const pendingRefresh = rebalancers[0].refreshDeferredAvailableNodeReadiness(
      nodeIds,
    );
    const pendingDirectWait = owner.enqueueBuildAndWait(
      'node-1',
      'live_veto',
      {decisionDimension: 'repairEligible'},
    );
    await new Promise((resolve) => setImmediate(resolve));
    owner.shutdown();
    const [refreshOutcome, directWaitOutcome] = await Promise.all([
      pendingRefresh,
      pendingDirectWait,
    ]);
    t.equal(
      refreshOutcome,
      undefined,
      'refreshDeferredAvailableNodeReadiness resolves cleanly on concurrent owner.shutdown()',
    );
    t.equal(
      directWaitOutcome,
      null,
      'enqueueBuildAndWait resolves cleanly to null on concurrent owner.shutdown()',
    );
  });

async function drainPendingQueueWork(pendingDrains, pendingTimers) {
  let steps = 0;
  while ((pendingDrains.length > 0 || pendingTimers.length > 0) && steps < 40) {
    if (pendingDrains.length > 0) {
      pendingDrains.shift()();
    } else {
      pendingTimers.shift()();
    }
    await new Promise((resolve) => setImmediate(resolve));
    steps += 1;
  }
}

test('Finding 6: enqueueBuildAndWait delegates directly to OwnerKeyReconcileQueue across retries, exhaustion, discard, shutdown, and fatal errors',
  async (t) => {
    initializeTestEnvironment();
    const NOW_MS = 1_700_000_000_000;
    const nodeIds = ['node-1', 'node-2'];
    const cache = seedReadinessTestSystemTableCache(nodeIds, NOW_MS);
    const pendingDrains = [];
    const pendingTimers = [];
    const readiness = createReadinessServiceForTest({
      nodeId: 'node-1',
      systemTableCache: cache,
      now: () => NOW_MS,
      readinessPlanningScheduleDrainFn: (fn) => {
        pendingDrains.push(fn);
        return null;
      },
      setTimeoutFn: (fn) => {
        pendingTimers.push(fn);
        return pendingTimers.length;
      },
      clearTimeoutFn: () => {},
      messageRouter: {
        getConnectionState: () => 'connected',
        getConnectedNodes: () => new Set(nodeIds),
      },
    });
    const owner = readiness.readinessPlanningSnapshotOwner;
    owner.initialBootstrapConsumed = true;
    const realReconcile = owner.reconcile.bind(owner);

    try {
      // (b) Transient retryable failure on attempt 1 + success on attempt 2
      // resolves cleanly with attempt 2's snapshot (never prematurely rejects).
      let transientAttempts = 0;
      owner.reconcile = (ownerKey, context) => {
        transientAttempts += 1;
        if (transientAttempts === 1) {
          const err = new Error('transient_build_failure');
          err.retryAfterMs = 1;
          throw err;
        }
        return realReconcile(ownerKey, context);
      };
      const retryPromise = owner.enqueueBuildAndWait('node-1', 'live_veto', {
        decisionDimension: 'repairEligible',
      });
      await drainPendingQueueWork(pendingDrains, pendingTimers);
      const retrySnapshot = await retryPromise;
      t.equal(transientAttempts, 2, 'retryable attempt 1 retries and succeeds on attempt 2');
      t.equal(
        retrySnapshot?.nodeId,
        'node-1',
        'enqueueBuildAndWait resolves with attempt 2 snapshot after transient retry',
      );

      // (a) Exhausted queueOwnerKey rejects with retry_exhausted (both the
      // exhausting waiter and a subsequent waiter on the already-exhausted key).
      owner.reconcile = () => {
        const err = new Error('persistent_retryable_failure');
        err.retryAfterMs = 1;
        throw err;
      };
      const exhaustOpts = {decisionDimension: 'serveEligible'};
      const exhaustingWait = owner.enqueueBuildAndWait(
        'node-2',
        'live_veto',
        exhaustOpts,
      ).catch((error) => error);
      await drainPendingQueueWork(pendingDrains, pendingTimers);
      const exhaustedError = await exhaustingWait;
      t.equal(
        exhaustedError?.code,
        'retryable_drain_exhausted',
        'exhausted retry sequence rejects enqueueBuildAndWait with retryable_drain_exhausted',
      );
      const alreadyExhaustedError = await owner.enqueueBuildAndWait(
        'node-2',
        'live_veto',
        exhaustOpts,
      ).catch((error) => error);
      t.equal(
        alreadyExhaustedError?.code,
        'retryable_drain_exhausted',
        'subsequent enqueueBuildAndWait on exhausted key rejects immediately instead of hanging',
      );

      // (d) Direct queue.discard(queueOwnerKey) resolves enqueueBuildAndWait to null.
      owner.reconcile = realReconcile;
      const discardOpts = {decisionDimension: 'controlPlaneRecoveryEligible'};
      const discardWait = owner.enqueueBuildAndWait(
        'node-1',
        'live_veto',
        discardOpts,
      );
      const discardKey = `${'node-1'.length}:node-1` +
        owner.captureBuildOptionsKey('node-1', discardOpts);
      t.equal(owner.queue.discard(discardKey), true, 'direct queue.discard removes pending item');
      t.equal(
        await discardWait,
        null,
        'direct queue.discard settles enqueueBuildAndWait cleanly to null',
      );

      // (e) Genuine non-retryable build error propagates directly to the caller.
      const fatalError = new Error('fatal_non_retryable_build_error');
      const originalRetryPolicy = owner.queue.retryPolicy;
      owner.queue.retryPolicy = {
        ...originalRetryPolicy,
        isRetryableError: () => false,
      };
      owner.reconcile = () => {
        throw fatalError;
      };
      const fatalWait = owner.enqueueBuildAndWait('node-1', 'live_veto', {
        decisionDimension: 'repairEligible',
        allowStaleOnCacheChange: false,
      }).catch((error) => error);
      await drainPendingQueueWork(pendingDrains, pendingTimers);
      owner.queue.retryPolicy = originalRetryPolicy;
      t.equal(
        await fatalWait,
        fatalError,
        'non-retryable build failure propagates without being swallowed',
      );

      // (c) Stopped queue (queue.stopped === true while owner.stopped === false)
      // resolves enqueueBuildAndWait cleanly to null instead of hanging.
      owner.queue.shutdown();
      t.equal(
        await owner.enqueueBuildAndWait('node-1', 'live_veto', {
          decisionDimension: 'repairEligible',
        }),
        null,
        'stopped queue resolves enqueueBuildAndWait cleanly to null instead of hanging',
      );
    } finally {
      readiness.shutdown();
    }
  });

test('rebalanceCheckQueue and move-execution readiness skips never deadlock on paused deferred readiness drain',
  async (t) => {
    initializeTestEnvironment();
    const NOW_MS = Date.now();
    const nodeIds = ['node-1', 'node-2'];
    const cache = seedReadinessTestSystemTableCache(nodeIds, NOW_MS);
    const pendingDrains = [];
    const readiness = createReadinessServiceForTest({
      nodeId: 'node-1',
      systemTableCache: cache,
      now: () => NOW_MS,
      readinessPlanningScheduleDrainFn: (fn) => {
        pendingDrains.push(fn);
        return null;
      },
      cdcGroupPropagationService: {
        getPublicationModeDiagnostics: () => ({
          currentMode: 'grouped',
          reasonCode: null,
        }),
      },
      storageAccountingService: {
        getCapacitySnapshotForNodeSync: (id) => ({
          nodeId: id,
          budgetBytes: 1_000_000_000,
          pressureState: 'normal',
        }),
        getCapacitySnapshotForNode: async (id) => ({
          nodeId: id,
          budgetBytes: 1_000_000_000,
          pressureState: 'normal',
        }),
      },
      messageRouter: {
        getConnectionState: () => 'connected',
        getConnectedNodes: () => new Set(nodeIds),
      },
    });
    const owner = readiness.readinessPlanningSnapshotOwner;
    owner.initialBootstrapConsumed = true;

    const rebalancer = new UnifiedRebalancer({
      entityId: 'partition-deferred-move',
      entityType: EntityType.PARTITION,
      nodeId: 'node-1',
      systemTableCache: cache,
      cdcIntegrationService: createMockCdcService(),
      tablePolicyService: createMockPolicyService(),
      messageRouter: createMockMessageRouter('connected'),
      rebalanceCoordinator: createMockCoordinator({
        controlPlaneReadinessService: readiness,
      }),
      sqlQueryEngine: {async executeQuery() {
        return {success: true, rows: []};
      }},
      controlPlaneReadinessService: readiness,
    });
    rebalancer.moveBatchSize = 1;
    rebalancer.interBatchDelayMs = 0;
    t.teardown(() => {
      rebalancer.shutdown();
      readiness.shutdown();
    });

    rebalancer.setLeader(true);
    rebalancer.getCurrentReplicas = () => [{nodeId: 'node-1', status: ReplicaStatus.ACTIVE}];
    rebalancer.getAvailableNodes = () => [{node_id: 'node-1'}, {node_id: 'node-2'}];
    rebalancer.movePlanner.calculateTargetState = async () => ({targetReplicaCount: 2});
    rebalancer.movePlanner.calculateMoves = () => ([
      {
        type: MoveType.ADD,
        nodeId: 'node-2',
        replicaId: 'partition-deferred-move-r2',
      },
    ]);
    rebalancer.movePlanner.applyPressureGating = async (moves) => moves;

    // 1. Inside rebalanceCheckQueue (readCachedNodeReadinessSkip): node-2 is
    // deferred and pendingDrains is paused. awaitCurrentWorkIdle() must settle
    // cleanly while enqueuing the deferred readiness build.
    t.equal(rebalancer.enqueueRebalanceCheck('test_deferred_target'), true);
    await rebalancer.awaitCurrentWorkIdle();
    t.ok(
      pendingDrains.length > 0,
      'rebalanceCheckQueue path enqueues deferred readiness build without awaiting paused drain',
    );

    // 2. Direct executeMove (resolveMoveTargetReadinessSkip) with deferred
    // target and paused drain returns a clean NODE_NOT_READY skip without hanging.
    await drainPendingQueueWork(pendingDrains, []);
    owner.recordRecoveryEpochChange();
    const directMoveSkip = await rebalancer.executeMove({
      type: MoveType.ADD,
      nodeId: 'node-2',
      replicaId: 'partition-deferred-move-r2',
    });
    t.equal(directMoveSkip.skipped, true, 'executeMove skips deferred target cleanly');
    t.equal(
      directMoveSkip.reason,
      REBALANCER_SKIP_REASON.NODE_NOT_READY,
      'executeMove reports NODE_NOT_READY on deferred target',
    );
    t.ok(
      pendingDrains.length > 0,
      'executeMove enqueues deferred readiness build without awaiting paused drain',
    );

    // 3. Mid-batch readiness check (checkMidBatchNodeReadinessSkip): warm
    // node-2 so batch 1 passes preflight, invalidate planning during batch 1,
    // and verify batch 2 skips cleanly with paused drain instead of deadlocking.
    await drainPendingQueueWork(pendingDrains, []);
    let executedCount = 0;
    rebalancer.executeMoveViaCoordinator = async (move) => {
      executedCount += 1;
      owner.recordRecoveryEpochChange();
      return {
        success: true,
        skipped: false,
        operation: move.type,
        nodeId: move.nodeId,
        replicaId: move.replicaId,
      };
    };
    const batchResults = await rebalancer.executeRebalancingMoves([
      {
        type: MoveType.ADD,
        nodeId: 'node-2',
        replicaId: 'partition-deferred-move-r2a',
      },
      {
        type: MoveType.ADD,
        nodeId: 'node-2',
        replicaId: 'partition-deferred-move-r2b',
      },
    ]);
    t.equal(executedCount, 1, 'first move in batch executes before epoch invalidation');
    t.equal(batchResults.length, 2, 'multi-batch execution settles both moves without hanging');
    t.equal(batchResults[1].skipped, true, 'second move is skipped after mid-batch invalidation');
    t.equal(
      batchResults[1].reason,
      REBALANCER_SKIP_REASON.NODE_NOT_READY,
      'mid-batch deferred readiness reports NODE_NOT_READY',
    );
    t.ok(
      pendingDrains.length > 0,
      'mid-batch readiness check enqueues deferred build without awaiting paused drain',
    );

    // 4. Standalone external isNodeReady() keeps awaiting deferred refresh by default.
    let standaloneSettled = false;
    const standalonePromise = rebalancer.isNodeReady('node-2').then((ready) => {
      standaloneSettled = true;
      return ready;
    });
    await new Promise((resolve) => setImmediate(resolve));
    t.equal(
      standaloneSettled,
      false,
      'standalone isNodeReady() still awaits deferred readiness drain by default',
    );
    await drainPendingQueueWork(pendingDrains, []);
    t.equal(
      await standalonePromise,
      true,
      'standalone isNodeReady() resolves true once deferred readiness drains',
    );
  });

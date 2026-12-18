export function registerUnifiedRebalancerBudgetQueryGatewayTests(context) {
  const {
    createTestRebalancer,
    EntityType,
    initializeTestEnvironment,
    MoveType,
    NodeStatus,
    test,
    TriggerType,
  } = context;

  test('UnifiedRebalancer retires Layer 1 global planning budget queries ' +
    'and leaves admission capacity to Layer 3', async (t) => {
    initializeTestEnvironment();

    let gatewayCalls = 0;
    const rebalancer = createTestRebalancer({
      entityId: 'orders-runtime-svc',
      entityType: EntityType.RUNTIME_SERVICE,
      nodes: [
        {node_id: 'node-1', status: NodeStatus.ACTIVE},
        {node_id: 'node-2', status: NodeStatus.ACTIVE},
        {node_id: 'node-3', status: NodeStatus.ACTIVE},
      ],
      sqlQueryEngine: {
        async executeQuery() {
          throw new Error('raw SQL path should not be used for global budget');
        },
      },
      controlPlaneSystemTableGateway: {
        async readAuthoritativeRows() {
          gatewayCalls += 1;
          throw new Error('retired global budget read must not run');
        },
        async executeQuery() {
          gatewayCalls += 1;
          throw new Error('retired global budget query must not run');
        },
      },
    });

    t.equal(
      rebalancer.getConfiguredRebalanceBudget,
      undefined,
      'getConfiguredRebalanceBudget is retired',
    );
    t.equal(
      rebalancer.executeBudgetRead,
      undefined,
      'executeBudgetRead is retired',
    );
    t.equal(
      rebalancer.getBudgetQueryOptions,
      undefined,
      'getBudgetQueryOptions is retired',
    );
    t.equal(
      rebalancer.canBypassGlobalBudgetForPriorityRecovery,
      undefined,
      'canBypassGlobalBudgetForPriorityRecovery is retired',
    );

    const executedMoves = [];
    rebalancer.setLeader(true);
    rebalancer.getCurrentReplicas = () => [];
    rebalancer.getAvailableNodes = () => ([
      {node_id: 'node-1'},
      {node_id: 'node-2'},
      {node_id: 'node-3'},
    ]);
    rebalancer.movePlanner.calculateTargetState = async () => ({
      targetReplicaCount: 3,
    });
    rebalancer.movePlanner.calculateMoves = () => ([
      {type: MoveType.ADD, nodeId: 'node-1', replicaId: 'orders-runtime-svc-r1'},
      {type: MoveType.ADD, nodeId: 'node-2', replicaId: 'orders-runtime-svc-r2'},
      {type: MoveType.ADD, nodeId: 'node-3', replicaId: 'orders-runtime-svc-r3'},
    ]);
    rebalancer.movePlanner.applyPressureGating = async (moves) => moves;
    rebalancer.executeRebalancingMoves = async (moves) => {
      executedMoves.push(...moves);
      return moves.map((move) => ({success: true, operation: move.type}));
    };

    try {
      const result = await rebalancer.rebalance(
        TriggerType.PERIODIC,
        {targetReplicaCount: 3, placementConstraints: {}},
      );
      t.equal(result.success, true, 'rebalance completes without Layer 1 budget query');
      t.equal(gatewayCalls, 0, 'no Layer 1 global budget gateway read is issued');
      t.equal(
        executedMoves.length,
        Math.min(3, rebalancer.maxConcurrentMoves),
        'RUNTIME_SERVICE dispatches disjoint-host ADDs concurrently up to maxConcurrentMoves',
      );
    } finally {
      rebalancer.shutdown();
    }
  });
}

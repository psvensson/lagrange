// A create that fails terminally AFTER its target was admitted as a voter
// (the ack-loss wedge, F3 (d)): the target's SYNCING row is durable, the
// leader admitted it on that row, and its port is closed. The handler must
// publish FAILED before the operation can become terminal. The existing owner
// of failed-create target cleanup - the
// planner's FAILED_REPLICA cure, fed by the terminal failed create targets of
// the rebalancer's replica state - must cover an ADD as it covers a REPLACE,
// so the closed voter is removed (REMOVE -> REMOVING -> the row-driven
// RemoveNode) instead of leaving a group leaderless with it in its ConfState.
//
// M2: the cure never names a LIVE target (its row ACTIVE), and an ADD whose
// target went live is never failed at all: the operation owner's one
// post-intent no-fail guard (shared with REPLACE) completes it instead -
// even when the SYNCING step timer fires after the promotion.

import {unavailableRetainedRepairPorts} from '../test-helpers/retained-repair-ports.js';
import {OPERATION_RECONCILE_OUTCOME} from
  '../../src/rebalancer/operation-workflow-reconcile-outcome.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {ReplicaOperationRepository} from '../../src/rebalancer/replica-operation-repository.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {MovePlanner} from '../../src/rebalancer/move-planner.js';
import {
  MOVE_REASON,
  REBALANCER_ENTITY_TYPE,
  REBALANCER_MOVE_TYPE,
} from '../../src/rebalancer/rebalancer-constants.js';
import {OPERATION_METADATA_KEY, OperationType, ReplicaStatus} from
  '../../src/rebalancer/replica-status.js';
import {ReplicaOperationField} from
  '../../src/rebalancer/replica-operation-constants.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {REPLACE_POST_INTENT_FAILURE} from
  '../../src/rebalancer/operation-workflow-replace-owner.js';
import {buildFailedCreateCleanupToken} from
  '../../src/rebalancer/failed-create-cleanup-token.js';
import {
  armFailedCreateCleanupRelease,
  recoverReplicaCleanupReleaseDebt,
  runTerminalTransitionRepairAttempt,
} from '../../src/rebalancer/operation-workflow-terminal-transition-repair.js';
import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {REBALANCE_COORDINATOR_LOG_MSG} from
  '../../src/rebalancer/rebalancer-constants.js';
import {
  createMockCache,
  createObservationOnlyMutationPort,
  createTestCoordinator as createBaseTestCoordinator,
  createTestRebalancer,
} from './test-helpers.js';

function createTestCoordinator(options = {}) {
  const coordinator = createBaseTestCoordinator(options);
  coordinator.isPlacementAdmissionManagedEntityType = () => false;
  return coordinator;
}

const PARTITION_ID = 'orders-p1';
const TARGET_ID = 'orders-p1-r4';
const TARGET_NODE = 'node-4';
const CREATED_AT = 10;
const FAILED_STATE_ENTERED_AT = 20;
const CREATE_ADMISSION_TOKEN = 'create-admission-token';
const CREATE_ATTEMPT_TOKEN = 'create-attempt-token';

function terminalCleanupRemoveOperation(operationId = 'cleanup-release-op') {
  return {
    operationId,
    type: OperationType.REMOVE,
    partitionId: PARTITION_ID,
    replicaId: TARGET_ID,
    targetNodeId: TARGET_NODE,
    entityType: REBALANCER_ENTITY_TYPE.PARTITION,
    entityId: PARTITION_ID,
    status: 'removed',
    workflowStep: WORKFLOW_STEP.REMOVED,
    createdAt: 10, updatedAt: 50, completedAt: 50,
    stepsHistory: [{step: WORKFLOW_STEP.REMOVED, timestamp: 50}],
    [ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION]: {
      cleanup_token: buildFailedCreateCleanupToken('create-release-op'),
      create_attempt_token: CREATE_ATTEMPT_TOKEN,
    },
  };
}

function terminalCleanupRepairOwner(
  operation,
  deliveries = [],
  logs = [],
  options = {},
) {
  const scheduled = [];
  const repository = new ReplicaOperationRepository({
    ...unavailableRetainedRepairPorts(),
    nodeId: TARGET_NODE,
    controlPlaneSystemTableGateway: {
      submitMutation: createObservationOnlyMutationPort('terminal cleanup repair owner'),
    }});
  repository.queryReplicaOperationPersistenceAuthorityOperation = async () => operation;
  repository.queryTerminalReplicaCleanupOperations = async () => [operation];
  return {
    isShuttingDown: false,
    isInitialized: true,
    operationOwnershipFenceEpoch: 0,
    terminalTransitionRepairStateByOperationId: new Map(),
    terminalTransitionRepairTimerByOperationId: new Map(),
    repository,
    logger: {
      debug() {},
      info(message, context) {
        logs.push({level: 'info', message, context});
      },
      warn() {},
      error() {},
    },
    cloneOperationSnapshot: (candidate) => structuredClone(candidate),
    usesNativeRetryTimers: options.usesNativeRetryTimers === true,
    setTimeoutFn(callback) {
      const handle = {
        callback,
        unrefCalls: 0,
        unref() {
          this.unrefCalls += 1;
        },
      };
      scheduled.push(handle);
      return handle;
    },
    clearTimeoutFn() {},
    getOperationOwnerSingleFlightKey: (operationId) => `operation:${operationId}`,
    getOperationOwnershipFenceEpoch() {
      return this.operationOwnershipFenceEpoch;
    },
    operationWorkflowRunExclusive: async (_key, action) => action(),
    deliverReplicaOperationRequest: async (_operation, _target, request) => {
      deliveries.push(request);
      return deliveries.length === 1 ? buildDeliveryEnvelope(
        {
          acknowledged: false,
          deliveryState: 'deferred',
        }) : buildDeliveryEnvelope({
        acknowledged: true,
      }, {status: 'completed'});
    },
    scheduled,
  };
}

function lifecycleRow(status, stateEnteredAt = FAILED_STATE_ENTERED_AT,
  cleanupToken = null, createAttemptToken = CREATE_ATTEMPT_TOKEN,
  raftRole = null) {
  return {
    service_id: TARGET_ID,
    replica_id: TARGET_ID,
    group_id: null,
    service_type: 'partition',
    partition_id: PARTITION_ID,
    node_id: TARGET_NODE,
    address: `${TARGET_NODE}/partition/${TARGET_ID}`,
    raft_role: raftRole ?? (status === ReplicaStatus.ACTIVE ? 'follower' : 'learner'),
    status,
    cleanup_token: cleanupToken,
    create_attempt_token: createAttemptToken,
    created_at: CREATED_AT,
    state_entered_at: stateEnteredAt,
  };
}

function lifecyclePrecondition(row) {
  return {
    service_id: row.service_id,
    replica_id: row.replica_id,
    group_id: row.group_id,
    partition_id: row.partition_id,
    node_id: row.node_id,
    service_type: row.service_type,
    status: row.status,
    cleanup_token: row.cleanup_token ?? null,
    create_attempt_token: row.create_attempt_token ?? null,
    created_at: row.created_at,
    state_entered_at: row.state_entered_at,
  };
}

function operationRow(type, status, failedPrecondition = null) {
  const operationId = `op-${type}-${status}`;
  const stepsHistory = [{
    step: status === ReplicaStatus.FAILED ?
      WORKFLOW_STEP.FAILED : WORKFLOW_STEP.SYNCING,
    timestamp: 1,
  }];
  if (failedPrecondition) {
    stepsHistory[0][
      OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
    ] = failedPrecondition;
  }
  return {
    operation_id: operationId,
    type,
    partition_id: PARTITION_ID,
    replica_id: TARGET_ID,
    // A committed row names the coordinator node that wrote it.
    source_node_id: 'node-1',
    target_node_id: TARGET_NODE,
    status,
    workflow_step: status === ReplicaStatus.FAILED ?
      WORKFLOW_STEP.FAILED : WORKFLOW_STEP.SYNCING,
    completed_at: status === ReplicaStatus.FAILED ? 2 : null,
    created_at: 1,
    updated_at: 1,
    steps_history: JSON.stringify(stepsHistory),
    entity_type: REBALANCER_ENTITY_TYPE.PARTITION,
    entity_id: PARTITION_ID,
    create_admission_state: 'MATERIALIZED',
    create_admission_token: CREATE_ADMISSION_TOKEN,
    create_admission_replica_created_at: CREATED_AT,
    create_admission_attempt_token: CREATE_ATTEMPT_TOKEN,
    create_admission_previous_attempt_token: null,
    create_admission_attempt_seq: 1,
    create_admission_workflow_updated_at: 1,
    create_admission_owner_incarnation: 1,
  };
}

async function installCreateAdmissionAttempt(coordinator, operation) {
  const fields = {
    create_admission_state: 'MATERIALIZED',
    create_admission_token: CREATE_ADMISSION_TOKEN,
    create_admission_replica_created_at: CREATED_AT,
    create_admission_attempt_token: CREATE_ATTEMPT_TOKEN,
    create_admission_previous_attempt_token: null,
    create_admission_attempt_seq: 1,
    create_admission_workflow_updated_at: operation.updatedAt,
    create_admission_owner_incarnation: 1,
  };
  Object.assign(operation, {
    createAdmissionState: fields.create_admission_state,
    createAdmissionToken: fields.create_admission_token,
    createAdmissionReplicaCreatedAt:
      fields.create_admission_replica_created_at,
    createAdmissionAttemptToken: fields.create_admission_attempt_token,
    createAdmissionPreviousAttemptToken:
      fields.create_admission_previous_attempt_token,
    createAdmissionAttemptSeq: fields.create_admission_attempt_seq,
    createAdmissionWorkflowUpdatedAt:
      fields.create_admission_workflow_updated_at,
    createAdmissionOwnerIncarnation:
      fields.create_admission_owner_incarnation,
  });
  await coordinator.repository.controlPlaneSystemTableGateway.submitMutation({
    operation: 'update',
    tableName: SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    whereClause: {operation_id: operation.operationId},
    data: fields,
  });
}

// The planner's moves with the FAILED ADD's target beside the other
// replicas: above the target count (three others) or at it (two others).
const OTHERS_ABOVE_TARGET = Object.freeze(['node-1', 'node-2', 'node-3']);
function plannedMoves(rebalancer, targetStatus,
  {others = OTHERS_ABOVE_TARGET, targetFields = {}} = {}) {
  const currentReplicas = others.map(
    (nodeId, index) => ({replica_id: `orders-p1-r${index + 1}`,
      node_id: nodeId, status: ReplicaStatus.ACTIVE}));
  currentReplicas.push({replica_id: TARGET_ID, node_id: TARGET_NODE,
    status: targetStatus, ...targetFields});
  const planner = new MovePlanner({
    entityId: PARTITION_ID,
    entityType: REBALANCER_ENTITY_TYPE.PARTITION,
    moveStateProvider: {
      getAvailableNodes: () => [],
      getCurrentReplicas: () => currentReplicas,
      getHealthyReplicas: (replicas) => replicas.filter((replica) =>
        replica.status === ReplicaStatus.ACTIVE),
      getInFlightOperations: () => [],
      getGlobalTopologyBlockingInFlightOperations: () => [],
      getTerminalFailedReplaceTargetReplicaIds: () =>
        rebalancer.getTerminalFailedReplaceTargetReplicaIds(),
      getTerminalFailedCreateTargetReplicaIds: () =>
        rebalancer.getTerminalFailedCreateTargetReplicaIds(),
      getTerminalFailedCreateTargetClaims: (replicaId) =>
        rebalancer.getTerminalFailedCreateTargetClaims?.(replicaId) || [],
      getFailedCreateTargetCleanupPrecondition: (replicaId) =>
        rebalancer.getFailedCreateTargetCleanupPrecondition(replicaId),
      hasPendingMove: () => false,
      hasPendingAddForNode: () => false,
    },
  });
  return planner.calculateMoves(currentReplicas, {
    targetReplicaCount: 3,
    targetNodes: others.length === 3 ? others : [...others, TARGET_NODE],
    degraded: false,
  });
}

test('a terminally failed ADD leaves no admitted-but-closed target', async (t) => {
  t.beforeEach(() => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});
  });

  for (const type of [OperationType.ADD, OperationType.REPLACE]) {
    await t.test(`a FAILED ${type} names its target for cleanup`, async (t) => {
      const harness = await authoritativeCleanupHarness(
        ReplicaStatus.FAILED,
        {operationType: type},
      );
      try {
        await harness.rebalancer.refreshFailedCreateTargetCleanupDecisions();
        t.same([
          ...harness.rebalancer.getTerminalFailedReplaceTargetReplicaIds(),
        ], [TARGET_ID]);
      } finally {
        harness.rebalancer.shutdown();
        await harness.coordinator.shutdown();
      }
    });
  }

  await t.test('an in-flight ADD does not', async (t) => {
    const harness = await authoritativeCleanupHarness(
      ReplicaStatus.FAILED,
      {operationStatus: ReplicaStatus.SYNCING},
    );
    try {
      await harness.rebalancer.refreshFailedCreateTargetCleanupDecisions();
      t.same([
        ...harness.rebalancer.getTerminalFailedReplaceTargetReplicaIds(),
      ], []);
    } finally {
      harness.rebalancer.shutdown();
      await harness.coordinator.shutdown();
    }
  });

  await t.test('the planner removes the exact durably FAILED target of a ' +
    'terminal ADD and carries its owner precondition', async (t) => {
    const harness = await authoritativeCleanupHarness(ReplicaStatus.FAILED);
    try {
      await harness.rebalancer.refreshFailedCreateTargetCleanupDecisions();
      const moves = plannedMoves(harness.rebalancer, ReplicaStatus.SYNCING);
      t.equal(moves.length, 1);
      t.match(moves[0], {
        type: REBALANCER_MOVE_TYPE.REMOVE,
        replicaId: TARGET_ID,
        nodeId: TARGET_NODE,
        reason: MOVE_REASON.REPLICA_FAILED,
      });
      t.same(
        moves[0][
          ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
        ],
        lifecyclePrecondition(lifecycleRow(
          ReplicaStatus.FAILED,
          FAILED_STATE_ENTERED_AT,
          buildFailedCreateCleanupToken('op-ADD-failed'),
        )),
      );
    } finally {
      harness.rebalancer.shutdown();
      await harness.coordinator.shutdown();
    }
  });

  for (const type of [OperationType.ADD, OperationType.REPLACE]) {
    await t.test(`M2: a FAILED ${type} whose target is live (ACTIVE) names ` +
      'no cleanup target', async (t) => {
      const harness = await authoritativeCleanupHarness(
        ReplicaStatus.ACTIVE,
        {operationType: type},
      );
      try {
        await harness.rebalancer.refreshFailedCreateTargetCleanupDecisions();
        t.same([
          ...harness.rebalancer.getTerminalFailedReplaceTargetReplicaIds(),
        ], []);
      } finally {
        harness.rebalancer.shutdown();
        await harness.coordinator.shutdown();
      }
    });
  }

  await t.test('M2: the planner never plans a failed-target REMOVE of a ' +
    'FAILED ADD\'s live voter', async (t) => {
    const harness = await authoritativeCleanupHarness(ReplicaStatus.ACTIVE);
    try {
      await harness.rebalancer.refreshFailedCreateTargetCleanupDecisions();
      t.notOk(plannedMoves(harness.rebalancer, ReplicaStatus.ACTIVE,
        {others: ['node-1', 'node-2']})
        .some((move) => move.type === REBALANCER_MOVE_TYPE.REMOVE &&
          move.replicaId === TARGET_ID),
      'at the target count: no REMOVE of the healthy voter');
      t.notOk(plannedMoves(harness.rebalancer, ReplicaStatus.ACTIVE)
        .some((move) => move.reason === MOVE_REASON.REPLICA_FAILED),
      'above it: the surplus is ordinary placement, never a failed-target cure');
    } finally {
      harness.rebalancer.shutdown();
      await harness.coordinator.shutdown();
    }
  });
});

// The real operation owner (coordinator workflow owner) with the target's
// authoritative services row read through its repository.
async function addHarness({initialStep = WORKFLOW_STEP.SYNCING,
  raftRole = null} = {}) {
  const target = {
    status: ReplicaStatus.SYNCING,
    cleanupToken: null,
    raftRole,
    promoteAfterRead: false,
  };
  const coordinator = createTestCoordinator({
    nodeId: 'node-1',
    enableTimeouts: false,
    sqlQueryResults: {
      get 'FROM services WHERE service_id = ?'() {
        const result = {success: true, affectedRows: 1, rows: [
          lifecycleRow(target.status, FAILED_STATE_ENTERED_AT,
            target.cleanupToken, CREATE_ATTEMPT_TOKEN, target.raftRole),
        ]};
        if (target.promoteAfterRead) {
          target.promoteAfterRead = false;
          target.status = ReplicaStatus.ACTIVE;
        }
        return result;
      },
    },
  });
  const owner = coordinator.workflowOwner;
  const operation = await coordinator.createOperation({
    type: OperationType.ADD,
    partitionId: PARTITION_ID,
    entityType: 'partition',
    entityId: PARTITION_ID,
    nodeId: TARGET_NODE,
    replicaId: TARGET_ID,
  });
  await installCreateAdmissionAttempt(coordinator, operation);
  await owner.updateStep(operation, initialStep);
  target.operationId = operation.operationId;
  return {coordinator, owner, operation, target};
}

test('M2: an ADD whose target went live is never failed; it completes',
  async (t) => {
    t.beforeEach(() => {
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
      ConfigurationManager.getInstance().initialize({});
      LoggingService.getInstance().initialize({level: 'error'});
    });

    await t.test('the SYNCING step timer fires after the promotion: the ADD ' +
      'completes, not FAILED', async (t) => {
      const harness = await addHarness();
      try {
        const clock = {offsetMs: 0};
        harness.owner.timeSource = {now: () => Date.now() + clock.offsetMs};
        // The target is promoted (its row ACTIVE) as the timer fires: after
        // the timeout's progress reconcile read SYNCING, before its failure.
        harness.target.promoteAfterRead = true;
        clock.offsetMs = 3_600_000;
        await harness.owner.checkTimeouts();
        const persisted = await harness.coordinator.getOperation(
          harness.operation.operationId);
        t.equal(harness.target.status, ReplicaStatus.ACTIVE,
          'the timer fired after the promotion');
        t.equal(persisted.workflowStep, WORKFLOW_STEP.ACTIVE,
          'the ADD completed');
        t.not(persisted.status, ReplicaStatus.FAILED, 'never FAILED');
      } finally {
        await harness.coordinator.shutdown();
      }
    });

    await t.test('any failure of an ADD whose target is live is refused and ' +
      'completed', async (t) => {
      const harness = await addHarness();
      try {
        harness.target.status = ReplicaStatus.ACTIVE;
        await harness.owner.failOperation(harness.operation,
          'Timeout in SYNCING step after 300001ms');
        const persisted = await harness.coordinator.getOperation(
          harness.operation.operationId);
        t.equal(persisted.workflowStep, WORKFLOW_STEP.ACTIVE);
      } finally {
        await harness.coordinator.shutdown();
      }
    });

    await t.test('an ADD whose target is not live still fails', async (t) => {
      const harness = await addHarness();
      try {
        // The executor reports terminal create failure only after the
        // lifecycle owner has confirmed this exact durable FAILED generation.
        harness.target.status = ReplicaStatus.FAILED;
        harness.target.cleanupToken = buildFailedCreateCleanupToken(
          harness.operation.operationId,
        );
        await harness.owner.failOperation(harness.operation,
          'Timeout in SYNCING step after 300001ms');
        const persisted = await harness.coordinator.getOperation(
          harness.operation.operationId);
        t.equal(persisted.workflowStep, WORKFLOW_STEP.FAILED);
      } finally {
        await harness.coordinator.shutdown();
      }
    });

    await t.test('a SYNCING founding voter with routable address advances ' +
      'CREATING -> SYNCING instead of timing out into premature ACTIVE completion',
    async (t) => {
      const harness = await addHarness({
        initialStep: WORKFLOW_STEP.CREATING,
        raftRole: 'follower',
      });
      try {
        const clock = {offsetMs: 0};
        harness.owner.timeSource = {now: () => Date.now() + clock.offsetMs};
        // Exceed the 60s CREATING step timeout while the founding voter is
        // still SYNCING in participant release with a routable address.
        clock.offsetMs = 65_000;
        await harness.owner.checkTimeouts();
        const persisted = await harness.coordinator.getOperation(
          harness.operation.operationId);
        t.equal(persisted.workflowStep, WORKFLOW_STEP.SYNCING,
          'truthful SYNCING observation advances CREATING to SYNCING');
        t.equal(persisted.completedAt, null,
          'ADD must not complete prematurely while target services row is SYNCING');
        t.not(persisted.status, ReplicaStatus.ACTIVE);
      } finally {
        await harness.coordinator.shutdown();
      }
    });

    await t.test('failOperation does not completeInstead on a SYNCING ' +
      'founding voter with routable address', async (t) => {
      const harness = await addHarness({
        initialStep: WORKFLOW_STEP.SYNCING,
        raftRole: 'follower',
      });
      try {
        await harness.owner.failOperation(
          harness.operation,
          'Timeout in SYNCING step after 300001ms',
        );
        const persisted = await harness.coordinator.getOperation(
          harness.operation.operationId);
        t.equal(persisted.workflowStep, WORKFLOW_STEP.FAILED,
          'SYNCING voter is not treated as live ACTIVE completion');
        t.equal(persisted.status, ReplicaStatus.FAILED);
      } finally {
        await harness.coordinator.shutdown();
      }
    });
  });

async function authoritativeCleanupHarness(authoritativeStatus, options = {}) {
  const projectedTarget = lifecycleRow(ReplicaStatus.SYNCING);
  const operationStatus = options.operationStatus || ReplicaStatus.FAILED;
  const operationType = options.operationType || OperationType.ADD;
  const operationId = `op-${operationType}-${operationStatus}`;
  const cleanupToken = buildFailedCreateCleanupToken(operationId);
  const failedRow = lifecycleRow(
    ReplicaStatus.FAILED,
    FAILED_STATE_ENTERED_AT,
    cleanupToken,
  );
  const cache = createMockCache({
    services: [projectedTarget],
    replicaOperations: [operationRow(
      operationType,
      operationStatus,
      operationStatus === ReplicaStatus.FAILED ?
        lifecyclePrecondition(failedRow) : null,
    )],
  });
  const coordinator = createTestCoordinator({
    nodeId: 'node-1',
    enableTimeouts: false,
    systemTableCache: cache,
    sqlQueryResults: {
      get 'FROM services WHERE service_id = ?'() {
        if (options.authorityUnavailable === true) {
          return {success: false, error: 'authority unavailable'};
        }
        if (options.authoritativeAbsent === true) {
          return {success: true, affectedRows: 0, rows: []};
        }
        return {success: true, affectedRows: 1, rows: [{
          ...lifecycleRow(
            authoritativeStatus,
            options.authoritativeStateEnteredAt || FAILED_STATE_ENTERED_AT,
            authoritativeStatus === ReplicaStatus.FAILED ? cleanupToken : null,
            options.authoritativeCreateAttemptToken || CREATE_ATTEMPT_TOKEN,
          ),
        }]};
      },
    },
  });
  const rebalancer = createTestRebalancer({
    entityId: PARTITION_ID,
    nodeId: 'node-1',
    systemTableCache: cache,
    rebalanceCoordinator: coordinator,
  });
  return {cache, coordinator, rebalancer};
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return {promise, resolve};
}

test('M2 owner boundary: cleanup follows authoritative lifecycle, not a ' +
  'lagging SERVICES projection', async (t) => {
  t.beforeEach(() => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});
  });

  for (const [authoritativeStatus, expectedTargets] of [
    [ReplicaStatus.ACTIVE, []],
    [ReplicaStatus.FAILED, [TARGET_ID]],
  ]) {
    await t.test(`authoritative ${authoritativeStatus}`, async (t) => {
      const harness = await authoritativeCleanupHarness(authoritativeStatus);
      try {
        const observation = await harness.coordinator.repository
          .getActualReplicaObservation(
            TARGET_ID,
            PARTITION_ID,
            TARGET_NODE,
            {allowCacheFallback: false},
          );
        t.equal(observation.lifecycleStatus, authoritativeStatus,
          'the authoritative owner reports the paired lifecycle state');
        await harness.rebalancer.refreshFailedCreateTargetCleanupDecisions();
        t.same([
          ...harness.rebalancer
            .getTerminalFailedReplaceTargetReplicaIds(),
        ], expectedTargets,
        'the cleanup decision consumes the authoritative owner verdict');
        if (expectedTargets.length === 0) {
          t.notOk(plannedMoves(harness.rebalancer, ReplicaStatus.FAILED)
            .some((move) => move.reason === MOVE_REASON.REPLICA_FAILED),
          'projected FAILED cannot bypass an ineligible owner decision');
        }
      } finally {
        harness.rebalancer.shutdown();
        await harness.coordinator.shutdown();
      }
    });
  }

  for (const [label, options, targetFields, expectsGenericRepair] of [
    ['absent', {authoritativeAbsent: true}, {}, false],
    ['unavailable', {authorityUnavailable: true}, {}, false],
    ['newer formerly-live FAILED generation', {authoritativeStateEnteredAt:
      FAILED_STATE_ENTERED_AT + 1}, {
      previous_state: ReplicaStatus.ACTIVE,
      created_at: CREATED_AT,
      state_entered_at: FAILED_STATE_ENTERED_AT + 1,
      create_attempt_token: CREATE_ATTEMPT_TOKEN,
    }, true],
    ['newer create attempt', {authoritativeCreateAttemptToken:
      `${CREATE_ATTEMPT_TOKEN}-2`}, {
      previous_state: ReplicaStatus.SYNCING,
      created_at: CREATED_AT,
      state_entered_at: FAILED_STATE_ENTERED_AT,
      create_attempt_token: `${CREATE_ATTEMPT_TOKEN}-2`,
    }, false],
  ]) {
    await t.test(`authoritative ${label} is not cleanup eligibility`,
      async (t) => {
        const harness = await authoritativeCleanupHarness(
          ReplicaStatus.FAILED,
          options,
        );
        try {
          await harness.rebalancer.refreshFailedCreateTargetCleanupDecisions();
          t.same([
            ...harness.rebalancer.getTerminalFailedReplaceTargetReplicaIds(),
          ], []);
          const hasGenericRepair = plannedMoves(
            harness.rebalancer,
            ReplicaStatus.FAILED,
            {targetFields},
          ).some((move) => move.reason === MOVE_REASON.REPLICA_FAILED);
          t.equal(
            hasGenericRepair,
            expectsGenericRepair,
            expectsGenericRepair ?
              'later formerly-live generation returns to generic repair' :
              'create-phase ambiguity cannot become tokenless cleanup',
          );
        } finally {
          harness.rebalancer.shutdown();
          await harness.coordinator.shutdown();
        }
      });
  }

  await t.test('a projected create-phase FAILED row cannot outrun its ' +
    'operation projection or cleanup claim', async (t) => {
    const noOwnerDecision = {
      getTerminalFailedReplaceTargetReplicaIds: () => new Set(),
      getTerminalFailedCreateTargetReplicaIds: () => new Set(),
      getTerminalFailedCreateTargetClaims: () => [],
      getFailedCreateTargetCleanupPrecondition: () => null,
    };
    const moves = plannedMoves(noOwnerDecision, ReplicaStatus.FAILED, {
      targetFields: {
        previous_state: ReplicaStatus.SYNCING,
        cleanup_token: null,
      },
    });
    t.notOk(
      moves.some((move) => move.reason === MOVE_REASON.REPLICA_FAILED),
      'FAILED publication alone is not destructive cleanup authority',
    );
  });
});

test('REPLACE target failure records its authoritative cleanup generation',
  async (t) => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});
    let replaceTargetId = TARGET_ID;
    let replaceOperationId = null;
    const authoritativeReplaceTarget = () => ({
      ...lifecycleRow(
        ReplicaStatus.FAILED,
        FAILED_STATE_ENTERED_AT,
        buildFailedCreateCleanupToken(replaceOperationId),
      ),
      service_id: replaceTargetId,
      replica_id: replaceTargetId,
      address: `${TARGET_NODE}/partition/${replaceTargetId}`,
    });
    const cache = createMockCache({
      services: [
        lifecycleRow(ReplicaStatus.SYNCING),
        {
          ...lifecycleRow(ReplicaStatus.ACTIVE),
          service_id: 'orders-p1-r1',
          replica_id: 'orders-p1-r1',
          node_id: 'node-1',
        },
      ],
    });
    const coordinator = createTestCoordinator({
      nodeId: 'node-1',
      enableTimeouts: false,
      systemTableCache: cache,
      sqlQueryResults: {
        get 'FROM services WHERE service_id = ?'() {
          return {success: true, affectedRows: 1,
            rows: [authoritativeReplaceTarget()]};
        },
      },
    });
    const rebalancer = createTestRebalancer({
      entityId: PARTITION_ID,
      nodeId: 'node-1',
      systemTableCache: cache,
      rebalanceCoordinator: coordinator,
    });
    try {
      const operation = await coordinator.createOperation({
        type: OperationType.REPLACE,
        partitionId: PARTITION_ID,
        entityType: REBALANCER_ENTITY_TYPE.PARTITION,
        entityId: PARTITION_ID,
        sourceNodeId: 'node-1',
        nodeId: TARGET_NODE,
        replicaId: TARGET_ID,
      });
      await installCreateAdmissionAttempt(coordinator, operation);
      replaceTargetId = operation.replicaId;
      replaceOperationId = operation.operationId;
      operation.workflowStep = WORKFLOW_STEP.ACTIVE;
      operation.status = ReplicaStatus.ACTIVE;
      await coordinator.repository.persistOperationUpdate(operation);
      await coordinator.failOperation(
        operation,
        REPLACE_POST_INTENT_FAILURE.TARGET_DEAD_SOURCE_RETAINED,
        {replacePostIntentFailure:
          REPLACE_POST_INTENT_FAILURE.TARGET_DEAD_SOURCE_RETAINED},
      );

      const persisted = await coordinator.getOperation(operation.operationId);
      t.same(
        persisted.stepsHistory.at(-1)?.[
          OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
        ],
        lifecyclePrecondition(authoritativeReplaceTarget()),
        'the real failure owner persists the exact FAILED generation',
      );
      await rebalancer.refreshFailedCreateTargetCleanupDecisions();
      t.same([
        ...rebalancer.getTerminalFailedReplaceTargetReplicaIds(),
      ], [replaceTargetId],
      'the rebalancer consumes the owner-persisted REPLACE decision');
    } finally {
      rebalancer.shutdown();
      await coordinator.shutdown();
    }
  });

test('M2 concurrency: a SYNCING observation cannot fail an ADD after its ' +
  'target activates and the operation completes', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
  const harness = await addHarness();
  const observed = deferred();
  const release = deferred();
  const originalObservation = harness.coordinator.repository
    .getActualReplicaObservation
    .bind(harness.coordinator.repository);
  let pauseOnce = true;
  harness.coordinator.repository.getActualReplicaObservation = async (...args) => {
    const observation = await originalObservation(...args);
    if (pauseOnce) {
      pauseOnce = false;
      observed.resolve(observation);
      await release.promise;
    }
    return observation;
  };
  try {
    const failure = harness.coordinator.failOperation(
      harness.operation,
      'timeout racing target activation',
    );
    const captured = await observed.promise;
    t.equal(captured.lifecycleStatus, ReplicaStatus.SYNCING,
      'failure admission captured the pre-activation state');
    harness.target.status = ReplicaStatus.ACTIVE;
    await harness.coordinator.completeOperation(harness.operation);
    release.resolve();
    await failure;
    const persisted = await harness.coordinator.getOperation(
      harness.operation.operationId,
    );
    t.equal(persisted.workflowStep, WORKFLOW_STEP.ACTIVE,
      'the stale failure observation cannot overwrite completion');
    t.not(persisted.status, ReplicaStatus.FAILED);
  } finally {
    release.resolve();
    await harness.coordinator.shutdown();
  }
});

test('a FAILED observation cannot terminalize after its create generation ' +
  'restarts', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
  const harness = await addHarness();
  const terminalWriteReached = deferred();
  const releaseTerminalWrite = deferred();
  const persist = harness.coordinator.repository.persistOperationUpdate
    .bind(harness.coordinator.repository);
  harness.coordinator.repository.persistOperationUpdate =
    async (operation, options) => {
      if (operation.workflowStep === WORKFLOW_STEP.FAILED) {
        terminalWriteReached.resolve();
        await releaseTerminalWrite.promise;
      }
      return persist(operation, options);
    };
  try {
    harness.target.status = ReplicaStatus.FAILED;
    harness.target.cleanupToken = buildFailedCreateCleanupToken(
      harness.operation.operationId,
    );
    const failure = harness.owner.failOperation(
      harness.operation,
      'failed observation racing create retry',
    );
    await terminalWriteReached.promise;
    harness.target.status = ReplicaStatus.CREATING;
    harness.target.cleanupToken = null;
    releaseTerminalWrite.resolve();
    await failure;
    const persisted = await harness.coordinator.getOperation(
      harness.operation.operationId,
    );
    t.not(persisted.workflowStep, WORKFLOW_STEP.FAILED,
      'the stale FAILED generation cannot terminalize the live retry');
  } finally {
    releaseTerminalWrite.resolve();
    await harness.coordinator.shutdown();
  }
});

test('terminal cleanup release re-drives until the exact handler ACK',
  async (t) => {
    const operation = terminalCleanupRemoveOperation();
    const deliveries = [];
    const logs = [];
    const owner = terminalCleanupRepairOwner(operation, deliveries, logs);
    t.equal(armFailedCreateCleanupRelease(owner, operation), true);

    owner.terminalTransitionRepairTimerByOperationId.delete(
      operation.operationId,
    );
    await runTerminalTransitionRepairAttempt(owner, operation.operationId);
    t.equal(deliveries.length, 1, 'the durable terminal owner sends one wake');
    t.ok(owner.terminalTransitionRepairStateByOperationId.has(
      operation.operationId,
    ), 'a transport failure retains the existing terminal repair owner');

    owner.terminalTransitionRepairTimerByOperationId.delete(
      operation.operationId,
    );
    await runTerminalTransitionRepairAttempt(owner, operation.operationId);
    t.equal(deliveries.length, 2,
      'later transport availability re-drives the same cleanup');
    t.equal(deliveries[1][ReplicaOperationField.OPERATION_ID],
      operation.operationId);
    t.notOk(owner.terminalTransitionRepairStateByOperationId.has(
      operation.operationId,
    ), 'only the exact COMPLETED release ACK clears retry ownership');
    t.match(logs, [{
      level: 'info',
      message: REBALANCE_COORDINATOR_LOG_MSG
        .FAILED_CREATE_CLEANUP_RELEASE_SUCCEEDED,
      context: {
        operationId: operation.operationId,
        workflowStep: WORKFLOW_STEP.REMOVED,
        partitionId: PARTITION_ID,
        targetNodeId: TARGET_NODE,
        attempt: 1,
      },
    }], 'the successful retry stop emits its typed owner evidence');
  });

test('terminal cleanup release unrefs only native retry timers', (t) => {
  const operation = terminalCleanupRemoveOperation(
    'cleanup-release-native-timer',
  );
  const nativeOwner = terminalCleanupRepairOwner(
    operation,
    [],
    [],
    {usesNativeRetryTimers: true},
  );
  const injectedOwner = terminalCleanupRepairOwner(operation);

  t.equal(armFailedCreateCleanupRelease(nativeOwner, operation), true);
  t.equal(nativeOwner.scheduled[0].unrefCalls, 1,
    'native background repair cannot keep an idle process alive');
  t.equal(armFailedCreateCleanupRelease(injectedOwner, operation), true);
  t.equal(injectedOwner.scheduled[0].unrefCalls, 0,
    'an injected deterministic scheduler remains observable');
  t.end();
});

test('terminal cleanup release refuses a claim without its exact create ' +
  'attempt token', (t) => {
  const operation = terminalCleanupRemoveOperation(
    'cleanup-release-missing-attempt',
  );
  delete operation[
    ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
  ].create_attempt_token;
  const owner = terminalCleanupRepairOwner(operation);
  t.equal(armFailedCreateCleanupRelease(owner, operation), false,
    'the cleanup token alone cannot reconstruct REMOVE delivery authority');
  t.equal(owner.terminalTransitionRepairStateByOperationId.size, 0,
    'no retry owner is retained for an incomplete cleanup claim');
  t.end();
});

test('coordinator recovery reconstructs terminal cleanup release debt',
  async (t) => {
    const operation = terminalCleanupRemoveOperation(
      'cleanup-release-after-coordinator-restart',
    );
    const deliveries = [{bootstrap: true}];
    const owner = terminalCleanupRepairOwner(operation, deliveries);
    t.equal(await recoverReplicaCleanupReleaseDebt(owner), 1,
      'the authoritative terminal scan reconstructs one release owner');
    t.ok(owner.terminalTransitionRepairStateByOperationId.has(
      operation.operationId,
    ));

    owner.terminalTransitionRepairTimerByOperationId.delete(
      operation.operationId,
    );
    await runTerminalTransitionRepairAttempt(owner, operation.operationId);
    t.notOk(owner.terminalTransitionRepairStateByOperationId.has(
      operation.operationId,
    ), 'coordinator restart alone drives release to terminal ACK');
  });

test('pre-intent REPLACE failure settles without fabricating cleanup ' +
  'authority', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
  for (const [label, result] of [
    ['ACTIVE', {success: true, affectedRows: 1,
      rows: [lifecycleRow(ReplicaStatus.ACTIVE)]}],
    ['ABSENT', {success: true, affectedRows: 0, rows: []}],
    ['UNAVAILABLE', {success: false, error: 'authority unavailable'}],
  ]) {
    await t.test(label, async (t) => {
      const coordinator = createTestCoordinator({
        nodeId: 'node-1',
        enableTimeouts: false,
        sqlQueryResults: {
          get 'FROM services WHERE service_id = ?'() {
            return result;
          },
        },
      });
      try {
        const operation = await coordinator.createOperation({
          type: OperationType.REPLACE,
          partitionId: PARTITION_ID,
          entityType: REBALANCER_ENTITY_TYPE.PARTITION,
          entityId: PARTITION_ID,
          sourceNodeId: 'node-1',
          nodeId: TARGET_NODE,
          replicaId: TARGET_ID,
        });
        await coordinator.failOperation(operation, `pre-intent ${label}`);
        const persisted = await coordinator.getOperation(
          operation.operationId,
        );
        t.equal(persisted.workflowStep, WORKFLOW_STEP.FAILED,
          `${label} does not block ordinary terminal settlement`);
        t.equal(
          persisted.stepsHistory.at(-1)?.[
            OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
          ],
          undefined,
          `${label} cannot fabricate deletion authority`,
        );
      } finally {
        await coordinator.shutdown();
      }
    });
  }
});

// Quest fresh-create-failure-after-committed-admission, receipt
// failed-create-without-owner-not-protected. Run b26d2c090's r4: a FAILED
// target whose create failed after its admission may have committed
// (previous_state syncing) under a terminal FAILED ADD. With the target-side
// cleanup claim, the planner removes it through decideFailedCreateTargetCleanup
// although check 2 (previous_state) and check 3 (terminal create target)
// would otherwise protect it; without a claim (a failure before any admission
// input) the target stays protected for the coordinator's re-dispatch.
test('L3: the claimed FAILED target of a create that failed after admission ' +
  'input is removed; an unclaimed one stays protected', async (t) => {
  t.beforeEach(() => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});
  });

  await t.test('claimed: REMOVE with the owner precondition', async (t) => {
    const harness = await authoritativeCleanupHarness(ReplicaStatus.FAILED);
    try {
      await harness.rebalancer.refreshFailedCreateTargetCleanupDecisions();
      const moves = plannedMoves(harness.rebalancer, ReplicaStatus.FAILED, {
        targetFields: {previous_state: ReplicaStatus.SYNCING,
          cleanup_token: buildFailedCreateCleanupToken('op-ADD-failed')},
      });
      t.equal(moves.length, 1);
      t.match(moves[0], {type: REBALANCER_MOVE_TYPE.REMOVE, replicaId: TARGET_ID,
        reason: MOVE_REASON.REPLICA_FAILED});
      t.ok(moves[0][ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION],
        'the REMOVE carries the claimed lifecycle generation');
    } finally {
      harness.rebalancer.shutdown();
      await harness.coordinator.shutdown();
    }
  });

  await t.test('unclaimed: no REMOVE (re-dispatchable)', async (t) => {
    const unclaimed = {
      getTerminalFailedReplaceTargetReplicaIds: () => new Set(),
      getTerminalFailedCreateTargetReplicaIds: () => new Set([TARGET_ID]),
      getTerminalFailedCreateTargetClaims: () => [],
      getFailedCreateTargetCleanupPrecondition: () => null,
    };
    const moves = plannedMoves(unclaimed, ReplicaStatus.FAILED, {
      targetFields: {previous_state: ReplicaStatus.CREATING, cleanup_token: null},
    });
    t.same(moves.filter((move) => move.replicaId === TARGET_ID), [],
      'an unclaimed pre-admission failed target is not removed by the planner');
  });

  await t.test('unclaimed pre-runtime FAILED row stays non-terminal for in-flight ' +
    'pre-sync ADD/REPLACE, while claimed or terminalized rows close cleanup',
  async (t) => {
    const unclaimedFailedRow = {
      ...lifecycleRow(ReplicaStatus.FAILED, FAILED_STATE_ENTERED_AT, null),
      previous_state: ReplicaStatus.CREATING,
    };
    const cache = createMockCache({
      services: [unclaimedFailedRow],
      replicaOperations: [],
    });
    let authoritativeRow = unclaimedFailedRow;
    const coordinator = createTestCoordinator({
      nodeId: 'node-1',
      enableTimeouts: false,
      systemTableCache: cache,
      sqlQueryResults: {
        get 'FROM services WHERE service_id = ?'() {
          return {success: true, affectedRows: 1, rows: [authoritativeRow]};
        },
      },
    });
    const rebalancer = createTestRebalancer({
      entityId: PARTITION_ID,
      nodeId: 'node-1',
      systemTableCache: cache,
      rebalanceCoordinator: coordinator,
    });
    try {
      const owner = coordinator.workflowOwner;
      const replaceOp = await coordinator.createOperation({
        type: OperationType.REPLACE,
        partitionId: PARTITION_ID,
        entityType: REBALANCER_ENTITY_TYPE.PARTITION,
        entityId: PARTITION_ID,
        sourceNodeId: 'node-1',
        nodeId: TARGET_NODE,
        replicaId: TARGET_ID,
      });
      unclaimedFailedRow.service_id = replaceOp.replicaId;
      unclaimedFailedRow.replica_id = replaceOp.replicaId;
      unclaimedFailedRow.address = `${TARGET_NODE}/partition/${replaceOp.replicaId}`;
      cache.upsert(SYSTEM_TABLE_NAME.SERVICES, replaceOp.replicaId, unclaimedFailedRow);
      await installCreateAdmissionAttempt(coordinator, replaceOp);
      await owner.updateStep(replaceOp, WORKFLOW_STEP.CREATING);

      // Positive witness: unclaimed pre-runtime FAILED does not trigger target
      // progress during transition retry grace and does not fail pre-sync REPLACE.
      t.equal(owner.hasObservedOperationRowTargetProgress(replaceOp), false,
        'unclaimed pre-runtime FAILED is not observed target progress');
      t.equal(
        await owner.reconcileObservedTargetProgressDuringTransitionGrace(
          replaceOp, Date.now()),
        OPERATION_RECONCILE_OUTCOME.WAITING,
        'unclaimed pre-runtime FAILED does not break active transition retry grace',
      );
      const reconciledPreSync = await owner.getReconciledReplicaStatus(
        replaceOp.replicaId,
        replaceOp.partitionId,
        replaceOp.targetNodeId,
        {ignoreUnclaimedPreRuntimeFailedCreate: true},
      );
      t.equal(reconciledPreSync, null,
        'pre-sync create status reconciliation ignores unclaimed pre-runtime FAILED');
      await owner.reconcileOperationLifecycle(replaceOp);
      const afterReconcile = await coordinator.getOperation(replaceOp.operationId);
      t.not(afterReconcile.workflowStep, WORKFLOW_STEP.FAILED,
        'in-flight pre-sync REPLACE is not failed by unclaimed pre-runtime FAILED row');

      // Recovery path witness: if the create operation terminally fails while
      // the target row is still unclaimed FAILED for its exact attempt token,
      // failOperation does not record a null-token precondition; instead,
      // refreshFailedCreateTargetCleanupDecisions normalizes the row to an
      // operation-bound cleanup_token before admitting it for cleanup.
      await owner.failOperation(replaceOp, 'Step timeout exhausted');
      const terminalReplace = await coordinator.getOperation(replaceOp.operationId);
      t.equal(terminalReplace.workflowStep, WORKFLOW_STEP.FAILED);
      t.equal(
        terminalReplace.stepsHistory.at(-1)?.[
          OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
        ],
        undefined,
        'terminal create failure does not persist a null-token cleanup precondition',
      );
      await rebalancer.refreshFailedCreateTargetCleanupDecisions();
      t.equal(
        unclaimedFailedRow.cleanup_token,
        buildFailedCreateCleanupToken(replaceOp.operationId),
        'participant claim normalization stamps the operation-bound cleanup token',
      );
      t.same(
        [...rebalancer.getTerminalFailedReplaceTargetReplicaIds()],
        [replaceOp.replicaId],
        'normalized FAILED row of a terminal operation is admitted for cleanup',
      );
      t.equal(
        rebalancer.getFailedCreateTargetCleanupPrecondition(replaceOp.replicaId)
          ?.cleanup_token,
        buildFailedCreateCleanupToken(replaceOp.operationId),
        'cleanup precondition carries the non-null operation-bound cleanup token',
      );

      // Inverse counterexample: a claimed FAILED row immediately counts as
      // target progress and terminal replica failure for a pre-sync create.
      const claimedRow = {
        ...unclaimedFailedRow,
        cleanup_token: buildFailedCreateCleanupToken('op-claimed'),
      };
      authoritativeRow = claimedRow;
      cache.upsert(SYSTEM_TABLE_NAME.SERVICES, replaceOp.replicaId, claimedRow);
      t.equal(
        await owner.getReconciledReplicaStatus(
          replaceOp.replicaId,
          replaceOp.partitionId,
          replaceOp.targetNodeId,
          {ignoreUnclaimedPreRuntimeFailedCreate: true},
        ),
        ReplicaStatus.FAILED,
        'claimed FAILED row is never ignored during status reconciliation',
      );
    } finally {
      rebalancer.shutdown();
      await coordinator.shutdown();
    }
  });

  await t.test('delayed FAILED row landing after terminal failOperation ' +
    'admits matching create-attempt incarnation for cleanup', async (t) => {
    const delayedFailedRow = {
      ...lifecycleRow(ReplicaStatus.FAILED, FAILED_STATE_ENTERED_AT, null),
      previous_state: ReplicaStatus.PENDING,
    };
    const cache = createMockCache({
      services: [],
      replicaOperations: [],
    });
    let authoritativeAvailable = false;
    const coordinator = createTestCoordinator({
      nodeId: 'node-1',
      enableTimeouts: false,
      systemTableCache: cache,
      sqlQueryResults: {
        get 'FROM services WHERE service_id = ?'() {
          if (!authoritativeAvailable) {
            return {success: false, error: 'authority unavailable'};
          }
          return {success: true, affectedRows: 1, rows: [delayedFailedRow]};
        },
      },
    });
    const rebalancer = createTestRebalancer({
      entityId: PARTITION_ID,
      nodeId: 'node-1',
      systemTableCache: cache,
      rebalanceCoordinator: coordinator,
    });
    try {
      const owner = coordinator.workflowOwner;
      const replaceOp = await coordinator.createOperation({
        type: OperationType.REPLACE,
        partitionId: PARTITION_ID,
        entityType: REBALANCER_ENTITY_TYPE.PARTITION,
        entityId: PARTITION_ID,
        sourceNodeId: 'node-1',
        nodeId: TARGET_NODE,
        replicaId: TARGET_ID,
      });
      delayedFailedRow.service_id = replaceOp.replicaId;
      delayedFailedRow.replica_id = replaceOp.replicaId;
      delayedFailedRow.address = `${TARGET_NODE}/partition/${replaceOp.replicaId}`;
      await installCreateAdmissionAttempt(coordinator, replaceOp);
      await owner.updateStep(replaceOp, WORKFLOW_STEP.CREATING);
      await owner.failOperation(replaceOp, 'Step timeout exhausted');
      const terminalReplace = await coordinator.getOperation(
        replaceOp.operationId,
      );
      t.equal(
        terminalReplace.stepsHistory.at(-1)?.[
          OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
        ],
        undefined,
        'settlement while authority is unavailable records no precondition',
      );

      authoritativeAvailable = true;
      cache.upsert(SYSTEM_TABLE_NAME.SERVICES, replaceOp.replicaId, delayedFailedRow);
      await rebalancer.refreshFailedCreateTargetCleanupDecisions();
      t.same(
        [...rebalancer.getTerminalFailedReplaceTargetReplicaIds()],
        [replaceOp.replicaId],
        'delayed FAILED row matching exact create admission incarnation is admitted for cleanup',
      );
    } finally {
      rebalancer.shutdown();
      await coordinator.shutdown();
    }
  });

  await t.test('abandoned ROTATING and post-markProgress FAILED terminal ADD claims and plans REMOVE for T1 FAILED row, while completed rotation rejects T1', async (t) => {
    for (const [label, admissionState, previousAttempt, expectEligible] of [
      ['ROTATING abandoned rotation', 'ROTATING', CREATE_ATTEMPT_TOKEN, true],
      ['FAILED post-markProgress abandoned rotation', 'FAILED', CREATE_ATTEMPT_TOKEN, true],
      ['completed rotation (previous cleared)', 'FAILED', null, false],
    ]) {
      const attempt2 = `${CREATE_ADMISSION_TOKEN}:attempt:2`;
      const targetRow = {
        ...lifecycleRow(ReplicaStatus.FAILED, FAILED_STATE_ENTERED_AT, null),
        previous_state: ReplicaStatus.PENDING,
        create_attempt_token: CREATE_ATTEMPT_TOKEN,
      };
      const opRow = {
        ...operationRow(OperationType.ADD, ReplicaStatus.FAILED),
        operation_id: `add-abandoned-rot-${admissionState.toLowerCase()}`,
        create_admission_state: admissionState,
        create_admission_attempt_token: attempt2,
        create_admission_previous_attempt_token: previousAttempt,
        create_admission_attempt_seq: 2,
      };
      const cache = createMockCache({
        services: [targetRow],
        replicaOperations: [opRow],
      });
      const coordinator = createTestCoordinator({
        nodeId: 'node-1',
        enableTimeouts: false,
        systemTableCache: cache,
        sqlQueryResults: {
          get 'FROM services WHERE service_id = ?'() {
            const latest = cache.get(SYSTEM_TABLE_NAME.SERVICES, TARGET_ID);
            return {success: true, affectedRows: 1, rows: latest ? [latest] : []};
          },
        },
      });
      const rebalancer = createTestRebalancer({
        entityId: PARTITION_ID,
        nodeId: 'node-1',
        systemTableCache: cache,
        rebalanceCoordinator: coordinator,
      });
      try {
        await rebalancer.refreshFailedCreateTargetCleanupDecisions();
        const eligible = [...rebalancer.getTerminalFailedReplaceTargetReplicaIds()];
        t.same(eligible, expectEligible ? [TARGET_ID] : [], `${label}: eligibility verdict`);
        const latestRow = cache.get(SYSTEM_TABLE_NAME.SERVICES, TARGET_ID);
        const moves = plannedMoves(rebalancer, ReplicaStatus.FAILED, {targetFields: latestRow});
        const removeMove = moves.find((move) =>
          move.replicaId === TARGET_ID && move.reason === MOVE_REASON.REPLICA_FAILED);
        if (expectEligible) {
          t.ok(removeMove, `${label}: MovePlanner emits REMOVE for claimed T1 row`);
          t.equal(
            removeMove[ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION]
              ?.create_attempt_token,
            CREATE_ATTEMPT_TOKEN,
            `${label}: REMOVE precondition binds exact T1 attempt`,
          );
          t.equal(latestRow.cleanup_token, buildFailedCreateCleanupToken(opRow.operation_id));
        } else {
          t.notOk(removeMove, `${label}: stale T1 row is refused after completed rotation`);
          t.equal(latestRow.cleanup_token, null);
        }
      } finally {
        rebalancer.shutdown();
        await coordinator.shutdown();
      }
    }
  });
});

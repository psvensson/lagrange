import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import Database from 'better-sqlite3';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  COLUMN,
  NODE_STATE,
  SERVICE_STATUS,
  STATE,
  TABLES,
  UNIFIED_SERVICE_TYPE,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {NodeJoiningService} from '../../src/bootstrap/node-joining-service.js';
import {
  createPartitionConstructionHandoff,
} from '../../src/bootstrap/shared/partition-service-construction.js';
import {planAutonomousPermanentLossRecovery} from
  '../../src/node/replica-handler-membership-recovery-decision.js';
import {
  ensureMembershipRecoveryTables,
  markLocalReplicaExcludedFence,
  recordPartitionMemberBinding,
  validateMembershipRecoveryIntentAtLogEntry,
} from '../../src/partition/partition-membership-recovery-store.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR as RECOVERY_ERROR,
} from '../../src/partition/partition-membership-recovery-constants.js';
import {
  PARTITION_REPLICA_MEMBERSHIP_STATE,
} from '../../src/partition/partition-replica-membership-constants.js';
import {PartitionService} from '../../src/partition/partition-service-assembly.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
} from '../../src/raft/raft-committed-membership-constants.js';
import {
  durableRecordBootstrap,
  genesisStamp,
} from '../../src/raft/raft-committed-membership-stamp.js';
import {raftRsConfStateKey} from '../../src/raft/raft-rs-conf-state-key.js';
import {
  RaftRsPeerIdentityRegistry,
  deriveRaftRsPeerId,
} from '../../src/raft/raft-rs-peer-identity.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {
  OPERATION_RECONCILE_OUTCOME,
} from '../../src/rebalancer/operation-workflow-reconcile-outcome.js';
import {
  REPLACE_POST_INTENT_FAILURE,
  reconcileAbsentReplaceTargetViaCommittedMembership,
} from '../../src/rebalancer/operation-workflow-replace-owner.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {OperationType} from '../../src/rebalancer/replica-operation-progress.js';
import {
  ReplicaStatus,
  createOperation,
} from '../../src/rebalancer/replica-status.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {
  clearFixtureSingletons,
  resetFixtureSingletons,
} from '../test-helpers/participant-transaction-fixture.js';
import {
  createLifecycleServiceRow,
  createLifecycleStateStore,
  createPartitionRow,
} from '../test-helpers/lifecycle-state-store.js';
import {createInProcessMockTransport} from
  '../test-helpers/replica-handler-identity-fixture.js';
import {
  createTestCoordinator,
  withAuthoritativeReadDefaults,
} from './test-helpers.js';

const NOW_MS = 3_000_000;
const PARTITION_ID = 'replica_operations-p1';

beforeEach(() => {
  resetFixtureSingletons();
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'n1'},
    logging: {level: 'error'},
  });
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(clearFixtureSingletons);

function buildActiveReplaceOperation({
  operationId = 'pl-replica_operations-p1-435-0',
  partitionId = PARTITION_ID,
  sourceReplicaId = `${PARTITION_ID}-r1`,
  targetReplicaId = 'replace-replica-db3f56ca',
  sourceNodeId = 'n1',
  targetNodeId = 'n4',
} = {}) {
  const op = createOperation({
    operationId,
    type: OperationType.REPLACE,
    partitionId,
    entityType: UNIFIED_SERVICE_TYPE.PARTITION,
    entityId: partitionId,
    replicaId: targetReplicaId,
    sourceReplicaId,
    sourceNodeId,
    targetNodeId,
  });
  op.entityType = UNIFIED_SERVICE_TYPE.PARTITION;
  op.entityId = partitionId;
  op.ownerNodeId = sourceNodeId;
  op.sourceReplicaId = sourceReplicaId;
  op.status = ReplicaStatus.ACTIVE;
  op.workflowStep = WORKFLOW_STEP.ACTIVE;
  op.createdAt = NOW_MS - 1_000;
  op.updatedAt = NOW_MS - 500;
  op.stepsHistory = [{
    step: WORKFLOW_STEP.ACTIVE,
    timestamp: NOW_MS - 500,
    sourceReplicaId,
    ownerNodeId: sourceNodeId,
  }];
  return op;
}

function makeReplaceHarness({
  sourceReplicaId = `${PARTITION_ID}-r1`,
  survivorReplicaId = `${PARTITION_ID}-r2`,
  survivor2ReplicaId = `${PARTITION_ID}-r3`,
  targetReplicaId = 'replace-replica-db3f56ca',
  targetInCache = false,
  targetInDurableStore = false,
  committedVoters,
  committedLearners = [],
  sourceMembershipState = PARTITION_REPLICA_MEMBERSHIP_STATE.VOTER,
}) {
  const baseServices = [
    createLifecycleServiceRow({
      serviceId: sourceReplicaId,
      replicaId: sourceReplicaId,
      partitionId: PARTITION_ID,
      nodeId: 'n1',
      status: SERVICE_STATUS.ACTIVE,
      raftRole: RAFT_ROLE.LEADER,
    }),
    createLifecycleServiceRow({
      serviceId: survivorReplicaId,
      replicaId: survivorReplicaId,
      partitionId: PARTITION_ID,
      nodeId: 'n2',
      status: SERVICE_STATUS.ACTIVE,
      raftRole: RAFT_ROLE.FOLLOWER,
    }),
    createLifecycleServiceRow({
      serviceId: survivor2ReplicaId,
      replicaId: survivor2ReplicaId,
      partitionId: PARTITION_ID,
      nodeId: 'n3',
      status: SERVICE_STATUS.ACTIVE,
      raftRole: RAFT_ROLE.FOLLOWER,
    }),
  ];
  const targetRow = createLifecycleServiceRow({
    serviceId: targetReplicaId,
    replicaId: targetReplicaId,
    partitionId: PARTITION_ID,
    nodeId: 'n4',
    status: SERVICE_STATUS.ACTIVE,
    raftRole: RAFT_ROLE.FOLLOWER,
  });
  const store = createLifecycleStateStore({
    services: targetInDurableStore ? [...baseServices, targetRow] : baseServices,
    partitions: [{
      ...createPartitionRow({partitionId: PARTITION_ID, nodeId: 'n1'}),
      replica_count: 3,
    }],
  });
  if (!targetInCache) {
    store.removeProjection(TABLES.SERVICES, targetReplicaId);
  }

  const observationFor = (replicaId) => Object.freeze({
    state: sourceMembershipState,
    replicaId,
    partitionId: PARTITION_ID,
    term: 4,
    commitIndex: 42,
    appliedIndex: 42,
    gateOpen: true,
    leaderReplicaId: committedVoters[0],
    voterReplicaIds: committedVoters,
    votersOutgoingReplicaIds: [],
    learnerReplicaIds: committedLearners,
    role: sourceMembershipState === PARTITION_REPLICA_MEMBERSHIP_STATE.VOTER ? 'VOTER' : 'ABSENT',
    transferWindowMaxMs: 5_000,
  });

  const coordinator = createTestCoordinator({
    nodeId: 'n4',
    replaceWitness: false,
    systemTableCache: store.cache,
    messageRouter: {
      getConnectionState: () => STATE.CONNECTED,
      pingNode: async () => true,
      isOutboundQueueAvailable: () => true,
      deliver: async (_target, payload) => {
        if (payload?.[ReplicaOperationField.TYPE] ===
            ReplicaOperationMessageType.READ_REPLICA_MEMBERSHIP) {
          const askedReplicaId = payload[ReplicaOperationField.REPLICA_ID];
          if (askedReplicaId === targetReplicaId) {
            return buildDeliveryEnvelope(
              {acknowledged: false, noHandler: true},
              {status: ReplicaOperationResponseStatus.NOT_FOUND},
            );
          }
          return buildDeliveryEnvelope({acknowledged: true}, {
            status: ReplicaOperationResponseStatus.COMPLETED,
            [ReplicaOperationField.MEMBERSHIP]: observationFor(askedReplicaId),
          });
        }
        return buildDeliveryEnvelope({acknowledged: true}, {
          status: ReplicaOperationResponseStatus.ERROR,
          error: 'unexpected_message',
        });
      },
      registerHandler: () => {},
      unregisterHandler: () => {},
    },
  });

  const coordGateway = coordinator.repository.controlPlaneSystemTableGateway;
  const baseCoordRead = coordGateway.readAuthoritativeRows.bind(coordGateway);
  coordGateway.readAuthoritativeRows = async (tableName, sql, params, options) => {
    if (tableName === TABLES.SERVICES) {
      const result = await store.gateway.readAuthoritativeRows(tableName, sql, params, options);
      return withAuthoritativeReadDefaults(tableName, result, options);
    }
    return withAuthoritativeReadDefaults(
      tableName,
      await baseCoordRead(tableName, sql, params, options),
      options,
    );
  };

  return {coordinator, store};
}

// ---------------------------------------------------------------------------
// Test A (Owner 1): Retired/absent REPLACE target in ACTIVE reconciled via
// corroborated committed Raft membership
// ---------------------------------------------------------------------------

test('Test A (Owner 1): ACTIVE REPLACE whose target was retired via ' +
  'directSourceRetirement fails cleanly with TARGET_DEAD_SOURCE_RETAINED; ' +
  'negative control still defers when target remains a committed Raft voter', async () => {
  const sourceReplicaId = `${PARTITION_ID}-r1`;
  const survivorReplicaId = `${PARTITION_ID}-r2`;
  const survivor2ReplicaId = `${PARTITION_ID}-r3`;
  const targetReplicaId = 'replace-replica-db3f56ca';

  // A1: T was retired via directSourceRetirement (4 -> 3); T's SERVICES row deleted;
  // corroborated Raft leader reports S=VOTER and T absent from voters/outgoing/learners.
  {
    const {coordinator} = makeReplaceHarness({
      sourceReplicaId,
      survivorReplicaId,
      survivor2ReplicaId,
      targetReplicaId,
      targetInCache: false,
      targetInDurableStore: false,
      committedVoters: [sourceReplicaId, survivorReplicaId, survivor2ReplicaId],
      sourceMembershipState: PARTITION_REPLICA_MEMBERSHIP_STATE.VOTER,
    });
    try {
      const op = buildActiveReplaceOperation({sourceReplicaId, targetReplicaId});
      let failedReason = null;
      let failedOpts = null;
      coordinator.workflowOwner.failOperation = async (targetOp, reason, opts) => {
        failedReason = reason;
        failedOpts = opts;
        targetOp.workflowStep = WORKFLOW_STEP.FAILED;
        targetOp.status = ReplicaStatus.FAILED;
        targetOp.errorMessage = reason;
        targetOp.completedAt = NOW_MS;
        return {
          persisted: true,
          disposition: 'updated',
          operation: targetOp,
          reconcileOutcome: OPERATION_RECONCILE_OUTCOME.FAILED,
        };
      };

      const outcome = await coordinator.workflowOwner.reconcileOperationLifecycle(op);
      assert.equal(
        outcome,
        OPERATION_RECONCILE_OUTCOME.FAILED,
        'A1: ACTIVE REPLACE with retired/absent target must settle to FAILED',
      );
      assert.equal(
        failedReason,
        REPLACE_POST_INTENT_FAILURE.TARGET_DEAD_SOURCE_RETAINED,
        'A1: must fail with replace_target_dead_source_retained retaining source S',
      );
      assert.equal(
        failedOpts?.replacePostIntentFailure,
        REPLACE_POST_INTENT_FAILURE.TARGET_DEAD_SOURCE_RETAINED,
      );
    } finally {
      await coordinator.shutdown();
    }
  }

  // A2 (negative control): T's SERVICES cache row is missing, but T is STILL a committed
  // Raft voter (and authoritative SERVICES row still active) -> MUST defer, NEVER fail!
  {
    const {coordinator} = makeReplaceHarness({
      sourceReplicaId,
      survivorReplicaId,
      survivor2ReplicaId,
      targetReplicaId,
      targetInCache: false,
      targetInDurableStore: true,
      committedVoters: [sourceReplicaId, survivorReplicaId, survivor2ReplicaId, targetReplicaId],
      sourceMembershipState: PARTITION_REPLICA_MEMBERSHIP_STATE.VOTER,
    });
    try {
      const op = buildActiveReplaceOperation({sourceReplicaId, targetReplicaId});
      let failedCount = 0;
      coordinator.workflowOwner.failOperation = async (targetOp) => {
        failedCount += 1;
        return {
          persisted: true,
          disposition: 'updated',
          operation: targetOp,
          reconcileOutcome: OPERATION_RECONCILE_OUTCOME.FAILED,
        };
      };
      coordinator.workflowOwner.executeOperationFromReconcilePath = async () => ({
        skipped: true,
        reconcileOutcome: OPERATION_RECONCILE_OUTCOME.WAITING,
      });

      const outcome = await coordinator.workflowOwner.reconcileOperationLifecycle(op);
      assert.equal(failedCount, 0, 'A2: must never fail REPLACE while T is still a committed voter');
      assert.equal(outcome, OPERATION_RECONCILE_OUTCOME.WAITING);
    } finally {
      await coordinator.shutdown();
    }
  }

  // A3: T's SERVICES cache row is absent, and corroborated Raft leader reports
  // sourceReplicaId is ABSENT at gateOpen=true -> persists removal intent and completes REPLACE.
  {
    const {coordinator} = makeReplaceHarness({
      sourceReplicaId,
      survivorReplicaId,
      survivor2ReplicaId,
      targetReplicaId,
      targetInCache: false,
      targetInDurableStore: false,
      committedVoters: [survivorReplicaId, survivor2ReplicaId, `${PARTITION_ID}-r4`],
      sourceMembershipState: PARTITION_REPLICA_MEMBERSHIP_STATE.ABSENT,
    });
    try {
      const op = buildActiveReplaceOperation({sourceReplicaId, targetReplicaId});
      let completedCount = 0;
      coordinator.workflowOwner.completeOperation = async (targetOp) => {
        completedCount += 1;
        targetOp.workflowStep = WORKFLOW_STEP.REMOVED;
        targetOp.status = ReplicaStatus.REMOVED;
        targetOp.completedAt = NOW_MS;
        return {
          persisted: true,
          disposition: 'updated',
          operation: targetOp,
          reconcileOutcome: OPERATION_RECONCILE_OUTCOME.COMPLETED,
        };
      };

      const outcome = await coordinator.workflowOwner.reconcileOperationLifecycle(op);
      assert.equal(completedCount, 1, 'A3: must complete REPLACE once source is ABSENT');
      assert.equal(outcome, OPERATION_RECONCILE_OUTCOME.COMPLETED);
    } finally {
      await coordinator.shutdown();
    }
  }

  // A4 (negative control): pre-active (PENDING / SENDING / CREATING / SYNCING) REPLACE
  // before CREATE_REPLICA has written the target SERVICES row (actualStatus === null,
  // absent from cache/SERVICES/Raft while source is still a voter) MUST NEVER be failed
  // by applyReconciledReplicaStatus or reconcileAbsentReplaceTargetViaCommittedMembership.
  for (const preActiveStep of [
    WORKFLOW_STEP.PENDING,
    WORKFLOW_STEP.SENDING,
    WORKFLOW_STEP.CREATING,
    WORKFLOW_STEP.SYNCING,
  ]) {
    const {coordinator} = makeReplaceHarness({
      sourceReplicaId,
      survivorReplicaId,
      survivor2ReplicaId,
      targetReplicaId,
      targetInCache: false,
      targetInDurableStore: false,
      committedVoters: [sourceReplicaId, survivorReplicaId, survivor2ReplicaId],
      sourceMembershipState: PARTITION_REPLICA_MEMBERSHIP_STATE.VOTER,
    });
    try {
      const op = buildActiveReplaceOperation({sourceReplicaId, targetReplicaId});
      op.workflowStep = preActiveStep;
      op.status = ReplicaStatus.PENDING;
      op.stepsHistory = [{
        step: preActiveStep,
        timestamp: NOW_MS - 500,
        sourceReplicaId,
        ownerNodeId: 'n4',
      }];
      let failedCount = 0;
      coordinator.workflowOwner.failOperation = async (targetOp) => {
        failedCount += 1;
        return {
          persisted: true,
          disposition: 'updated',
          operation: targetOp,
          reconcileOutcome: OPERATION_RECONCILE_OUTCOME.FAILED,
        };
      };

      const directProgressed = await reconcileAbsentReplaceTargetViaCommittedMembership(
        coordinator.workflowOwner,
        op,
      );
      assert.equal(
        directProgressed,
        false,
        `A4 (${preActiveStep}): direct helper must return false for pre-active REPLACE`,
      );
      await coordinator.workflowOwner.applyReconciledReplicaStatus(op, null, 'progress');
      assert.equal(
        failedCount,
        0,
        `A4 (${preActiveStep}): applyReconciledReplicaStatus must never fail pre-active REPLACE when target row is absent`,
      );
    } finally {
      await coordinator.shutdown();
    }
  }
});

// ---------------------------------------------------------------------------
// Test B (Owner 2): Never reuse previously-reserved non-learner peer IDs in
// membership recovery planning OR Raft log admission
// ---------------------------------------------------------------------------

test('Test B (Owner 2): planner mints fresh targetReplicaId instead of reusing ' +
  'retired reserved peer ID, and Raft log admission refuses retired reserved peer IDs ' +
  'while still allowing active learner adoption', async () => {
  const db = new Database(':memory:');
  try {
    ensureMembershipRecoveryTables(db);
    const registry = new RaftRsPeerIdentityRegistry(db);
    const sourceReplicaId = `${PARTITION_ID}-r1`;
    const survivor1Id = `${PARTITION_ID}-r2`;
    const survivor2Id = `${PARTITION_ID}-r3`;
    const retiredTargetId = 'replace-replica-db3f56ca';

    const sourcePeerId = String(deriveRaftRsPeerId(sourceReplicaId));
    const survivor1PeerId = String(deriveRaftRsPeerId(survivor1Id));
    const survivor2PeerId = String(deriveRaftRsPeerId(survivor2Id));
    const retiredTargetPeerId = String(deriveRaftRsPeerId(retiredTargetId));

    registry.reserveCommittedReplica(sourceReplicaId, sourcePeerId);
    registry.reserveCommittedReplica(survivor1Id, survivor1PeerId);
    registry.reserveCommittedReplica(survivor2Id, survivor2PeerId);
    // Previously reserved & subsequently retired target peer ID (absent from voters & learners)
    registry.reserveCommittedReplica(retiredTargetId, retiredTargetPeerId);

    recordPartitionMemberBinding(db, {
      replicaId: sourceReplicaId,
      nodeId: 'n1',
      nodeBootIncarnation: 1,
      replicaCreatedAt: 1_000,
    });

    const confState = {
      voters: [sourcePeerId, survivor1PeerId, survivor2PeerId],
      votersOutgoing: [],
      learners: [],
      learnersNext: [],
    };
    const durableStore = new RaftRsDurableStore(db);
    durableStore.putBootstrapAppliedState(PARTITION_ID, confState, {
      bootstrapIndex: '0',
      admissionIndex: '0',
      membershipGenerationIndex: '10',
    });
    const configurationKey = raftRsConfStateKey(
      RaftRsDurableStore.readDurableRecordIn(db, PARTITION_ID).confState,
    );

    // B1 (admission): validateMembershipRecoveryIntentAtLogEntry must REFUSE retiredTargetId
    // when it is reserved in _raft_peer_identity_reservations and NOT in confState.learners.
    const leaderServiceForValidation = {
      partitionId: PARTITION_ID,
      db,
    };
    const retiredReuseCommand = {
      decisionId: 'membership-recovery-test-1',
      partitionId: PARTITION_ID,
      configurationKey,
      membershipGenerationIndex: 10,
      sourcePeerId,
      sourceReplicaId,
      sourceReplicaCreatedAt: 1_000,
      sourceNodeId: 'n1',
      sourceNodeBootIncarnation: 1,
      targetPeerId: retiredTargetPeerId,
      targetReplicaId: retiredTargetId,
      targetReplicaCreatedAt: 2_000,
      targetNodeId: 'n4',
      targetNodeBootIncarnation: 1,
    };
    const retiredValidation = validateMembershipRecoveryIntentAtLogEntry(
      leaderServiceForValidation,
      retiredReuseCommand,
      {enforceAuthoritativeBinding: false},
    );
    assert.equal(
      retiredValidation.valid,
      false,
      'B1: Raft admission must refuse reusing a previously-reserved non-learner peer ID',
    );
    assert.equal(retiredValidation.failureCode, RECOVERY_ERROR.TARGET_INVALID);

    // B2 (positive control): If the reserved target IS currently in confState.learners,
    // legitimate learner adoption still validates {valid: true}.
    const confStateWithLearner = {
      ...confState,
      learners: [retiredTargetPeerId],
    };
    const learnerDb = new Database(':memory:');
    try {
      ensureMembershipRecoveryTables(learnerDb);
      const learnerDurable = new RaftRsDurableStore(learnerDb);
      learnerDurable.putBootstrapAppliedState(PARTITION_ID, confStateWithLearner, {
        bootstrapIndex: '0',
        admissionIndex: '0',
        membershipGenerationIndex: '11',
      });
      const learnerRegistry = new RaftRsPeerIdentityRegistry(learnerDb);
      learnerRegistry.reserveCommittedReplica(sourceReplicaId, sourcePeerId);
      learnerRegistry.reserveCommittedReplica(survivor1Id, survivor1PeerId);
      learnerRegistry.reserveCommittedReplica(survivor2Id, survivor2PeerId);
      learnerRegistry.reserveCommittedReplica(retiredTargetId, retiredTargetPeerId);
      recordPartitionMemberBinding(learnerDb, {
        replicaId: sourceReplicaId,
        nodeId: 'n1',
        nodeBootIncarnation: 1,
        replicaCreatedAt: 1_000,
      });
      const learnerConfigKey = raftRsConfStateKey(
        RaftRsDurableStore.readDurableRecordIn(learnerDb, PARTITION_ID).confState,
      );
      const learnerValidation = validateMembershipRecoveryIntentAtLogEntry(
        {partitionId: PARTITION_ID, db: learnerDb},
        {
          ...retiredReuseCommand,
          configurationKey: learnerConfigKey,
          membershipGenerationIndex: 11,
        },
        {enforceAuthoritativeBinding: false},
      );
      assert.equal(
        learnerValidation.valid,
        true,
        'B2: legitimate adoption of a reserved peer currently in confState.learners must still pass',
      );
    } finally {
      learnerDb.close();
    }

    // B3 (planner): planAutonomousPermanentLossRecovery sees open REPLACE naming
    // target_node_id='n4', replica_id=retiredTargetId, but MUST mint a fresh
    // replace-replica-<digest> instead of adopting the previously-reserved retiredTargetId.
    const servicesRows = [
      createLifecycleServiceRow({
        serviceId: sourceReplicaId,
        replicaId: sourceReplicaId,
        partitionId: PARTITION_ID,
        nodeId: 'n1',
        status: SERVICE_STATUS.ACTIVE,
        raftRole: RAFT_ROLE.FOLLOWER,
        createdAt: 1_000,
      }),
      createLifecycleServiceRow({
        serviceId: survivor1Id,
        replicaId: survivor1Id,
        partitionId: PARTITION_ID,
        nodeId: 'n2',
        status: SERVICE_STATUS.ACTIVE,
        raftRole: RAFT_ROLE.LEADER,
        createdAt: 1_000,
      }),
      createLifecycleServiceRow({
        serviceId: survivor2Id,
        replicaId: survivor2Id,
        partitionId: PARTITION_ID,
        nodeId: 'n3',
        status: SERVICE_STATUS.ACTIVE,
        raftRole: RAFT_ROLE.FOLLOWER,
        createdAt: 1_000,
      }),
    ];
    const nodesRows = [
      {
        [COLUMN.NODE_ID]: 'n1',
        [COLUMN.STATUS]: NODE_STATE.FAILED,
        [COLUMN.CONNECTION_STATE]: STATE.DISCONNECTED,
        [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS - 120_000,
        [COLUMN.BOOT_INCARNATION]: 1,
        [COLUMN.HOST_ID]: 'h1',
      },
      {
        [COLUMN.NODE_ID]: 'n2',
        [COLUMN.STATUS]: NODE_STATE.ACTIVE,
        [COLUMN.CONNECTION_STATE]: STATE.READY,
        [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + 60_000,
        [COLUMN.BOOT_INCARNATION]: 1,
        [COLUMN.HOST_ID]: 'h2',
      },
      {
        [COLUMN.NODE_ID]: 'n3',
        [COLUMN.STATUS]: NODE_STATE.ACTIVE,
        [COLUMN.CONNECTION_STATE]: STATE.READY,
        [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + 60_000,
        [COLUMN.BOOT_INCARNATION]: 1,
        [COLUMN.HOST_ID]: 'h3',
      },
      {
        [COLUMN.NODE_ID]: 'n4',
        [COLUMN.STATUS]: NODE_STATE.ACTIVE,
        [COLUMN.CONNECTION_STATE]: STATE.READY,
        [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + 60_000,
        [COLUMN.BOOT_INCARNATION]: 1,
        [COLUMN.HOST_ID]: 'h4',
      },
    ];
    const openReplaceRow = {
      operation_id: 'pl-replica_operations-p1-435-0',
      type: OperationType.REPLACE,
      entity_type: UNIFIED_SERVICE_TYPE.PARTITION,
      entity_id: PARTITION_ID,
      partition_id: PARTITION_ID,
      replica_id: retiredTargetId,
      source_replica_id: sourceReplicaId,
      source_node_id: 'n1',
      target_node_id: 'n4',
      status: ReplicaStatus.ACTIVE,
      workflow_step: WORKFLOW_STEP.ACTIVE,
      completed_at: null,
      created_at: NOW_MS - 50_000,
    };
    const cache = {
      getAll: (tableName) => {
        if (tableName === TABLES.SERVICES) return servicesRows;
        if (tableName === TABLES.NODES) return nodesRows;
        if (tableName === TABLES.REPLICA_OPERATIONS) return [openReplaceRow];
        if (tableName === TABLES.PARTITIONS) {
          return [{
            partition_id: PARTITION_ID,
            table_id: 'replica_operations',
            leader_node_id: 'n2',
            replica_count: 3,
            status: SERVICE_STATUS.ACTIVE,
          }];
        }
        return [];
      },
      get: (tableName, id) => {
        if (tableName === TABLES.PARTITIONS && id === PARTITION_ID) {
          return {
            partition_id: PARTITION_ID,
            table_id: 'replica_operations',
            leader_node_id: 'n2',
            replica_count: 3,
            status: SERVICE_STATUS.ACTIVE,
          };
        }
        if (tableName === TABLES.NODES) {
          return nodesRows.find((r) => r[COLUMN.NODE_ID] === id) || null;
        }
        if (tableName === TABLES.SERVICES) {
          return servicesRows.find((r) => r.service_id === id) || null;
        }
        return null;
      },
    };
    const membership = {
      kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED,
      ...confState,
      configurationKey,
      membershipGenerationIndex: 10,
      identities: {
        [sourcePeerId]: sourceReplicaId,
        [survivor1PeerId]: survivor1Id,
        [survivor2PeerId]: survivor2Id,
      },
      nodeIds: {
        [sourcePeerId]: 'n1',
        [survivor1PeerId]: 'n2',
        [survivor2PeerId]: 'n3',
      },
    };
    const leaderService = {
      partitionId: PARTITION_ID,
      replicaId: survivor1Id,
      nodeId: 'n2',
      isLeader: true,
      db,
      raft: {
        readCommittedMembership: () => membership,
        readStatus: () => ({
          role: RAFT_ROLE.LEADER,
          confState,
          configurationKey,
          membershipGenerationIndex: 10,
          confChangePending: false,
          progress: [],
        }),
      },
    };
    const handler = {
      nodeId: 'n2',
      systemTableCache: cache,
      messageRouter: {
        getConnectionState: (nodeId) => (nodeId === 'n1' ? STATE.DISCONNECTED : STATE.CONNECTED),
      },
      timeSource: {now: () => NOW_MS},
    };

    const planned = await planAutonomousPermanentLossRecovery(
      handler,
      leaderService,
      'n1',
      sourceReplicaId,
    );
    assert.ok(planned?.plan, 'B3: planner must produce a recovery plan');
    assert.notEqual(
      planned.plan.targetReplicaId,
      retiredTargetId,
      'B3: planner must mint a fresh targetReplicaId instead of adopting retired reserved peer ID',
    );
    assert.ok(
      planned.plan.targetReplicaId.startsWith('replace-replica-'),
      `B3: expected fresh replace-replica-<digest>, got ${planned.plan.targetReplicaId}`,
    );
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// Test C (Owner 3): Locally excluded-fenced PartitionService opened via
// createJoinLocalPartitionService must never leak service or learner timers
// ---------------------------------------------------------------------------

test('Test C (Owner 3): locally excluded-fenced replica opened via ' +
  'createJoinLocalPartitionService rejects DURABLE_REJOIN_EXCLUDED_FENCED, ' +
  'shuts down cleanly, and leaves zero active learner promotion timers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-owner3-fenced-join-'));
  const transport = createInProcessMockTransport();
  const replicaId = 'replace-replica-db3f56ca';
  const dbPath = path.join(tmpDir, `${replicaId}.db`);
  const schema = {
    tableName: 'debug_sessions',
    columns: [{name: 'session_id', type: 'TEXT', primaryKey: true}],
  };
  let constructedPartition = null;

  try {
    // 1. Create a real durable PartitionService DB, then record local exclusion fence on disk.
    const seed = new PartitionService({
      partitionId: 'debug_sessions-p1',
      tableId: 'debug_sessions',
      tableName: 'debug_sessions',
      schema,
      transport,
      dataDir: tmpDir,
      dbPath,
      replicaId,
      nodeId: 'n4',
      replicaIds: [replicaId],
      bootstrapMembership: genesisStamp([replicaId], {[replicaId]: 'n4'}),
      suppressLifecycleLogs: true,
    });
    await seed.initialize();
    markLocalReplicaExcludedFence(seed, {
      decisionId: 'membership-recovery-fenced-1',
      partitionId: 'debug_sessions-p1',
      sourceReplicaId: replicaId,
      sourcePeerId: String(deriveRaftRsPeerId(replicaId)),
      membershipGenerationIndex: 7,
    });
    await seed.shutdown();

    // 2. Reopen through NodeJoiningService.prototype.createJoinLocalPartitionService
    //    with isJoiningExistingGroup: true (simulating durable learner rejoin of a fenced DB).
    const fakeJoiningService = {
      nodeId: 'n4',
      transport,
      messageRouter: null,
      rebalanceCoordinator: null,
      replicaStateMachine: null,
      tablePolicyService: {initialize: () => {}},
      bootstrapReadinessState: null,
      systemCacheHydrated: false,
      partitionServices: new Map(),
      getLeaderMessageGroupService: () => null,
      createCdcIntegrationService: () => ({}),
      logger: {info: () => {}, warn: () => {}, error: () => {}, debug: () => {}},
    };

    const handoff = createPartitionConstructionHandoff(replicaId, () => {});
    await assert.rejects(
      () => NodeJoiningService.prototype.createJoinLocalPartitionService.call(
        fakeJoiningService,
        {
          partitionId: 'debug_sessions-p1',
          tableId: 'debug_sessions',
          tableName: 'debug_sessions',
          schema,
          dataDir: tmpDir,
          dbPath,
          replicaId,
          nodeId: 'n4',
          replicaIds: [replicaId],
          bootstrapMembership: durableRecordBootstrap(),
          isJoiningExistingGroup: true,
          suppressLifecycleLogs: true,
          onPartitionConstructed: (service, publish) => {
            constructedPartition = service;
            return handoff.retain(service, publish);
          },
        },
        null,
        null,
      ),
      (error) => error?.code === 'DURABLE_REJOIN_EXCLUDED_FENCED',
      'C: createJoinLocalPartitionService must refuse with DURABLE_REJOIN_EXCLUDED_FENCED',
    );

    assert.ok(constructedPartition, 'C: partition was constructed before fence refusal');
    assert.equal(
      constructedPartition.isShutdown,
      true,
      'C: excluded-fenced partition must be shut down before rethrowing (zero leaked instances)',
    );
    assert.equal(
      constructedPartition.learnerPromotionTimer,
      null,
      'C: excluded-fenced partition must never schedule or leak learnerPromotionTimer',
    );
    assert.equal(
      fakeJoiningService.partitionServices.has(replicaId),
      false,
      'C: excluded-fenced partition must not remain in partitionServices registry',
    );
  } finally {
    await constructedPartition?.shutdown?.();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

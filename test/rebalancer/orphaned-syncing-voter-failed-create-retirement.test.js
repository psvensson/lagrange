import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  COLUMN,
  NODE_STATE,
  SERVICE_STATUS,
  SERVICE_TYPE,
  STATE,
  TABLES,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {UNIFIED_SERVICE_TYPE} from '../../src/constants/unified-service-lifecycle.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
} from '../../src/raft/raft-committed-membership-constants.js';
import {deriveRaftRsPeerId} from '../../src/raft/raft-rs-peer-identity.js';
import {raftRsConfStateKey} from '../../src/raft/raft-rs-conf-state-key.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {
  PLACEMENT_DEFICIT_KIND as KIND,
  PLACEMENT_TRANSITION_KIND,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  PLACEMENT_DEFICIT_STATE,
  buildPartitionReplicaRows,
  buildPlacementNodeEligibility,
  countHostedReplicasByNode,
  evaluatePartitionDeficit,
} from '../../src/rebalancer/replica-placement-owner-deficits.js';
import {
  readOrphanedFailedCreateAttemptsByPartition,
} from '../../src/rebalancer/replica-placement-owner-orphaned-create.js';
import {
  OPERATION_METADATA_KEY,
  OperationType,
} from '../../src/rebalancer/replica-operation-progress.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  LEARNER_RETIREMENT_OUTCOME,
  ReplicaOperationField,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  evaluateRemoveSafety,
} from '../../src/rebalancer/operation-workflow-remove-safety-evaluator.js';
import {
  evaluatePlacementLearnerRetirement,
} from '../../src/rebalancer/operation-workflow-placement-learner-retirement.js';
import {
  OPERATION_WORKFLOW_OWNER_SHARED,
} from '../../src/rebalancer/operation-workflow-owner-shared.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {
  REPLICA_CONSENSUS_EXIT_REASON,
  leaveConsensus,
} from '../../src/node/replica-removal-consensus-exit.js';
import {
  REPLICA_REMOVAL_COMPLETION_DEFERRED,
} from '../../src/node/replica-removal-debt-errors.js';

const NOW_MS = 1_765_700_000_000;
const PARTITION_ID = 'call_activation_leases-p1';
const ORPHAN_REPLICA_ID = 'replace-replica-ca6281c4';
const ATTEMPT_TOKEN = 'attempt-token-ca6281c4-1';
const REPLICA_CREATED_AT = NOW_MS - 120_000;
const {REMOVE_SAFETY_EVALUATION_CLASSIFICATION} = OPERATION_WORKFLOW_OWNER_SHARED;

function createLedgerDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE replica_operations (
      operation_id TEXT PRIMARY KEY,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      partition_id TEXT NOT NULL,
      replica_id TEXT,
      target_node_id TEXT,
      type TEXT NOT NULL,
      workflow_step TEXT NOT NULL,
      status TEXT NOT NULL,
      completed_at INTEGER,
      create_admission_state TEXT,
      create_admission_attempt_token TEXT,
      create_admission_previous_attempt_token TEXT,
      create_admission_replica_created_at INTEGER
    );
  `);
  return db;
}

function insertFailedReplaceOp(db, overrides = {}) {
  const row = {
    operation_id: 'pl-call_activation_leases-p1-1222-0',
    entity_type: UNIFIED_SERVICE_TYPE.PARTITION,
    entity_id: PARTITION_ID,
    partition_id: PARTITION_ID,
    replica_id: ORPHAN_REPLICA_ID,
    target_node_id: 'n4',
    type: OperationType.REPLACE,
    workflow_step: WORKFLOW_STEP.FAILED,
    status: ReplicaStatus.FAILED,
    completed_at: NOW_MS - 60_000,
    create_admission_state: 'MATERIALIZED',
    create_admission_attempt_token: ATTEMPT_TOKEN,
    create_admission_previous_attempt_token: null,
    create_admission_replica_created_at: REPLICA_CREATED_AT,
    ...overrides,
  };
  const cols = Object.keys(row);
  db.prepare(
    `INSERT INTO replica_operations (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
  ).run(...cols.map((col) => row[col]));
  return row;
}

function makeNodeRow(nodeId, hostId, bootIncarnation = 2) {
  return {
    [COLUMN.NODE_ID]: nodeId,
    host_id: hostId,
    [COLUMN.STATUS]: NODE_STATE.ACTIVE,
    [COLUMN.CONNECTION_STATE]: STATE.READY,
    [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + 60_000,
    [COLUMN.BOOT_INCARNATION]: bootIncarnation,
  };
}

function makeServiceRow({
  replicaId,
  nodeId,
  status = SERVICE_STATUS.ACTIVE,
  role = RAFT_ROLE.FOLLOWER,
  previousState = ReplicaStatus.SYNCING,
  createdAt = REPLICA_CREATED_AT,
  cleanupToken = null,
  createAttemptToken = null,
}) {
  return {
    service_id: replicaId,
    [COLUMN.REPLICA_ID]: replicaId,
    [COLUMN.PARTITION_ID]: PARTITION_ID,
    [COLUMN.NODE_ID]: nodeId,
    service_type: SERVICE_TYPE.PARTITION,
    [COLUMN.STATUS]: status,
    [COLUMN.RAFT_ROLE]: role,
    previous_state: previousState,
    cleanup_token: cleanupToken,
    create_attempt_token: createAttemptToken,
    [COLUMN.CREATED_AT]: createdAt,
    state_entered_at: createdAt + 1000,
    updated_at: createdAt + 2000,
    address: `${nodeId}/partition/${replicaId}`,
  };
}

function makeCommittedStamp({voterEntries, leaderReplicaId = `${PARTITION_ID}-r1`}) {
  const identities = {};
  const nodeIds = {};
  const voters = voterEntries.map(([replicaId, nodeId]) => {
    const peerId = String(deriveRaftRsPeerId(replicaId));
    identities[peerId] = replicaId;
    nodeIds[peerId] = nodeId;
    return peerId;
  });
  const confState = {
    voters,
    votersOutgoing: [],
    learners: [],
    learnersNext: [],
  };
  return Object.freeze({
    kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED,
    ...confState,
    appliedIndex: 55,
    configurationKey: raftRsConfStateKey(confState),
    membershipGenerationIndex: 55,
    commitIndex: 55,
    term: 14,
    leaderId: leaderReplicaId,
    gateOpen: true,
    identities,
    nodeIds,
  });
}

test('Positive 1 (4 -> 3 trim): orphaned syncing follower voter emits FAILED_OR_DEAD voterRetirement REMOVE, passes remove-safety, and retires cleanly on untracked target node', async () => {
  const db = createLedgerDb();
  try {
    insertFailedReplaceOp(db);
    const orphanedByPartition = readOrphanedFailedCreateAttemptsByPartition(db);
    const orphanedAttempts = orphanedByPartition.get(PARTITION_ID);
    assert.ok(orphanedAttempts?.has(ORPHAN_REPLICA_ID));

    const nodes = [
      makeNodeRow('n1', 'host-1', 1),
      makeNodeRow('n2', 'host-2', 1),
      makeNodeRow('n3', 'host-3', 1),
      makeNodeRow('n4', 'host-1', 2),
    ];
    const eligibility = buildPlacementNodeEligibility({nodeRows: nodes, nowMs: NOW_MS});
    const serviceRows = [
      makeServiceRow({replicaId: `${PARTITION_ID}-r1`, nodeId: 'n1', role: RAFT_ROLE.LEADER}),
      makeServiceRow({replicaId: `${PARTITION_ID}-r2`, nodeId: 'n2', role: RAFT_ROLE.FOLLOWER}),
      makeServiceRow({replicaId: `${PARTITION_ID}-r3`, nodeId: 'n3', role: RAFT_ROLE.FOLLOWER}),
      makeServiceRow({
        replicaId: ORPHAN_REPLICA_ID,
        nodeId: 'n4',
        status: ReplicaStatus.SYNCING,
        role: RAFT_ROLE.FOLLOWER,
        previousState: ReplicaStatus.CREATING,
        createAttemptToken: ATTEMPT_TOKEN,
      }),
    ];

    const replicaRows = buildPartitionReplicaRows(
      serviceRows,
      'n1',
      false,
      null,
      orphanedAttempts,
    );
    const orphanClassified = replicaRows.find((r) => r.replicaId === ORPHAN_REPLICA_ID);
    assert.ok(orphanClassified, 'orphaned syncing voter must be present in replicaRows');
    assert.equal(orphanClassified.failed, true);
    assert.equal(orphanClassified.failedCreate, undefined);
    assert.equal(orphanClassified.operationalVoter, false);
    assert.equal(orphanClassified.isLearner, false);

    // Dead orphaned syncing voter must not inflate n4's hosted replica count.
    const hostedCounts = countHostedReplicasByNode(
      new Map([[PARTITION_ID, {serviceRows, replicaRows}]]),
      eligibility,
    );
    assert.equal(hostedCounts.get('n4') ?? 0, 0);

    const deficit = evaluatePartitionDeficit({
      partitionId: PARTITION_ID,
      replicationFactor: 3,
      replicaRows,
      eligibility,
    });
    assert.equal(deficit.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
    assert.equal(deficit.candidate.deficitKind, KIND.FAILED_OR_DEAD);
    assert.equal(deficit.candidate.move.type, OperationType.REMOVE);
    assert.equal(deficit.candidate.move.replicaId, ORPHAN_REPLICA_ID);
    assert.equal(deficit.candidate.move.targetNodeId, 'n4');
    assert.deepEqual(deficit.candidate.move.voterRetirement, {
      nodeBootIncarnation: 2,
      replicaCreatedAt: REPLICA_CREATED_AT,
    });

    // Verify remove-safety + voter placement scope pass for this syncing voter REMOVE.
    const removeOp = {
      operationId: `pl-${PARTITION_ID}-1223-0`,
      type: OperationType.REMOVE,
      entityType: UNIFIED_SERVICE_TYPE.PARTITION,
      entityId: PARTITION_ID,
      partitionId: PARTITION_ID,
      replicaId: ORPHAN_REPLICA_ID,
      targetNodeId: 'n4',
      workflowStep: WORKFLOW_STEP.PENDING,
      stepsHistory: [{
        step: WORKFLOW_STEP.PENDING,
        timestamp: NOW_MS,
        [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
          transitionKind: PLACEMENT_TRANSITION_KIND.PLACEMENT,
          voterRetirement: deficit.candidate.move.voterRetirement,
        },
      }],
    };
    const safetyContext = {
      repository: {
        getRequiredRemoveArbitrationCompetitors: async () => [],
        isOperationTerminal: () => true,
        isReplaceRemovePhase: () => false,
        isReplaceRemoveDispatchPhase: () => false,
      },
      isRemoveInitialDispatchPhase: () => true,
      resolveTimeoutCheckNowMs: () => NOW_MS,
      isConcurrentOperationStalePastStepTimeout: () => false,
      isConcurrentOperationTargetUncontactable: async () => false,
      getCriticalReplicaRowsForSafety: async () => serviceRows,
      controlPlaneReadinessService: {
        readServeEligibility: async () => ({state: 'ready', nodeRows: nodes}),
        readCommittedNodes: async () => ({state: 'ready', nodeRows: nodes}),
        answerCommittedNodes: () => ({state: 'ready', nodeRows: nodes}),
      },
      resolveOperationReadinessDecisionDimension: () => 'control_plane_recovery_eligible',
      isVoterReadyFloorCountableReplica: (row) => row[COLUMN.STATUS] === SERVICE_STATUS.ACTIVE,
      isOperationReplicaRow: (row, op) => row[COLUMN.REPLICA_ID] === op.replicaId,
      isReplaceSourceLeaderHandoffRequiredPartition: () => false,
      buildSafeRemoveSafetyEvaluation: () =>
        Object.freeze({classification: REMOVE_SAFETY_EVALUATION_CLASSIFICATION.SAFE}),
      buildDeferredRemoveSafetyEvaluation: (error, reason) =>
        Object.freeze({
          classification: REMOVE_SAFETY_EVALUATION_CLASSIFICATION.DEFER,
          error,
          reason,
        }),
      buildFailedRemoveSafetyEvaluation: (error) =>
        Object.freeze({classification: REMOVE_SAFETY_EVALUATION_CLASSIFICATION.FAIL, error}),
    };
    const safety = await evaluateRemoveSafety(safetyContext, removeOp);
    assert.equal(safety.classification, REMOVE_SAFETY_EVALUATION_CLASSIFICATION.SAFE);

    const retirementEval = await evaluatePlacementLearnerRetirement(
      safetyContext,
      removeOp,
      'replica-handler',
    );
    assert.equal(retirementEval.state, LEARNER_RETIREMENT_OUTCOME.NOT_APPLICABLE);
    assert.deepEqual(retirementEval.voterScope, deficit.candidate.move.voterRetirement);

    // End-to-end target node execution when n4 restarted and has NO local replica runtime (!replica).
    const orphanServiceRow = serviceRows[3];
    const admittedRemoveOpRow = {
      operation_id: removeOp.operationId,
      type: OperationType.REMOVE,
      completed_at: null,
      partition_id: PARTITION_ID,
      replica_id: ORPHAN_REPLICA_ID,
      target_node_id: 'n4',
      steps_history: JSON.stringify(removeOp.stepsHistory),
    };
    const committedVoters = [
      [`${PARTITION_ID}-r1`, 'n1'],
      [`${PARTITION_ID}-r2`, 'n2'],
      [`${PARTITION_ID}-r3`, 'n3'],
      [ORPHAN_REPLICA_ID, 'n4'],
    ];
    let retirePeerRequests = 0;
    let startedAsyncRequest = null;
    let authoritativeObservation = {available: true, row: orphanServiceRow};
    const installedSnapshots = [];

    const mockHandler = Object.create(ReplicaHandler.prototype);
    Object.assign(mockHandler, {
      nodeId: 'n4',
      ownerIncarnation: 2,
      shuttingDown: false,
      localReplicas: new Map(),
      localServices: new Map(),
      inProgressOperations: new Map(),
      logger: {debug() {}, info() {}, warn() {}, error() {}},
      awaitRemovedReplicaCleanupAdmissionBarrier: async () => {},
      getControlPlaneSystemTableGateway: () => ({
        readAuthoritativeRows: async (_table, sql) => {
          if (sql.includes('replica_operations')) {
            return {
              success: true,
              rowSetComplete: true,
              partial: false,
              rows: [admittedRemoveOpRow],
            };
          }
          if (sql.includes('nodes')) {
            return {success: true, rowSetComplete: true, partial: false, rows: [nodes[3]]};
          }
          return {success: true, rowSetComplete: true, partial: false, rows: []};
        },
      }),
      replicaStateMachine: {
        replicas: new Map(),
        observeAuthoritativeReplicaLifecycle: async () => authoritativeObservation,
        registerReplicaSnapshot: (replicaId, snap) => {
          installedSnapshots.push({replicaId, snap});
          mockHandler.replicaStateMachine.replicas.set(replicaId, snap);
          return true;
        },
      },
      systemTableCache: {
        get: (table, key) => {
          if (table === TABLES.PARTITIONS && key === PARTITION_ID) {
            return {[COLUMN.LEADER_NODE_ID]: 'n1'};
          }
          return null;
        },
      },
      messageRouter: {
        deliver: async (_target, payload) => {
          if (payload?.[ReplicaOperationField.TYPE] ===
              ReplicaOperationMessageType.READ_COMMITTED_MEMBERSHIP) {
            return buildDeliveryEnvelope({acknowledged: true}, {
              status: ReplicaOperationResponseStatus.COMPLETED,
              [ReplicaOperationField.MEMBERSHIP]: makeCommittedStamp({
                voterEntries: committedVoters,
              }),
            });
          }
          if (payload?.[ReplicaOperationField.TYPE] ===
              ReplicaOperationMessageType.RETIRE_REPLICA_PEER) {
            retirePeerRequests += 1;
            const idx = committedVoters.findIndex(
              ([id]) => id === payload[ReplicaOperationField.SOURCE_REPLICA_ID],
            );
            if (idx >= 0) committedVoters.splice(idx, 1);
            return buildDeliveryEnvelope({acknowledged: true}, {
              status: ReplicaOperationResponseStatus.INITIATED,
              [ReplicaOperationField.PROPOSAL]: {outcome: 'core_ok'},
            });
          }
          throw new Error(`Unexpected message: ${payload?.[ReplicaOperationField.TYPE]}`);
        },
      },
      startRemoveReplicaAsync: (req) => {
        startedAsyncRequest = req;
      },
    });

    const removeRequest = {
      [ReplicaOperationField.TYPE]: ReplicaOperationMessageType.REMOVE_REPLICA,
      [ReplicaOperationField.OPERATION_ID]: removeOp.operationId,
      [ReplicaOperationField.OPERATION_TYPE]: OperationType.REMOVE,
      [ReplicaOperationField.PARTITION_ID]: PARTITION_ID,
      [ReplicaOperationField.REPLICA_ID]: ORPHAN_REPLICA_ID,
      [ReplicaOperationField.VOTER_RETIREMENT]: retirementEval.voterScope,
    };

    // Negative control: unavailable authoritative SERVICES read must defer, never return NOT_FOUND.
    authoritativeObservation = {available: false, row: null};
    const unavailableResp = await mockHandler.handleRemoveReplica(removeRequest);
    assert.equal(unavailableResp.status, ReplicaOperationResponseStatus.ERROR);
    assert.equal(unavailableResp.deferRetry, true);

    // Positive: authoritative syncing voter row is present -> initiates removal (NOT NOT_FOUND).
    authoritativeObservation = {available: true, row: orphanServiceRow};
    const initResp = await mockHandler.handleRemoveReplica(removeRequest);
    assert.equal(initResp.status, ReplicaOperationResponseStatus.INITIATED);
    assert.equal(installedSnapshots.length, 1);
    assert.equal(installedSnapshots[0].snap.state, ReplicaStatus.SYNCING);
    assert.ok(startedAsyncRequest, 'must start async removal for untracked syncing voter');

    // leaveConsensus with service=null and voterRetirement drives RETIRE_REPLICA_PEER (4 -> 3)
    // and waits until committed Raft membership proves ABSENT before SERVICES deletion.
    const exit = await leaveConsensus(mockHandler, {
      operationId: removeOp.operationId,
      partitionId: PARTITION_ID,
      replicaId: ORPHAN_REPLICA_ID,
      voterRetirement: retirementEval.voterScope,
    }, null);
    assert.equal(exit.reason, REPLICA_CONSENSUS_EXIT_REASON.LEADER_REMOVAL_COMMITTED);
    assert.equal(retirePeerRequests, 1);
    assert.equal(committedVoters.some(([id]) => id === ORPHAN_REPLICA_ID), false);
    assert.equal(committedVoters.length, 3);

    // Negative control: if committed Raft membership STILL includes voter, leaveConsensus MUST
    // defer (never delete SERVICES row while peer is still a committed Raft voter!).
    committedVoters.push([ORPHAN_REPLICA_ID, 'n4']);
    const stuckHandler = {
      ...mockHandler,
      messageRouter: {
        deliver: async (_target, payload) => {
          if (payload?.[ReplicaOperationField.TYPE] ===
              ReplicaOperationMessageType.READ_COMMITTED_MEMBERSHIP) {
            return buildDeliveryEnvelope({acknowledged: true}, {
              status: ReplicaOperationResponseStatus.COMPLETED,
              [ReplicaOperationField.MEMBERSHIP]: makeCommittedStamp({
                voterEntries: committedVoters,
              }),
            });
          }
          return buildDeliveryEnvelope({acknowledged: true}, {
            status: ReplicaOperationResponseStatus.INITIATED,
            [ReplicaOperationField.PROPOSAL]: {outcome: 'core_ok'},
          });
        },
      },
      untrackedVoterConsensusExitTimeoutMs: 60,
      untrackedVoterConsensusExitPollMs: 15,
    };
    await assert.rejects(
      () => leaveConsensus(stuckHandler, {
        operationId: removeOp.operationId,
        partitionId: PARTITION_ID,
        replicaId: ORPHAN_REPLICA_ID,
        voterRetirement: retirementEval.voterScope,
      }, null),
      (err) => err?.code === REPLICA_REMOVAL_COMPLETION_DEFERRED && err?.deferRetry === true,
    );

    // Positive control: once authoritative SERVICES row is genuinely absent, untracked REMOVE
    // truthfully returns NOT_FOUND.
    mockHandler.localReplicas.clear();
    mockHandler.inProgressOperations.clear();
    authoritativeObservation = {available: true, row: null};
    const absentResp = await mockHandler.handleRemoveReplica(removeRequest);
    assert.equal(absentResp.status, ReplicaOperationResponseStatus.NOT_FOUND);
  } finally {
    db.close();
  }
});

test('Positive 2 (2 + 1 -> REPLACE): 2 active voters + 1 orphaned syncing follower voter emits FAILED_OR_DEAD REPLACE (never drops to 2 voters)', () => {
  const db = createLedgerDb();
  try {
    insertFailedReplaceOp(db, {target_node_id: 'n3'});
    const orphanedAttempts = readOrphanedFailedCreateAttemptsByPartition(db).get(PARTITION_ID);
    const nodes = [
      makeNodeRow('n1', 'host-1', 1),
      makeNodeRow('n2', 'host-2', 1),
      makeNodeRow('n3', 'host-3', 2),
      makeNodeRow('n4', 'host-3', 1),
    ];
    const eligibility = buildPlacementNodeEligibility({nodeRows: nodes, nowMs: NOW_MS});
    const serviceRows = [
      makeServiceRow({replicaId: `${PARTITION_ID}-r1`, nodeId: 'n1', role: RAFT_ROLE.LEADER}),
      makeServiceRow({replicaId: `${PARTITION_ID}-r2`, nodeId: 'n2', role: RAFT_ROLE.FOLLOWER}),
      makeServiceRow({
        replicaId: ORPHAN_REPLICA_ID,
        nodeId: 'n3',
        status: ReplicaStatus.SYNCING,
        role: RAFT_ROLE.FOLLOWER,
        previousState: ReplicaStatus.CREATING,
        createAttemptToken: ATTEMPT_TOKEN,
      }),
    ];
    const replicaRows = buildPartitionReplicaRows(
      serviceRows,
      'n1',
      false,
      null,
      orphanedAttempts,
    );
    const deficit = evaluatePartitionDeficit({
      partitionId: PARTITION_ID,
      replicationFactor: 3,
      replicaRows,
      eligibility,
    });
    assert.equal(deficit.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
    assert.equal(deficit.candidate.deficitKind, KIND.FAILED_OR_DEAD);
    assert.equal(deficit.candidate.move.type, OperationType.REPLACE);
    assert.equal(deficit.candidate.move.sourceReplicaId, ORPHAN_REPLICA_ID);
    assert.equal(deficit.candidate.move.targetNodeId, 'n4');
  } finally {
    db.close();
  }
});

test('Negative controls: live in-flight op, active voter, mismatched metadata, previous_state=active, and learner rows preserve exact contracts', () => {
  const nodes = [
    makeNodeRow('n1', 'host-1', 1),
    makeNodeRow('n2', 'host-2', 1),
    makeNodeRow('n3', 'host-3', 1),
    makeNodeRow('n4', 'host-1', 2),
  ];
  const eligibility = buildPlacementNodeEligibility({nodeRows: nodes, nowMs: NOW_MS});
  const baseThree = [
    makeServiceRow({replicaId: `${PARTITION_ID}-r1`, nodeId: 'n1', role: RAFT_ROLE.LEADER}),
    makeServiceRow({replicaId: `${PARTITION_ID}-r2`, nodeId: 'n2', role: RAFT_ROLE.FOLLOWER}),
    makeServiceRow({replicaId: `${PARTITION_ID}-r3`, nodeId: 'n3', role: RAFT_ROLE.FOLLOWER}),
  ];

  // (a) Live in-flight SYNCING REPLACE op (completed_at IS NULL) -> NOT classified as failed voter.
  {
    const db = createLedgerDb();
    try {
      insertFailedReplaceOp(db, {
        workflow_step: WORKFLOW_STEP.SYNCING,
        status: ReplicaStatus.SYNCING,
        completed_at: null,
      });
      const orphaned = readOrphanedFailedCreateAttemptsByPartition(db).get(PARTITION_ID) ?? null;
      const rows = buildPartitionReplicaRows(
        [
          ...baseThree,
          makeServiceRow({
            replicaId: ORPHAN_REPLICA_ID,
            nodeId: 'n4',
            status: ReplicaStatus.SYNCING,
            role: RAFT_ROLE.FOLLOWER,
            previousState: ReplicaStatus.CREATING,
            createAttemptToken: ATTEMPT_TOKEN,
          }),
        ],
        'n1',
        false,
        null,
        orphaned,
      );
      const target = rows.find((r) => r.replicaId === ORPHAN_REPLICA_ID);
      assert.equal(target.failed, false);
    } finally {
      db.close();
    }
  }

  // (b) Active voter (status='active') even with terminal FAILED op -> NEVER classified failed.
  // (c) Mismatched attempt token, mismatched created_at, or previous_state='active' -> NEVER failed.
  {
    const db = createLedgerDb();
    try {
      insertFailedReplaceOp(db);
      const orphaned = readOrphanedFailedCreateAttemptsByPartition(db).get(PARTITION_ID);
      const cases = [
        {label: 'active voter', status: SERVICE_STATUS.ACTIVE, previousState: ReplicaStatus.SYNCING},
        {label: 'mismatched token', status: ReplicaStatus.SYNCING, previousState: ReplicaStatus.CREATING, createAttemptToken: 'other-token'},
        {label: 'mismatched created_at', status: ReplicaStatus.SYNCING, previousState: ReplicaStatus.CREATING, createdAt: REPLICA_CREATED_AT + 1},
        {label: 'previous_state=active', status: ReplicaStatus.SYNCING, previousState: SERVICE_STATUS.ACTIVE},
      ];
      for (const spec of cases) {
        const rows = buildPartitionReplicaRows(
          [
            ...baseThree,
            makeServiceRow({
              replicaId: ORPHAN_REPLICA_ID,
              nodeId: 'n4',
              status: spec.status,
              role: RAFT_ROLE.FOLLOWER,
              previousState: spec.previousState,
              createdAt: spec.createdAt ?? REPLICA_CREATED_AT,
              createAttemptToken: spec.createAttemptToken ?? ATTEMPT_TOKEN,
            }),
          ],
          'n1',
          false,
          null,
          orphaned,
        );
        const target = rows.find((r) => r.replicaId === ORPHAN_REPLICA_ID);
        assert.equal(target.failed, false, `must not classify ${spec.label} as failed`);
      }

      // (d) Learner with terminal FAILED op -> STILL routes to learner FAILED_CREATE_CLEANUP.
      const learnerRows = buildPartitionReplicaRows(
        [
          ...baseThree,
          makeServiceRow({
            replicaId: ORPHAN_REPLICA_ID,
            nodeId: 'n4',
            status: ReplicaStatus.SYNCING,
            role: RAFT_ROLE.LEARNER,
            previousState: ReplicaStatus.CREATING,
            createAttemptToken: ATTEMPT_TOKEN,
          }),
        ],
        'n1',
        false,
        null,
        orphaned,
      );
      const learnerTarget = learnerRows.find((r) => r.replicaId === ORPHAN_REPLICA_ID);
      assert.equal(learnerTarget.failedCreate, true);
      const deficit = evaluatePartitionDeficit({
        partitionId: PARTITION_ID,
        replicationFactor: 3,
        replicaRows: learnerRows,
        eligibility,
      });
      assert.equal(deficit.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
      assert.equal(deficit.candidate.deficitKind, KIND.FAILED_CREATE_CLEANUP);
      assert.equal(deficit.candidate.move.voterRetirement, undefined);
    } finally {
      db.close();
    }
  }
});

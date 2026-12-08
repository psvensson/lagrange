import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  COLUMN, NODE_STATE, SERVICE_STATUS, SERVICE_TYPE, STATE, TABLES,
  UNIFIED_SERVICE_TYPE, WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {checkPlacementRemovalGeneration} from
  '../../src/node/replica-handler-placement-learner-cleanup.js';
import {ReplicaStateMachine} from '../../src/node/replica-state-machine.js';
import {PLACEMENT_ADMISSION_ERROR} from
  '../../src/partition/partition-placement-admission-constants.js';
import {requestPlacementAdmission} from '../../src/partition/partition-placement-admission.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  buildFailedCreateCleanupToken,
} from '../../src/rebalancer/failed-create-cleanup-token.js';
import {
  evaluatePlacementLearnerRetirement, isUnscopedPlacementRemoval,
} from '../../src/rebalancer/operation-workflow-placement-learner-retirement.js';
import {
  LEARNER_RETIREMENT_OUTCOME, ReplicaOperationField, ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {OPERATION_METADATA_KEY, OperationType} from
  '../../src/rebalancer/replica-operation-progress.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {
  PLACEMENT_STATEMENT_VALIDITY, buildPlacementAdmissionStatement,
  buildRuntimeServiceAdmissionStatement, canonicalPartitionFailedCreatePrecondition,
  canonicalPlacementStatement,
} from '../../src/rebalancer/replica-placement-owner-admission-statement.js';
import {
  PLACEMENT_CLASS, PLACEMENT_COPY_CAPACITY, PLACEMENT_DEFICIT_KIND,
  PLACEMENT_FORMATION_STATE, PLACEMENT_OUTCOME, PLACEMENT_TRIGGER,
  PLACEMENT_WAITING_REASON,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  PLACEMENT_DEFICIT_STATE, buildPartitionReplicaRows, buildPlacementNodeEligibility,
  evaluatePartitionDeficit,
} from '../../src/rebalancer/replica-placement-owner-deficits.js';
import {orderPlacementCandidates} from '../../src/rebalancer/replica-placement-owner-order.js';
import {PLACEMENT_PASS_CHECKPOINT} from
  '../../src/rebalancer/replica-placement-owner-pass-observation.js';
import {createReplicaPlacementOwner} from '../../src/rebalancer/replica-placement-owner.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {
  applyCommitted, clearFixtureSingletons, resetFixtureSingletons,
} from '../test-helpers/participant-transaction-fixture.js';
import {
  createLifecycleServiceRow, createLifecycleStateStore, createPartitionRow,
} from '../test-helpers/lifecycle-state-store.js';
import {retainedRepairOwnerWithoutRecords} from '../test-helpers/retained-repair-ports.js';
import {ledgerRows, onLedgerLeader} from '../partition/placement-admission-fixture.js';
import {
  COMMITTED_FORMATION, bindPlacementAdmission, startPlacementLedger,
} from './placement-bound-coordinator-fixture.js';
import {
  createMockCache, createTestCoordinator, withAuthoritativeReadDefaults,
} from './test-helpers.js';

const NOW_MS = 1_000_000;
const LEASE_MS = 60_000;
const PARTITION_ID = 'tbl-orders-p1';
const REMOVE_PRECONDITION = ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION;
const THREE_NODE_IDS = Object.freeze(['n1', 'n2', 'n3']);

beforeEach(() => {
  resetFixtureSingletons();
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'n1'}, logging: {level: 'error'}});
  LoggingService.getInstance().initialize({level: 'error'});
});
afterEach(clearFixtureSingletons);

function nodeRow(nodeId, hostId, {
  leaseExpiresAt = NOW_MS + LEASE_MS,
  connectionState = STATE.READY,
  status = NODE_STATE.ACTIVE,
} = {}) {
  return {
    [COLUMN.NODE_ID]: nodeId,
    [COLUMN.STATUS]: status,
    [COLUMN.CONNECTION_STATE]: connectionState,
    [COLUMN.READY_LEASE_EXPIRES_AT]: leaseExpiresAt,
    [COLUMN.BOOT_INCARNATION]: 1,
    ...(hostId === null ? {} : {[COLUMN.HOST_ID]: hostId}),
  };
}

const THREE_HOSTS = Object.freeze([
  nodeRow('n1', 'h1'), nodeRow('n2', 'h2'), nodeRow('n3', 'h3'),
]);
const TWO_HOSTS = Object.freeze([nodeRow('n1', 'h1'), nodeRow('n2', 'h2')]);

function activeVoterRow(partitionId, replicaId, nodeId, role = RAFT_ROLE.FOLLOWER) {
  return createLifecycleServiceRow({
    serviceId: replicaId,
    replicaId,
    partitionId,
    nodeId,
    status: SERVICE_STATUS.ACTIVE,
    raftRole: role,
    createdAt: NOW_MS - 500,
    stateEnteredAt: NOW_MS - 400,
  });
}

function failedCreateRow(partitionId, replicaId, nodeId, overrides = {}) {
  return createLifecycleServiceRow({
    serviceId: replicaId,
    replicaId,
    partitionId,
    nodeId,
    status: ReplicaStatus.FAILED,
    previousState: ReplicaStatus.PENDING,
    raftRole: null,
    cleanupToken: null,
    createAttemptToken: `attempt:${replicaId}:1`,
    createdAt: NOW_MS - 300,
    stateEnteredAt: NOW_MS - 200,
    ...overrides,
  });
}

function samplePrecondition(overrides = {}) {
  return {
    service_id: `${PARTITION_ID}-r4`,
    replica_id: `${PARTITION_ID}-r4`,
    group_id: null,
    partition_id: PARTITION_ID,
    node_id: 'n3',
    service_type: UNIFIED_SERVICE_TYPE.PARTITION,
    status: ReplicaStatus.FAILED,
    created_at: NOW_MS - 300,
    state_entered_at: NOW_MS - 200,
    cleanup_token: buildFailedCreateCleanupToken('add-op-1'),
    create_attempt_token: `attempt:${PARTITION_ID}-r4:1`,
    ...overrides,
  };
}

function statementContext() {
  return {
    sourceNodeId: 'n1',
    repairWaitingSourceNodeIds: new Set(),
    formationLatchEpoch: 1,
    membershipPublicationEpoch: null,
    positions: {},
    kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
    kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
  };
}

function insertLedgerRow(db, row) {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO replica_operations (${columns.join(', ')}) VALUES ` +
      `(${columns.map(() => '?').join(', ')})`,
  ).run(...columns.map((column) => row[column]));
}

const CREATE_OP_DEFAULTS = Object.freeze({
  partitionId: PARTITION_ID,
  targetNodeId: 'n3',
  type: OperationType.ADD,
  terminalFailed: true,
  createdAt: NOW_MS - 300,
  createAdmissionState: CREATE_ADMISSION_STATE.FAILED,
  previousAttemptToken: null,
  attemptSeq: 1,
  claimedPrecondition: null,
});

function buildCreateOpRow(overrides) {
  const opts = {...CREATE_OP_DEFAULTS, ...overrides};
  const workflowStep = opts.workflowStep ??
    (opts.terminalFailed ? WORKFLOW_STEP.FAILED : WORKFLOW_STEP.SYNCING);
  const status = opts.status ??
    (opts.terminalFailed ? ReplicaStatus.FAILED : ReplicaStatus.SYNCING);
  const completedAt = Object.hasOwn(overrides, 'completedAt') ?
    overrides.completedAt :
    (opts.terminalFailed ? NOW_MS - 100 : null);
  const attemptToken = opts.attemptToken ?? `attempt:${opts.replicaId}:1`;
  const stepsHistory = [{
    step: workflowStep,
    timestamp: opts.createdAt,
    ...(opts.claimedPrecondition ?
      {[OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION]:
        opts.claimedPrecondition} :
      {}),
  }];
  return buildCanonicalReplicaOperationRow({
    operationId: opts.operationId,
    type: opts.type,
    partitionId: opts.partitionId,
    entityType: UNIFIED_SERVICE_TYPE.PARTITION,
    entityId: opts.partitionId,
    replicaId: opts.replicaId,
    sourceNodeId: 'n1',
    targetNodeId: opts.targetNodeId,
    status,
    workflowStep,
    createdAt: opts.createdAt,
    updatedAt: completedAt ?? opts.createdAt,
    completedAt,
    stepsHistory,
    createAdmissionState: opts.createAdmissionState,
    createAdmissionToken: `admission:${opts.operationId}`,
    createAdmissionReplicaCreatedAt: opts.createdAt,
    createAdmissionAttemptToken: attemptToken,
    createAdmissionPreviousAttemptToken: opts.previousAttemptToken,
    createAdmissionAttemptSeq: opts.attemptSeq,
    createAdmissionWorkflowUpdatedAt: opts.createdAt,
    createAdmissionOwnerIncarnation: 1,
  }, null);
}

async function waitFor(predicate, label, maxMs = 4_000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(await predicate(), label);
}

// ---------------------------------------------------------------------------
// 1. Deficit priority & 01229d567 / b67ad5542 preservation
// ---------------------------------------------------------------------------

test('deficit model: primary deficits outrank FAILED_CREATE_CLEANUP; settled 3-host and H=2 emit FAILED_CREATE_CLEANUP', () => {
  const threeElig = buildPlacementNodeEligibility({nodeRows: THREE_HOSTS, nowMs: NOW_MS});
  const twoElig = buildPlacementNodeEligibility({nodeRows: TWO_HOSTS, nowMs: NOW_MS});

  // Under-replicated 3-host (2 voters + failed-create on n3) prefers UNDER_REPLICATED ADD.
  const under3 = evaluatePartitionDeficit({
    partitionId: PARTITION_ID,
    replicationFactor: 3,
    replicaRows: buildPartitionReplicaRows([
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
      failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
    ], 'n1', false),
    eligibility: threeElig,
  });
  assert.equal(under3.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
  assert.equal(under3.candidate.deficitKind, PLACEMENT_DEFICIT_KIND.UNDER_REPLICATED);
  assert.equal(under3.candidate.move.type, OperationType.ADD);
  assert.equal(under3.candidate.move.targetNodeId, 'n3');

  // Settled 3-host (3 active voters + orphaned failed-create row) emits FAILED_CREATE_CLEANUP.
  const settled3 = evaluatePartitionDeficit({
    partitionId: PARTITION_ID,
    replicationFactor: 3,
    replicaRows: buildPartitionReplicaRows([
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
      failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r4`, 'n3'),
    ], 'n1', false),
    eligibility: threeElig,
  });
  assert.equal(settled3.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
  assert.equal(settled3.candidate.deficitKind, PLACEMENT_DEFICIT_KIND.FAILED_CREATE_CLEANUP);
  assert.equal(settled3.candidate.repair, false);
  assert.deepEqual(settled3.candidate.move, {
    type: OperationType.REMOVE,
    targetNodeId: 'n3',
    replicaId: `${PARTITION_ID}-r4`,
    sourceReplicaId: null,
    copySourceNodeId: null,
  });

  // Settled H=2 (1 voter + 1 learner + orphaned failed-create row) emits FAILED_CREATE_CLEANUP.
  const settledH2 = evaluatePartitionDeficit({
    partitionId: PARTITION_ID,
    replicationFactor: 3,
    replicaRows: buildPartitionReplicaRows([
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      createLifecycleServiceRow({
        serviceId: `${PARTITION_ID}-r2`,
        replicaId: `${PARTITION_ID}-r2`,
        partitionId: PARTITION_ID,
        nodeId: 'n2',
        status: SERVICE_STATUS.ACTIVE,
        raftRole: RAFT_ROLE.LEARNER,
      }),
      failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n2'),
    ], 'n1', false),
    eligibility: twoElig,
  });
  assert.equal(settledH2.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
  assert.equal(settledH2.candidate.deficitKind, PLACEMENT_DEFICIT_KIND.FAILED_CREATE_CLEANUP);
  assert.equal(settledH2.candidate.repair, false);
  assert.equal(settledH2.candidate.move.replicaId, `${PARTITION_ID}-r3`);

  // Busy partition suppresses failed-create rows in buildPartitionReplicaRows.
  const busyRows = buildPartitionReplicaRows([
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
    failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r4`, 'n3'),
  ], 'n1', true);
  assert.equal(busyRows.some((row) => row.failedCreate === true), false);
});

test('deficit model: preserves FAILED_OR_DEAD, DEAD_LEARNER, tombstone NONE, unready wait, and lowest severity order', () => {
  const threeElig = buildPlacementNodeEligibility({nodeRows: THREE_HOSTS, nowMs: NOW_MS});

  // Failed voter remains FAILED_OR_DEAD.
  const failedVoter = evaluatePartitionDeficit({
    partitionId: PARTITION_ID,
    replicationFactor: 3,
    replicaRows: buildPartitionReplicaRows([
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
      createLifecycleServiceRow({
        serviceId: `${PARTITION_ID}-r3`,
        replicaId: `${PARTITION_ID}-r3`,
        partitionId: PARTITION_ID,
        nodeId: 'n3',
        status: ReplicaStatus.FAILED,
        previousState: ReplicaStatus.ACTIVE,
        raftRole: RAFT_ROLE.FOLLOWER,
      }),
    ], 'n1', false),
    eligibility: threeElig,
  });
  assert.equal(failedVoter.candidate.deficitKind, PLACEMENT_DEFICIT_KIND.FAILED_OR_DEAD);
  assert.equal(failedVoter.candidate.repair, true);

  // Active-failed learner remains DEAD_LEARNER.
  const deadLearner = evaluatePartitionDeficit({
    partitionId: PARTITION_ID,
    replicationFactor: 3,
    replicaRows: buildPartitionReplicaRows([
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
      createLifecycleServiceRow({
        serviceId: `${PARTITION_ID}-l4`,
        replicaId: `${PARTITION_ID}-l4`,
        partitionId: PARTITION_ID,
        nodeId: 'n3',
        status: ReplicaStatus.FAILED,
        previousState: ReplicaStatus.ACTIVE,
        raftRole: RAFT_ROLE.LEARNER,
        cleanupToken: null,
        createdAt: NOW_MS - 100,
        stateEnteredAt: NOW_MS - 50,
      }),
    ], 'n1', false),
    eligibility: threeElig,
  });
  assert.equal(deadLearner.candidate.deficitKind, PLACEMENT_DEFICIT_KIND.DEAD_LEARNER);
  assert.equal(deadLearner.candidate.repair, true);
  assert.ok(deadLearner.candidate.move.learnerRetirement);

  // partition_cleanup tombstone produces NONE.
  const tombstone = evaluatePartitionDeficit({
    partitionId: PARTITION_ID,
    replicationFactor: 3,
    replicaRows: buildPartitionReplicaRows([
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
      createLifecycleServiceRow({
        serviceId: `${PARTITION_ID}-t4`,
        replicaId: `${PARTITION_ID}-t4`,
        serviceType: SERVICE_TYPE.PARTITION_CLEANUP,
        partitionId: PARTITION_ID,
        nodeId: 'n3',
        status: 'owned',
      }),
    ], 'n1', false),
    eligibility: threeElig,
  });
  assert.equal(tombstone.state, PLACEMENT_DEFICIT_STATE.NONE);

  // Failed-create row on unready host waits INCUMBENT_AUTHORITY_UNAVAILABLE; ready host wins if present.
  const unreadyN4 = buildPlacementNodeEligibility({
    nodeRows: [...THREE_HOSTS, nodeRow('n4', 'h4', {leaseExpiresAt: NOW_MS - 1})],
    nowMs: NOW_MS,
  });
  const waiting = evaluatePartitionDeficit({
    partitionId: PARTITION_ID,
    replicationFactor: 3,
    replicaRows: buildPartitionReplicaRows([
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
      failedCreateRow(PARTITION_ID, `${PARTITION_ID}-a-unready`, 'n4'),
    ], 'n1', false),
    eligibility: unreadyN4,
  });
  assert.equal(waiting.state, PLACEMENT_DEFICIT_STATE.WAITING);
  assert.equal(waiting.waiting.deficitKind, PLACEMENT_DEFICIT_KIND.FAILED_CREATE_CLEANUP);
  assert.equal(waiting.waiting.reason, PLACEMENT_WAITING_REASON.INCUMBENT_AUTHORITY_UNAVAILABLE);

  const prefersReady = evaluatePartitionDeficit({
    partitionId: PARTITION_ID,
    replicationFactor: 3,
    replicaRows: buildPartitionReplicaRows([
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
      activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
      failedCreateRow(PARTITION_ID, `${PARTITION_ID}-a-unready`, 'n4'),
      failedCreateRow(PARTITION_ID, `${PARTITION_ID}-z-ready`, 'n3'),
    ], 'n1', false),
    eligibility: unreadyN4,
  });
  assert.equal(prefersReady.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
  assert.equal(prefersReady.candidate.move.replicaId, `${PARTITION_ID}-z-ready`);

  // Severity order: FAILED_CREATE_CLEANUP is strictly last after SURPLUS and REBALANCE.
  const ordered = orderPlacementCandidates([
    {partitionId: 'p-cleanup', placementClass: PLACEMENT_CLASS.USER,
      deficitKind: PLACEMENT_DEFICIT_KIND.FAILED_CREATE_CLEANUP, distinctHostCount: 3, voterCount: 3},
    {partitionId: 'p-rebalance', placementClass: PLACEMENT_CLASS.USER,
      deficitKind: PLACEMENT_DEFICIT_KIND.REBALANCE, distinctHostCount: 3, voterCount: 3},
    {partitionId: 'p-surplus', placementClass: PLACEMENT_CLASS.USER,
      deficitKind: PLACEMENT_DEFICIT_KIND.SURPLUS, distinctHostCount: 3, voterCount: 4},
  ]).map((c) => c.partitionId);
  assert.deepEqual(ordered, ['p-surplus', 'p-rebalance', 'p-cleanup']);
});

// ---------------------------------------------------------------------------
// 2. Statement canonicalization, mutual exclusivity & receiver/workflow guards
// ---------------------------------------------------------------------------

test('statement canonicalization, admission gate, workflow retirement, and receiver authority enforce exact 11-field scope & mutual exclusivity', async () => {
  const precondition = samplePrecondition();
  const baseMove = {
    type: OperationType.REMOVE,
    targetNodeId: 'n3',
    replicaId: `${PARTITION_ID}-r4`,
    sourceReplicaId: null,
    copySourceNodeId: null,
    [REMOVE_PRECONDITION]: precondition,
  };
  const validStatement = buildPlacementAdmissionStatement({
    partitionId: PARTITION_ID,
    placementClass: PLACEMENT_CLASS.USER,
    repair: false,
    move: baseMove,
  }, statementContext());
  assert.deepEqual(
    canonicalPlacementStatement(JSON.parse(JSON.stringify(validStatement))),
    {validity: PLACEMENT_STATEMENT_VALIDITY.VALID, statement: validStatement},
  );
  assert.deepEqual(
    canonicalPartitionFailedCreatePrecondition(precondition, baseMove, PARTITION_ID),
    validStatement.moves[0][REMOVE_PRECONDITION],
  );

  // Runtime-service 2-field precondition remains valid for RUNTIME_SERVICE, invalid for PLACEMENT.
  const runtime2Field = {service_id: 'svc-r1', status: ReplicaStatus.FAILED};
  const runtimeStatement = buildRuntimeServiceAdmissionStatement({
    serviceId: 'svc-1',
    sourceNodeId: 'n1',
    formationLatchEpoch: 1,
    membershipPublicationEpoch: null,
    positions: {},
    move: {
      type: OperationType.REMOVE,
      targetNodeId: 'n3',
      replicaId: 'svc-r1',
      sourceReplicaId: null,
      copySourceNodeId: null,
      [REMOVE_PRECONDITION]: runtime2Field,
    },
  });
  assert.equal(canonicalPlacementStatement(runtimeStatement).validity,
    PLACEMENT_STATEMENT_VALIDITY.VALID);

  const invalidPreconditions = [
    {service_id: `${PARTITION_ID}-r4`, status: ReplicaStatus.FAILED},
    {...precondition, extra_field: true},
    {...precondition, service_id: 'other-replica'},
    {...precondition, replica_id: 'other-replica'},
    {...precondition, partition_id: 'other-p1'},
    {...precondition, node_id: 'n2'},
    {...precondition, service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE},
    {...precondition, status: ReplicaStatus.ACTIVE},
    {...precondition, created_at: -1},
    {...precondition, state_entered_at: -5},
    {...precondition, cleanup_token: 'failed-create:'},
    {...precondition, cleanup_token: 'not-a-claim'},
    {...precondition, create_attempt_token: ''},
  ];
  for (const bad of invalidPreconditions) {
    assert.equal(canonicalPartitionFailedCreatePrecondition(bad, baseMove, PARTITION_ID), null);
    assert.throws(() => buildPlacementAdmissionStatement({
      partitionId: PARTITION_ID,
      placementClass: PLACEMENT_CLASS.USER,
      repair: false,
      move: {...baseMove, [REMOVE_PRECONDITION]: bad},
    }, statementContext()), /placement_admission_statement_invalid/u);
  }

  // Mutual exclusivity & unscoped rejection in statement builder / canonicalizer.
  const voterRetirement = {nodeBootIncarnation: 1, replicaCreatedAt: NOW_MS - 300};
  const learnerRetirement = {
    nodeBootIncarnation: 1, replicaCreatedAt: NOW_MS - 300,
    lifecycleVersion: NOW_MS - 200, lifecycleVersionColumn: 'state_entered_at',
  };
  for (const mixedMove of [
    {...baseMove, voterRetirement},
    {...baseMove, learnerRetirement},
    {type: OperationType.REMOVE, targetNodeId: 'n3', replicaId: `${PARTITION_ID}-r4`,
      voterRetirement, learnerRetirement},
    {type: OperationType.REMOVE, targetNodeId: 'n3', replicaId: `${PARTITION_ID}-r4`},
  ]) {
    assert.throws(() => buildPlacementAdmissionStatement({
      partitionId: PARTITION_ID,
      placementClass: PLACEMENT_CLASS.USER,
      repair: false,
      move: mixedMove,
    }, statementContext()), /placement_admission_statement_invalid/u);
  }

  // Workflow retirement evaluator + isUnscopedPlacementRemoval.
  const makePlacementOp = (admissionExtras, stepPrecondition) => ({
    operationId: `pl-${PARTITION_ID}-1-0`,
    type: OperationType.REMOVE,
    partitionId: PARTITION_ID,
    replicaId: `${PARTITION_ID}-r4`,
    targetNodeId: 'n3',
    stepsHistory: [{
      step: WORKFLOW_STEP.PENDING,
      timestamp: NOW_MS,
      [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
        transitionKind: 'PLACEMENT', ...admissionExtras,
      },
      ...(stepPrecondition !== undefined ?
        {[OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION]: stepPrecondition} :
        {}),
    }],
  });
  const stubOwner = {
    getCriticalReplicaRowsForSafety: async () => [],
  };
  const validOp = makePlacementOp({}, precondition);
  assert.equal(isUnscopedPlacementRemoval(validOp), false);
  assert.equal((await evaluatePlacementLearnerRetirement(stubOwner, validOp, 'replica-handler'))
    .state, LEARNER_RETIREMENT_OUTCOME.NOT_APPLICABLE);

  for (const badOp of [
    makePlacementOp({}, undefined),
    makePlacementOp({}, {service_id: `${PARTITION_ID}-r4`, status: ReplicaStatus.FAILED}),
    makePlacementOp({voterRetirement}, precondition),
    makePlacementOp({learnerRetirement}, precondition),
    makePlacementOp({voterRetirement, learnerRetirement}, undefined),
  ]) {
    assert.equal(isUnscopedPlacementRemoval(badOp), true);
    assert.equal((await evaluatePlacementLearnerRetirement(stubOwner, badOp, 'replica-handler'))
      .state, LEARNER_RETIREMENT_OUTCOME.INTENT_UNSCOPED);
  }

  // Admission apply + coordinator creation skips readPartitionVoterRemovalScope.
  await onLedgerLeader(async (leader) => {
    leader.controllablePort.setProposeHandler(async (entry) => {
      assert.equal(applyCommitted(leader, entry), null);
    });
    const accepted = await requestPlacementAdmission(leader, {
      entryId: 'failed-create-admit-1',
      body: validStatement,
    });
    assert.equal(accepted.placementResult?.outcome, PLACEMENT_OUTCOME.ADMITTED);
    const [admittedRow] = ledgerRows(leader);
    assert.deepEqual(
      JSON.parse(admittedRow.steps_history)[0][
        OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
      ],
      precondition,
    );

    // Receiver checkPlacementRemovalGeneration accepts exact admitted pl-... row and defers
    // mixed, unscoped, malformed, mismatched, and completed rows.
    const makeHandler = (opRow) => ({
      nodeId: 'n3',
      logger: {debug() {}, info() {}, warn() {}, error() {}},
      getControlPlaneSystemTableGateway: () => ({
        readAuthoritativeRows: async () => ({
          success: true, rowSetComplete: true, partial: false,
          rows: opRow ? [opRow] : [],
        }),
      }),
      answerFailedCreateCleanupDeferred: ({deferral}) => ({
        status: ReplicaOperationResponseStatus.ERROR,
        deferRetry: true,
        errorCode: deferral.code,
      }),
    });
    const baseReq = {
      [ReplicaOperationField.OPERATION_ID]: admittedRow.operation_id,
      [ReplicaOperationField.OPERATION_TYPE]: OperationType.REMOVE,
      [ReplicaOperationField.PARTITION_ID]: PARTITION_ID,
      [ReplicaOperationField.REPLICA_ID]: `${PARTITION_ID}-r4`,
      [REMOVE_PRECONDITION]: precondition,
    };
    assert.equal(await checkPlacementRemovalGeneration(makeHandler(admittedRow), baseReq), null);

    // Unscoped PLACEMENT REMOVE still refused at requestPlacementAdmission with REMOVE_INTENT_UNSCOPED.
    const unscopedRes = await requestPlacementAdmission(leader, {
      entryId: 'failed-create-admit-unscoped',
      body: {
        ...validStatement,
        moves: [{
          type: OperationType.REMOVE,
          targetNodeId: 'n3',
          replicaId: `${PARTITION_ID}-r4`,
          sourceReplicaId: null,
          copySourceNodeId: null,
          targetNodeBootIncarnation: null,
          targetNodeStorageIncarnation: null,
        }],
      },
    });
    assert.equal(unscopedRes.failureCode, PLACEMENT_ADMISSION_ERROR.REMOVE_INTENT_UNSCOPED);

    const mismatchedPrecondition = {
      ...precondition,
      state_entered_at: precondition.state_entered_at + 1,
    };
    const completedRow = {...admittedRow, completed_at: NOW_MS + 10};
    for (const [handler, req] of [
      [makeHandler(null), baseReq],
      [makeHandler(completedRow), baseReq],
      [makeHandler(admittedRow), {...baseReq, [REMOVE_PRECONDITION]: mismatchedPrecondition}],
      [makeHandler(admittedRow), {...baseReq, [REMOVE_PRECONDITION]: undefined}],
      [makeHandler(admittedRow),
        {...baseReq, [ReplicaOperationField.VOTER_RETIREMENT]: voterRetirement}],
      [makeHandler(admittedRow),
        {...baseReq, [ReplicaOperationField.LEARNER_RETIREMENT]: learnerRetirement}],
    ]) {
      const blocked = await checkPlacementRemovalGeneration(handler, req);
      assert.equal(blocked?.errorCode, 'REPLICA_REMOVAL_AUTHORITY_DEFERRED');
    }
  });
});

test('coordinator partition REMOVE carrying FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION skips readPartitionVoterRemovalScope', async () => {
  const ledger = await startPlacementLedger({nodeId: 'n1'});
  const precondition = samplePrecondition();
  let safetyReadCalls = 0;
  try {
    const cache = createMockCache({
      nodes: THREE_HOSTS,
      partitions: [createPartitionRow({partitionId: PARTITION_ID, leaderNodeId: 'n1'})],
      services: [
        activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
        activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
        activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
        failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r4`, 'n3', {
          cleanupToken: precondition.cleanup_token,
          createAttemptToken: precondition.create_attempt_token,
        }),
      ],
    });
    const coordinator = createTestCoordinator({
      nodeId: 'n1',
      enableTimeouts: false,
      systemTableCache: cache,
      openLedgerDatabase: ledger.openDatabase,
      readinessFixture: {formation: COMMITTED_FORMATION, now: () => NOW_MS},
    });
    bindPlacementAdmission(coordinator, ledger, false);
    coordinator.workflowOwner.getCriticalReplicaRowsForSafety = async () => {
      safetyReadCalls += 1;
      return [];
    };
    try {
      const op = await coordinator.createOperation({
        type: OperationType.REMOVE,
        entityType: UNIFIED_SERVICE_TYPE.PARTITION,
        entityId: PARTITION_ID,
        partitionId: PARTITION_ID,
        nodeId: 'n3',
        replicaId: `${PARTITION_ID}-r4`,
        [REMOVE_PRECONDITION]: precondition,
      });
      assert.equal(op.type, OperationType.REMOVE);
      assert.equal(safetyReadCalls, 0);
      assert.deepEqual(
        op.stepsHistory[0][OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION],
        precondition,
      );
    } finally {
      await coordinator.shutdown();
    }
  } finally {
    await ledger.stop();
  }
});

// ---------------------------------------------------------------------------
// 3. Negative safety in ReplicaPlacementOwner
// ---------------------------------------------------------------------------

function makeNodeAuthority(nodeRows = THREE_HOSTS) {
  return {
    subscribe: () => () => {},
    scheduleRefresh: () => {},
    answerCommittedNodes: () => ({
      state: 'ready',
      epoch: {publicationEpoch: 7},
      nodeRows,
      formation: {state: PLACEMENT_FORMATION_STATE.FORMED, latchEpoch: 7},
    }),
  };
}

function makeStubWorkflowOwner(decideFailedCreateTargetCleanup) {
  return {
    getCriticalReplicaRowsForSafety: async () => [],
    isVoterReadyFloorCountableReplica: () => true,
    isOperationReplicaRow: (row, op) => row[COLUMN.REPLICA_ID] === op.replicaId,
    getCriticalMinReplicaCount: () => 3,
    decideFailedCreateTargetCleanup,
    repository: retainedRepairOwnerWithoutRecords(),
  };
}

test('negative safety: in-flight CREATE blocks cleanup, missing op blocks cleanup, head-of-line skip advances to eligible row, and tenure loss stops at AFTER_FAILED_CREATE_CLEANUP', async () => {
  const partitionRow = {
    [COLUMN.PARTITION_ID]: PARTITION_ID,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    replica_count: 3,
    [COLUMN.LEADER_NODE_ID]: 'n1',
  };
  const settledVoters = [
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
  ];

  // (a) In-flight non-terminal CREATE blocks cleanup even alongside an older terminal FAILED ADD.
  await onLedgerLeader(async (leader) => {
    leader.controllablePort.setProposeHandler(async (entry) => {
      assert.equal(applyCommitted(leader, entry), null);
    });
    const r4 = failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r4`, 'n3');
    insertLedgerRow(leader.db, buildCreateOpRow({
      operationId: 'old-failed-add', replicaId: r4.replica_id, terminalFailed: true,
      createdAt: NOW_MS - 500,
    }));
    insertLedgerRow(leader.db, buildCreateOpRow({
      operationId: 'inflight-add', replicaId: r4.replica_id, terminalFailed: false,
      createdAt: NOW_MS - 100,
    }));
    let decideCalls = 0;
    const owner = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: leader,
      nodeAuthority: makeNodeAuthority(),
      systemTableCache: createMockCache({
        partitions: [partitionRow],
        services: [...settledVoters, r4],
      }),
      workflowOwner: makeStubWorkflowOwner(async () => {
        decideCalls += 1;
        return {cleanupEligible: true, lifecyclePrecondition: samplePrecondition()};
      }),
      now: () => NOW_MS,
      logger: leader.logger,
    });
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    assert.equal(decideCalls, 0);
    assert.equal(ledgerRows(leader).filter((r) => r.type === OperationType.REMOVE).length, 0);
    owner.shutdown();
  });

  // (b) Missing op blocks cleanup (admits nothing).
  await onLedgerLeader(async (leader) => {
    leader.controllablePort.setProposeHandler(async (entry) => {
      assert.equal(applyCommitted(leader, entry), null);
    });
    const r4 = failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r4`, 'n3');
    let decideCalls = 0;
    const owner = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: leader,
      nodeAuthority: makeNodeAuthority(),
      systemTableCache: createMockCache({
        partitions: [partitionRow],
        services: [...settledVoters, r4],
      }),
      workflowOwner: makeStubWorkflowOwner(async () => {
        decideCalls += 1;
        return {cleanupEligible: true, lifecyclePrecondition: samplePrecondition()};
      }),
      now: () => NOW_MS,
      logger: leader.logger,
    });
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    assert.equal(decideCalls, 0);
    assert.equal(ledgerRows(leader).filter((r) => r.type === OperationType.REMOVE).length, 0);
    owner.shutdown();
  });

  // (c) Multi-row head-of-line skip: r-a is ineligible, r-b is eligible -> admits REMOVE for r-b.
  await onLedgerLeader(async (leader) => {
    leader.controllablePort.setProposeHandler(async (entry) => {
      assert.equal(applyCommitted(leader, entry), null);
    });
    const rA = failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r-a`, 'n3');
    const rB = failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r-b`, 'n2');
    insertLedgerRow(leader.db, buildCreateOpRow({
      operationId: 'add-a-failed', replicaId: rA.replica_id, targetNodeId: 'n3', terminalFailed: true,
    }));
    insertLedgerRow(leader.db, buildCreateOpRow({
      operationId: 'add-b-failed', replicaId: rB.replica_id, targetNodeId: 'n2', terminalFailed: true,
    }));
    const seenOps = [];
    const owner = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: leader,
      nodeAuthority: makeNodeAuthority(),
      systemTableCache: createMockCache({
        partitions: [partitionRow],
        services: [...settledVoters, rA, rB],
      }),
      workflowOwner: makeStubWorkflowOwner(async (op) => {
        seenOps.push(op.operationId);
        if (op.operationId === 'add-a-failed') {
          return {cleanupEligible: false, lifecyclePrecondition: null};
        }
        return {
          cleanupEligible: true,
          lifecyclePrecondition: samplePrecondition({
            service_id: rB.replica_id,
            replica_id: rB.replica_id,
            node_id: 'n2',
            cleanup_token: buildFailedCreateCleanupToken('add-b-failed'),
            create_attempt_token: rB.create_attempt_token,
          }),
        };
      }),
      now: () => NOW_MS,
      logger: leader.logger,
    });
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    assert.deepEqual(seenOps, ['add-a-failed', 'add-b-failed']);
    const removals = ledgerRows(leader).filter((r) => r.type === OperationType.REMOVE);
    assert.equal(removals.length, 1);
    assert.equal(removals[0].replica_id, rB.replica_id);
    assert.equal(removals[0].target_node_id, 'n2');
    owner.shutdown();
  });

  // (d) Tenure loss across decideFailedCreateTargetCleanup admits nothing and stops stale.
  await onLedgerLeader(async (leader) => {
    leader.controllablePort.setProposeHandler(async (entry) => {
      assert.equal(applyCommitted(leader, entry), null);
    });
    const rA = failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r-a`, 'n3');
    const rB = failedCreateRow(PARTITION_ID, `${PARTITION_ID}-r-b`, 'n2');
    insertLedgerRow(leader.db, buildCreateOpRow({
      operationId: 'add-a-failed', replicaId: rA.replica_id, targetNodeId: 'n3', terminalFailed: true,
    }));
    insertLedgerRow(leader.db, buildCreateOpRow({
      operationId: 'add-b-failed', replicaId: rB.replica_id, targetNodeId: 'n2', terminalFailed: true,
    }));
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    const calls = [];
    const owner = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: leader,
      nodeAuthority: makeNodeAuthority(),
      systemTableCache: createMockCache({
        partitions: [partitionRow],
        services: [...settledVoters, rA, rB],
      }),
      workflowOwner: makeStubWorkflowOwner(async (op) => {
        calls.push(op.operationId);
        reached.resolve();
        await release.promise;
        return {
          cleanupEligible: true,
          lifecyclePrecondition: samplePrecondition({
            service_id: rA.replica_id,
            replica_id: rA.replica_id,
            node_id: 'n3',
            cleanup_token: buildFailedCreateCleanupToken('add-a-failed'),
            create_attempt_token: rA.create_attempt_token,
          }),
        };
      }),
      now: () => NOW_MS,
      logger: leader.logger,
    });
    owner.setLeader(true);
    await reached.promise;
    owner.setLeader(false);
    release.resolve();
    await owner.awaitCurrentWorkIdle();
    assert.deepEqual(calls, ['add-a-failed']);
    assert.equal(owner.lastPassSnapshot.stale, true);
    assert.equal(owner.lastPassSnapshot.stoppedAt,
      PLACEMENT_PASS_CHECKPOINT.AFTER_FAILED_CREATE_CLEANUP);
    assert.equal(ledgerRows(leader).filter((r) => r.type === OperationType.REMOVE).length, 0);
    owner.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 4. Full End-to-End Scenario B v3 Witness (+ already-claimed & 9811cb994)
// ---------------------------------------------------------------------------

async function runScenarioBEndToEndWitness({variant}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `failed-create-${variant}-`));
  const timeSource = new VirtualTimeSource({startMs: NOW_MS});
  const ledger = await startPlacementLedger({nodeId: 'n1', timeSource});
  const targetReplicaId = `${PARTITION_ID}-r4`;
  const addOpId = `add-${variant}-1`;
  const attemptT1 = `attempt:${addOpId}:1`;
  const attemptT2 = `attempt:${addOpId}:2`;
  const alreadyClaimed = variant === 'already-claimed';
  const abandonedRotating = variant === 'abandoned-rotating';
  const claimedToken = buildFailedCreateCleanupToken(addOpId);

  const orphanRow = failedCreateRow(PARTITION_ID, targetReplicaId, 'n3', {
    cleanupToken: alreadyClaimed ? claimedToken : null,
    createAttemptToken: attemptT1,
  });
  const claimedPrecondition = alreadyClaimed ? {
    service_id: orphanRow.service_id,
    replica_id: orphanRow.replica_id,
    group_id: orphanRow.group_id,
    partition_id: orphanRow.partition_id,
    node_id: orphanRow.node_id,
    service_type: orphanRow.service_type,
    status: orphanRow.status,
    created_at: orphanRow.created_at,
    state_entered_at: orphanRow.state_entered_at,
    cleanup_token: claimedToken,
    create_attempt_token: attemptT1,
  } : null;

  const initialServices = [
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r2`, 'n2'),
    activeVoterRow(PARTITION_ID, `${PARTITION_ID}-r3`, 'n3'),
    orphanRow,
  ];
  const partitionRow = {
    ...createPartitionRow({partitionId: PARTITION_ID, leaderNodeId: 'n1'}),
    replica_count: 3,
  };
  const lifecycleStore = createLifecycleStateStore({
    services: initialServices,
    partitions: [partitionRow],
  });
  insertLedgerRow(ledger.leader.db, buildCreateOpRow({
    operationId: addOpId,
    replicaId: targetReplicaId,
    targetNodeId: 'n3',
    terminalFailed: true,
    createdAt: orphanRow.created_at,
    createAdmissionState: abandonedRotating ?
      CREATE_ADMISSION_STATE.ROTATING : CREATE_ADMISSION_STATE.FAILED,
    attemptToken: abandonedRotating ? attemptT2 : attemptT1,
    previousAttemptToken: abandonedRotating ? attemptT1 : null,
    attemptSeq: abandonedRotating ? 2 : 1,
    claimedPrecondition,
  }));

  const cache = createMockCache({
    nodes: THREE_HOSTS,
    partitions: [partitionRow],
    services: initialServices,
    replicaOperations: ledgerRows(ledger.leader),
  });
  const syncServicesToCache = () => {
    for (const existing of cache.getAll(TABLES.SERVICES)) {
      if (!lifecycleStore.durable[TABLES.SERVICES].has(existing.service_id)) {
        cache.delete(TABLES.SERVICES, existing.service_id);
      }
    }
    for (const row of lifecycleStore.durable[TABLES.SERVICES].values()) {
      cache.upsert(TABLES.SERVICES, structuredClone(row));
    }
  };

  let targetHandler = null;
  const deliveries = [];
  let fastClockMs = NOW_MS;
  const coordinator = createTestCoordinator({
    nodeId: 'n1',
    enableTimeouts: false,
    replaceWitness: false,
    systemTableCache: cache,
    openLedgerDatabase: ledger.openDatabase,
    setTimeoutFn: (fn, delayMs) => setTimeout(fn, Math.min(delayMs, 20)),
    clearTimeoutFn: (handle) => clearTimeout(handle),
    readinessFixture: {formation: COMMITTED_FORMATION, now: () => NOW_MS},
    messageRouter: {
      getConnectionState: () => STATE.CONNECTED,
      pingNode: async () => true,
      isOutboundQueueAvailable: () => true,
      async deliver(target, payload) {
        const entry = {target, type: payload[ReplicaOperationField.TYPE], payload, answer: null};
        deliveries.push(entry);
        const answer = await targetHandler.handleMessage({
          payload,
          correlationId: payload[ReplicaOperationField.OPERATION_ID],
        });
        entry.answer = answer;
        syncServicesToCache();
        return buildDeliveryEnvelope({acknowledged: true}, answer);
      },
    },
  });

  // Wire shared authoritative SERVICES (lifecycleStore) + shared SQLite replica_operations
  // across both OperationWorkflowOwner and target ReplicaHandler.
  const coordGateway = coordinator.repository.controlPlaneSystemTableGateway;
  const baseCoordRead = coordGateway.readAuthoritativeRows.bind(coordGateway);
  const baseCoordMutate = coordGateway.submitMutation.bind(coordGateway);
  coordGateway.readAuthoritativeRows = async (tableName, sql, params, options) => {
    if (tableName === TABLES.SERVICES) {
      const result = await lifecycleStore.gateway.readAuthoritativeRows(
        tableName, sql, params, options,
      );
      return withAuthoritativeReadDefaults(tableName, result, options);
    }
    return withAuthoritativeReadDefaults(
      tableName, await baseCoordRead(tableName, sql, params, options), options,
    );
  };
  coordGateway.submitMutation = async (mutation, options) => {
    if (mutation.tableName === TABLES.SERVICES) {
      const result = await lifecycleStore.gateway.submitMutation(mutation, options);
      syncServicesToCache();
      return result;
    }
    return baseCoordMutate(mutation, options);
  };

  const handlerGateway = {
    readAuthoritativeRows: (tableName, sql, params, options) =>
      coordGateway.readAuthoritativeRows(tableName, sql, params, options),
    executeAuthoritativeSystemTableRead: (tableName, sql, params, options) =>
      coordGateway.readAuthoritativeRows(tableName, sql, params, options),
    submitMutation: (mutation, options) => coordGateway.submitMutation(mutation, options),
    insertSystemTableRow: (tableName, row, options) =>
      coordGateway.submitMutation({operation: 'insert', tableName, row}, options),
    updateSystemTableRow: (tableName, whereClause, data, options) =>
      coordGateway.submitMutation({operation: 'update', tableName, whereClause, data}, options),
    deleteSystemTableRow: (tableName, whereClause, options) =>
      coordGateway.submitMutation({operation: 'delete', tableName, whereClause}, options),
  };
  const stateMachine = new ReplicaStateMachine({
    nodeId: 'n3',
    systemTableCache: cache,
    controlPlaneSystemTableGateway: handlerGateway,
    now: () => {
      fastClockMs += 10;
      return fastClockMs;
    },
  });
  stateMachine.registerReplicaSnapshot(orphanRow.service_id, {
    partitionId: orphanRow.partition_id,
    nodeId: orphanRow.node_id,
    state: orphanRow.status,
    serviceId: orphanRow.service_id,
    serviceType: orphanRow.service_type,
    serviceAddress: orphanRow.address,
    replicaIdentity: orphanRow.replica_id,
    groupId: orphanRow.group_id,
    cleanupToken: orphanRow.cleanup_token,
    createAttemptToken: orphanRow.create_attempt_token,
    createdAt: orphanRow.created_at,
    durableVersionColumn: 'state_entered_at',
    durableVersion: orphanRow.state_entered_at,
    authoritativeSnapshot: true,
  });
  targetHandler = new ReplicaHandler({
    nodeId: 'n3',
    dataDir,
    systemTableCache: cache,
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: handlerGateway,
    replicaStateMachine: stateMachine,
    createPartitionService: async () => ({}),
    executorOutcomeEmitter: coordinator.executorOutcomeEmitter,
  });
  targetHandler.initialize();
  await targetHandler.awaitRemovedReplicaCleanupAdmissionBarrier();

  try {
    bindPlacementAdmission(coordinator, ledger, false);
    const placementOwner = ledger.leader.rebalancerLeadershipSink;
    placementOwner.notify(PLACEMENT_TRIGGER.SERVICES_CHANGED);
    await placementOwner.awaitCurrentWorkIdle();

    const removeRows = ledgerRows(ledger.leader).filter((r) => r.type === OperationType.REMOVE);
    assert.equal(removeRows.length, 1, `${variant}: ReplicaPlacementOwner admits one pl-... REMOVE`);
    const [removeRow] = removeRows;
    assert.ok(removeRow.operation_id.startsWith(`pl-${PARTITION_ID}-`));
    assert.equal(removeRow.replica_id, targetReplicaId);
    assert.equal(removeRow.target_node_id, 'n3');

    const claimDeliveries = deliveries.filter(
      (d) => d.type === ReplicaOperationMessageType.CLAIM_FAILED_CREATE_CLEANUP,
    );
    assert.equal(claimDeliveries.length, alreadyClaimed ? 0 : 1,
      `${variant}: claim delivery count matches pre-claim state`);

    // Dispatch admitted pl-... REMOVE through OperationWorkflowOwner -> ReplicaHandler ->
    // tombstone completion -> REMOVED -> armFailedCreateCleanupRelease -> row deletion.
    const admittedOp = await coordinator.getOperation(removeRow.operation_id);
    const dispatchResult = await coordinator.dispatchOperation(admittedOp);
    assert.notEqual(dispatchResult?.error, LEARNER_RETIREMENT_OUTCOME.INTENT_UNSCOPED);

    await waitFor(
      async () => (await coordinator.getOperation(removeRow.operation_id))?.workflowStep ===
        WORKFLOW_STEP.REMOVED,
      `${variant}: REMOVE operation settles to REMOVED`,
    );
    await waitFor(
      () => !lifecycleStore.durable[TABLES.SERVICES].has(targetReplicaId),
      `${variant}: armFailedCreateCleanupRelease deletes orphaned services row`,
    );
    const closedCreateRow = ledger.leader.db.prepare(
      'SELECT create_admission_state FROM replica_operations WHERE operation_id = ?',
    ).get(addOpId);
    assert.equal(
      closedCreateRow?.create_admission_state,
      CREATE_ADMISSION_STATE.CLOSED,
      `${variant}: original failed CREATE admission is closed before removal`,
    );

    const remainingRows = [...lifecycleStore.durable[TABLES.SERVICES].values()];
    const nonActiveReplicaCount = remainingRows.filter(
      (row) => row.status !== SERVICE_STATUS.ACTIVE,
    ).length;
    assert.equal(nonActiveReplicaCount, 0, `${variant}: zero non-ACTIVE services rows remain`);
    assert.deepEqual(
      remainingRows.map((row) => row.replica_id).sort(),
      THREE_NODE_IDS.map((_node, idx) => `${PARTITION_ID}-r${idx + 1}`),
      `${variant}: all 3 ACTIVE voters stay intact`,
    );

    // Subsequent placement pass sees NONE and admits nothing more.
    syncServicesToCache();
    placementOwner.notify(PLACEMENT_TRIGGER.SERVICES_CHANGED);
    await placementOwner.awaitCurrentWorkIdle();
    assert.equal(
      ledgerRows(ledger.leader).filter((r) => r.type === OperationType.REMOVE).length,
      1,
      `${variant}: settled cluster admits no second cleanup REMOVE`,
    );
  } finally {
    await targetHandler.shutdown();
    await coordinator.shutdown();
    await ledger.stop();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
}

for (const variant of ['unclaimed-scenario-b-v3', 'already-claimed', 'abandoned-rotating']) {
  test(`end-to-end failed-create cleanup (${variant}): ReplicaPlacementOwner -> claim -> pl-... REMOVE -> ReplicaHandler tombstone -> release deletes row`, async () => {
    await runScenarioBEndToEndWitness({variant});
  });
}

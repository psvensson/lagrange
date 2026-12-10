import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';

import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  COLUMN, NODE_STATE, SERVICE_STATUS, STATE, TABLES,
  UNIFIED_SERVICE_TYPE, WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {ReplicaStateMachine} from '../../src/node/replica-state-machine.js';
import {ManagedMergeWorkflow} from '../../src/partition/managed-merge-workflow.js';
import {isRetryableManagedSplitExecutionFailure} from
  '../../src/partition/managed-split-retry-policy.js';
import {ManagedSplitWorkflow} from '../../src/partition/managed-split-workflow.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {FOUNDING_STATE} from '../../src/partition/partition-placement-admission-decision.js';
import {isTransientProvisioningError} from '../../src/query/schema-provisioning-job-owner.js';
import {SQL_QUERY_ENGINE_SHARED} from '../../src/query/sql-query-engine-shared.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {
  COMMITTED_MEMBERSHIP_REFUSAL,
  COMMITTED_MEMBERSHIP_STAMP_KIND,
} from '../../src/raft/raft-committed-membership-constants.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME,
  PARTICIPANT_RELEASE_ACTION,
  PARTICIPANT_RELEASE_RESULT_FIELD,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {buildFailedCreateCleanupToken} from
  '../../src/rebalancer/failed-create-cleanup-token.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
} from '../../src/rebalancer/replica-operation-constants.js';
import {OPERATION_METADATA_KEY, OperationType} from
  '../../src/rebalancer/replica-operation-progress.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {
  PLACEMENT_DEFICIT_KIND,
  PLACEMENT_FORMATION_STATE,
  PLACEMENT_TRIGGER,
  PLACEMENT_WAITING_REASON,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  PLACEMENT_DEFICIT_STATE,
  buildPartitionReplicaRows,
  buildPlacementNodeEligibility,
  evaluatePartitionDeficit,
  isPreCutoverPendingEpochPartition,
} from '../../src/rebalancer/replica-placement-owner-deficits.js';
import {createReplicaPlacementOwner} from '../../src/rebalancer/replica-placement-owner.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {STORAGE_DEFAULT} from '../../src/storage/storage-constants.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  buildDeliveryEnvelope,
  deliveryAnswerOf,
} from '../../src/transport/transport-semantic-outcome.js';
import {
  applyCommitted,
  clearFixtureSingletons,
  resetFixtureSingletons,
} from '../test-helpers/participant-transaction-fixture.js';
import {
  createLifecycleServiceRow,
  createLifecycleStateStore,
  createPartitionRow,
} from '../test-helpers/lifecycle-state-store.js';
import {
  createHandlerFixture,
  operationRow,
  sqlOperationsAuthority,
  targetLifecycle,
  waitForPhysicalStart,
} from '../test-helpers/replica-create-admission-recovery-fixture.js';
import {retainedRepairOwnerWithoutRecords} from '../test-helpers/retained-repair-ports.js';
import {ledgerRows, onLedgerLeader} from '../partition/placement-admission-fixture.js';
import {
  REQUIRED_ROUTABLE_REPLICAS,
  SPLIT_CHILD,
  SPLIT_TARGETS,
  heldFounders,
  liveFounders,
  probeSplitChild,
  reapHeldFounders,
  retrySplitChildProvisioning,
  withHeldSplitChild,
} from '../query/held-split-child-fixture.js';
import {
  createGateway,
  createServeRefreshFixture,
} from '../query/schema-provisioning-job-test-support.js';
import {
  COMMITTED_FORMATION,
  bindPlacementAdmission,
  startPlacementLedger,
} from './placement-bound-coordinator-fixture.js';
import {
  createMockCache,
  createTestCoordinator,
  withAuthoritativeReadDefaults,
} from './test-helpers.js';

const NOW_MS = 1_000_000;
const LEASE_MS = 60_000;
const TABLE_ID = 'tbl-related-events';
const CHILD_PARTITION_ID = 'tbl-related-events-p2-right';
const ACTIVE_PARTITION_ID = 'tbl-orders-p1';
const THREE_NODES = Object.freeze(['n1', 'n2', 'n3']);
const {QUERY_ERROR_CODE} = SQL_QUERY_ENGINE_SHARED;
const GENESIS_AUTHORITY_UNAVAILABLE = 'GENESIS_GROUP_DISCOVERY_AUTHORITY_UNAVAILABLE';
const CREATE_AUTHORITY_BUDGET_MS = 100;

beforeEach(() => {
  resetFixtureSingletons();
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'n1'}, logging: {level: 'error'}});
  LoggingService.getInstance().initialize({level: 'error'});
});
afterEach(clearFixtureSingletons);

function nodeRow(nodeId, hostId) {
  return {
    [COLUMN.NODE_ID]: nodeId,
    [COLUMN.STATUS]: NODE_STATE.ACTIVE,
    [COLUMN.CONNECTION_STATE]: STATE.READY,
    [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + LEASE_MS,
    [COLUMN.BOOT_INCARNATION]: 1,
    [COLUMN.HOST_ID]: hostId,
  };
}

const THREE_HOSTS = Object.freeze([
  nodeRow('n1', 'h1'),
  nodeRow('n2', 'h2'),
  nodeRow('n3', 'h3'),
]);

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

function tableRow({
  tableId = TABLE_ID,
  activeVersion = 1,
  pendingVersion = 2,
  transitionState = null,
  transitionMetadata = null,
} = {}) {
  return {
    table_id: tableId,
    table_name: 'related_account_events',
    schema_definition: JSON.stringify({
      columns: [{name: 'id', type: 'TEXT', primaryKey: true}],
    }),
    active_partition_version: activeVersion,
    pending_partition_version: pendingVersion,
    ...(transitionState ? {partition_transition_state: transitionState} : {}),
    ...(transitionMetadata ? {
      partition_transition_metadata: JSON.stringify(transitionMetadata),
    } : {}),
  };
}

function versionedPartitionRow({
  partitionId = CHILD_PARTITION_ID,
  tableId = TABLE_ID,
  partitionVersion = 2,
  status = SERVICE_STATUS.ACTIVE,
  leaderNodeId = null,
  replicaCount = 3,
} = {}) {
  return {
    ...createPartitionRow({partitionId, tableId, leaderNodeId, status}),
    partition_version: partitionVersion,
    replica_count: replicaCount,
  };
}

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

function failedFounderRow(partitionId, replicaId, nodeId, overrides = {}) {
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

function insertLedgerRow(db, row) {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO replica_operations (${columns.join(', ')}) VALUES ` +
      `(${columns.map(() => '?').join(', ')})`,
  ).run(...columns.map((column) => row[column]));
}

function resolveFounderOpLifecycle(opts) {
  const terminalFailed = opts.terminalFailed !== false;
  return {
    workflowStep: opts.workflowStep ??
      (terminalFailed ? WORKFLOW_STEP.FAILED : WORKFLOW_STEP.SYNCING),
    status: opts.status ?? (terminalFailed ? ReplicaStatus.FAILED : ReplicaStatus.SYNCING),
    createAdmissionState: opts.createAdmissionState ??
      (terminalFailed ? CREATE_ADMISSION_STATE.FAILED : CREATE_ADMISSION_STATE.MATERIALIZED),
    completedAt: terminalFailed ? NOW_MS - 100 : null,
  };
}

function buildFounderOpRow(opts) {
  const {operationId, partitionId, replicaId, targetNodeId} = opts;
  const founders = opts.founders ?? [replicaId];
  const founderNodeIds = opts.founderNodeIds ?? {[replicaId]: targetNodeId};
  const createdAt = opts.createdAt ?? NOW_MS - 300;
  const lifecycle = resolveFounderOpLifecycle(opts);
  return buildCanonicalReplicaOperationRow({
    operationId,
    type: OperationType.ADD,
    partitionId,
    entityType: UNIFIED_SERVICE_TYPE.PARTITION,
    entityId: partitionId,
    replicaId,
    sourceNodeId: 'n1',
    targetNodeId,
    status: lifecycle.status,
    workflowStep: lifecycle.workflowStep,
    createdAt,
    updatedAt: lifecycle.completedAt ?? createdAt,
    completedAt: lifecycle.completedAt,
    stepsHistory: [{
      step: lifecycle.workflowStep,
      timestamp: createdAt,
      [OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP]: genesisStamp(founders, founderNodeIds),
      [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
        transitionKind: 'FOUND',
        foundingIntentId: opts.foundingIntentId ?? `split-wf:${partitionId}`,
        entryId: opts.foundingEntryId ?? 'found-gen-1',
      },
    }],
    createAdmissionState: lifecycle.createAdmissionState,
    createAdmissionToken: `admission:${operationId}`,
    createAdmissionReplicaCreatedAt: createdAt,
    createAdmissionAttemptToken: opts.attemptToken ?? `attempt:${replicaId}:1`,
    createAdmissionPreviousAttemptToken: null,
    createAdmissionAttemptSeq: 1,
    createAdmissionWorkflowUpdatedAt: createdAt,
    createAdmissionOwnerIncarnation: 1,
  }, null);
}

function preconditionFromServiceRow(row, operationId) {
  return {
    service_id: row.service_id,
    replica_id: row.replica_id,
    group_id: row.group_id,
    partition_id: row.partition_id,
    node_id: row.node_id,
    service_type: row.service_type,
    status: row.status,
    created_at: row.created_at,
    state_entered_at: row.state_entered_at,
    cleanup_token: buildFailedCreateCleanupToken(operationId),
    create_attempt_token: row.create_attempt_token,
  };
}

function deadGen1Rows(partitionId) {
  return [
    failedFounderRow(partitionId, `${partitionId}-g1-0`, 'n1', {
      previousState: ReplicaStatus.SYNCING,
      raftRole: RAFT_ROLE.FOLLOWER,
    }),
    failedFounderRow(partitionId, `${partitionId}-g1-1`, 'n2', {
      previousState: ReplicaStatus.PENDING,
      raftRole: null,
    }),
    failedFounderRow(partitionId, `${partitionId}-g1-2`, 'n3', {
      previousState: ReplicaStatus.PENDING,
      raftRole: null,
    }),
  ];
}

function seedDeadFoundersInLedger(db, partitionId, rows, overrides = {}) {
  const founders = rows.map((row) => row.replica_id);
  const founderNodeIds = Object.fromEntries(rows.map((row) => [row.replica_id, row.node_id]));
  return rows.map((row, idx) => {
    const operationId = `found-g1-${partitionId}-${idx}`;
    insertLedgerRow(db, buildFounderOpRow({
      operationId,
      partitionId,
      replicaId: row.replica_id,
      targetNodeId: row.node_id,
      founders,
      founderNodeIds,
      attemptToken: row.create_attempt_token,
      createdAt: row.created_at,
      ...(typeof overrides === 'function' ? overrides(row, idx) : overrides),
    }));
    return operationId;
  });
}

function asTapTeardownContext(t) {
  return {teardown: (fn) => t.after(fn)};
}

async function waitFor(predicate, label, maxMs = 4_000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(await predicate(), label);
}

function isRetryableForEveryProvisioningCaller(error) {
  const mergeRetryable =
    ManagedMergeWorkflow.prototype.isRetryablePostAdmissionExecutionError(error);
  return isRetryableManagedSplitExecutionFailure(error) &&
    mergeRetryable &&
    isTransientProvisioningError(error);
}

function createSplitWorkflowProbe(engine) {
  return Object.assign(Object.create(ManagedSplitWorkflow.prototype), {
    probeInitialTablePartitionProvisioning: (request) =>
      engine.probeInitialTablePartitionProvisioning(request),
    now: () => NOW_MS,
    nodeId: SPLIT_TARGETS[0],
  });
}

function createMergeWorkflowProbe(engine) {
  return Object.assign(Object.create(ManagedMergeWorkflow.prototype), {
    probeInitialTablePartitionProvisioning: (request) =>
      engine.probeInitialTablePartitionProvisioning(request),
    now: () => NOW_MS,
    nodeId: SPLIT_TARGETS[0],
  });
}

// ---------------------------------------------------------------------------
// Repair 1: ReplicaPlacementOwner failed-founder cleanup (pre-cutover + RF=0)
// ---------------------------------------------------------------------------

test('Repair 1a: isPreCutoverPendingEpochPartition distinguishes pre-cutover pending epoch from active/stale/invalid', () => {
  assert.equal(isPreCutoverPendingEpochPartition(
    {partition_version: 2},
    {active_partition_version: 1, pending_partition_version: 2},
  ), true);
  for (const [partitionRow, tblRow, label] of [
    [{partition_version: 2}, {active_partition_version: 2, pending_partition_version: 2}, 'already active'],
    [{partition_version: 1}, {active_partition_version: 2, pending_partition_version: 3}, 'stale epoch (< active)'],
    [{partition_version: 3}, {active_partition_version: 1, pending_partition_version: 2}, 'non-pending future epoch'],
    [{partition_version: 2}, {active_partition_version: 1, pending_partition_version: null}, 'no pending version'],
    [{partition_version: 2}, {active_partition_version: null, pending_partition_version: 2}, 'no active version'],
    [{partition_version: null}, {active_partition_version: 1, pending_partition_version: 2}, 'null row version'],
    [{partition_version: 2}, null, 'missing table row'],
  ]) {
    assert.equal(
      isPreCutoverPendingEpochPartition(partitionRow, tblRow),
      false,
      `must reject ${label}`,
    );
  }
});

test('Repair 1b: deficit evaluation emits FAILED_CREATE_CLEANUP for dead unfounded groups on active and cleanupOnly pre-cutover partitions while blocking all other moves on cleanupOnly', () => {
  const elig = buildPlacementNodeEligibility({nodeRows: THREE_HOSTS, nowMs: NOW_MS});

  // Active-epoch partition where all 3 Gen 1 founders failed (including 1 syncing follower):
  // must emit FAILED_CREATE_CLEANUP, NEVER WAITING(LEADER_UNKNOWN).
  const activeDeadRows = deadGen1Rows(ACTIVE_PARTITION_ID);
  const activeBuilt = buildPartitionReplicaRows(activeDeadRows);
  assert.equal(activeBuilt.length, 3);
  assert.equal(activeBuilt.every((row) => row.failedCreate === true), true);
  assert.equal(
    activeBuilt.find((row) => row.replicaId === `${ACTIVE_PARTITION_ID}-g1-0`)?.requiresUnfoundedLedger,
    true,
    'failed syncing voter-role founder carries requiresUnfoundedLedger=true',
  );
  const activeDeficit = evaluatePartitionDeficit({
    partitionId: ACTIVE_PARTITION_ID,
    replicationFactor: 3,
    replicaRows: activeBuilt,
    isBusy: false,
    eligibility: elig,
  });
  assert.equal(activeDeficit.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
  assert.equal(activeDeficit.candidate.deficitKind, PLACEMENT_DEFICIT_KIND.FAILED_CREATE_CLEANUP);
  assert.equal(activeDeficit.candidate.move.replicaId, `${ACTIVE_PARTITION_ID}-g1-0`);

  // Pre-cutover cleanupOnly partition with all dead founders -> FAILED_CREATE_CLEANUP.
  const childDeadBuilt = buildPartitionReplicaRows(deadGen1Rows(CHILD_PARTITION_ID));
  const childCleanup = evaluatePartitionDeficit({
    partitionId: CHILD_PARTITION_ID,
    replicationFactor: 3,
    replicaRows: childDeadBuilt,
    isBusy: false,
    cleanupOnly: true,
    eligibility: elig,
  });
  assert.equal(childCleanup.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
  assert.equal(childCleanup.candidate.deficitKind, PLACEMENT_DEFICIT_KIND.FAILED_CREATE_CLEANUP);
  assert.equal(childCleanup.candidate.move.replicaId, `${CHILD_PARTITION_ID}-g1-0`);

  // Pre-cutover cleanupOnly partition MUST NEVER emit ADD/REPLACE/SPREAD/SURPLUS/PROMOTE/DEAD_LEARNER.
  const nonCleanupScenarios = [
    ['under-replicated 1 voter', [activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER)]],
    ['2 voters + failed syncing voter', [
      activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r2`, 'n2'),
      failedFounderRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r3`, 'n3', {
        previousState: ReplicaStatus.SYNCING, raftRole: RAFT_ROLE.FOLLOWER,
      }),
    ]],
    ['2 voters + failed non-voter create', [
      activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r2`, 'n2'),
      failedFounderRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r3`, 'n3'),
    ]],
    ['surplus 4 voters', [
      activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r2`, 'n2'),
      activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r3`, 'n3'),
      activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-r4`, 'n1'),
    ]],
  ];
  for (const [label, rows] of nonCleanupScenarios) {
    const decision = evaluatePartitionDeficit({
      partitionId: CHILD_PARTITION_ID,
      replicationFactor: 3,
      replicaRows: buildPartitionReplicaRows(rows),
      isBusy: false,
      cleanupOnly: true,
      eligibility: elig,
    });
    assert.equal(
      decision.state,
      PLACEMENT_DEFICIT_STATE.NONE,
      `cleanupOnly must never emit a move for "${label}" (got ${decision.state}/${decision.kind})`,
    );
  }
});

test('Repair 1c: negative safety preserves FAILED_OR_DEAD with live voters and rejects previously-ACTIVE or unknown-previous_state failed voters', () => {
  const elig = buildPlacementNodeEligibility({nodeRows: THREE_HOSTS, nowMs: NOW_MS});

  // 2 live voters + 1 failed syncing voter -> FAILED_OR_DEAD REPLACE, NEVER FAILED_CREATE_CLEANUP.
  const mixedRows = buildPartitionReplicaRows([
    activeVoterRow(ACTIVE_PARTITION_ID, `${ACTIVE_PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
    activeVoterRow(ACTIVE_PARTITION_ID, `${ACTIVE_PARTITION_ID}-r2`, 'n2'),
    failedFounderRow(ACTIVE_PARTITION_ID, `${ACTIVE_PARTITION_ID}-r3`, 'n3', {
      previousState: ReplicaStatus.SYNCING,
      raftRole: RAFT_ROLE.FOLLOWER,
    }),
  ]);
  assert.equal(mixedRows.some((row) => row.failedCreate === true), false);
  const mixedDeficit = evaluatePartitionDeficit({
    partitionId: ACTIVE_PARTITION_ID,
    replicationFactor: 3,
    replicaRows: mixedRows,
    isBusy: false,
    eligibility: elig,
  });
  assert.equal(mixedDeficit.state, PLACEMENT_DEFICIT_STATE.CANDIDATE);
  assert.equal(mixedDeficit.candidate.deficitKind, PLACEMENT_DEFICIT_KIND.FAILED_OR_DEAD);

  // All rows failed, but one was previously ACTIVE -> NEVER FAILED_CREATE_CLEANUP.
  const previouslyActiveBuilt = buildPartitionReplicaRows([
    failedFounderRow(ACTIVE_PARTITION_ID, `${ACTIVE_PARTITION_ID}-r1`, 'n1', {
      previousState: ReplicaStatus.ACTIVE,
      raftRole: RAFT_ROLE.FOLLOWER,
    }),
    failedFounderRow(ACTIVE_PARTITION_ID, `${ACTIVE_PARTITION_ID}-r2`, 'n2', {
      previousState: ReplicaStatus.PENDING,
      raftRole: null,
    }),
  ]);
  assert.equal(previouslyActiveBuilt.some((row) => row.failedCreate === true &&
    row.replicaId === `${ACTIVE_PARTITION_ID}-r1`), false);
  const prevActiveDeficit = evaluatePartitionDeficit({
    partitionId: ACTIVE_PARTITION_ID,
    replicationFactor: 3,
    replicaRows: previouslyActiveBuilt,
    isBusy: false,
    eligibility: elig,
  });
  assert.equal(prevActiveDeficit.state, PLACEMENT_DEFICIT_STATE.WAITING);
  assert.equal(prevActiveDeficit.waiting.reason, PLACEMENT_WAITING_REASON.LEADER_UNKNOWN);

  // Failed voter with previous_state=null and cleanup_token=null -> NEVER FAILED_CREATE_CLEANUP.
  const unknownPrevBuilt = buildPartitionReplicaRows([
    failedFounderRow(ACTIVE_PARTITION_ID, `${ACTIVE_PARTITION_ID}-r1`, 'n1', {
      previousState: null,
      raftRole: RAFT_ROLE.FOLLOWER,
      cleanupToken: null,
    }),
  ]);
  assert.equal(Boolean(unknownPrevBuilt[0].failedCreate), false);
  const unknownPrevDeficit = evaluatePartitionDeficit({
    partitionId: ACTIVE_PARTITION_ID,
    replicationFactor: 3,
    replicaRows: unknownPrevBuilt,
    isBusy: false,
    eligibility: elig,
  });
  assert.equal(unknownPrevDeficit.state, PLACEMENT_DEFICIT_STATE.WAITING);
  assert.equal(unknownPrevDeficit.waiting.reason, PLACEMENT_WAITING_REASON.LEADER_UNKNOWN);

  // Already-claimed failed voter (cleanup_token valid even if previous_state null) when all rows
  // are never-active failed creates -> eligible with requiresUnfoundedLedger=true.
  const claimedVoterBuilt = buildPartitionReplicaRows([
    failedFounderRow(ACTIVE_PARTITION_ID, `${ACTIVE_PARTITION_ID}-r1`, 'n1', {
      previousState: null,
      raftRole: RAFT_ROLE.FOLLOWER,
      cleanupToken: buildFailedCreateCleanupToken('found-op-1'),
    }),
  ]);
  assert.equal(claimedVoterBuilt[0].failedCreate, true);
  assert.equal(claimedVoterBuilt[0].requiresUnfoundedLedger, true);
});

test('Repair 1d: ReplicaPlacementOwner cleans dead founders on pre-cutover child and active RF=0, excludes stale/retiring/live pre-cutover children, and enforces ledger UNFOUNDED gate', async () => {
  const deadChildRows = deadGen1Rows(CHILD_PARTITION_ID);

  // (1) Pre-cutover pending-epoch split child with all dead founders (including syncing follower):
  // admits pl-... REMOVE.
  await onLedgerLeader(async (leader) => {
    leader.controllablePort.setProposeHandler(async (entry) => {
      assert.equal(applyCommitted(leader, entry), null);
    });
    const opIds = seedDeadFoundersInLedger(leader.db, CHILD_PARTITION_ID, deadChildRows);
    const seenOpIds = [];
    const owner = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: leader,
      nodeAuthority: makeNodeAuthority(),
      systemTableCache: createMockCache({
        tables: [tableRow({activeVersion: 1, pendingVersion: 2})],
        partitions: [versionedPartitionRow({partitionId: CHILD_PARTITION_ID, partitionVersion: 2})],
        services: deadChildRows,
      }),
      workflowOwner: makeStubWorkflowOwner(async (op) => {
        seenOpIds.push(op.operationId);
        const match = deadChildRows.find((r) => r.replica_id === op.replicaId);
        return {
          cleanupEligible: true,
          lifecyclePrecondition: preconditionFromServiceRow(match, op.operationId),
        };
      }),
      now: () => NOW_MS,
      logger: leader.logger,
    });
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    const removals = ledgerRows(leader).filter((r) => r.type === OperationType.REMOVE);
    assert.equal(removals.length, 1, 'admits cleanup REMOVE for pre-cutover pending-epoch child');
    assert.equal(removals[0].partition_id, CHILD_PARTITION_ID);
    assert.equal(removals[0].replica_id, deadChildRows[0].replica_id,
      'includes syncing follower founder row in cleanup');
    assert.deepEqual(seenOpIds, [opIds[0]]);
    owner.shutdown();
  });

  // (2) Active-epoch partition with live.length === 0 (e.g. CREATE TABLE -p1 dead founders):
  // admits pl-... REMOVE instead of WAITING(LEADER_UNKNOWN).
  await onLedgerLeader(async (leader) => {
    leader.controllablePort.setProposeHandler(async (entry) => {
      assert.equal(applyCommitted(leader, entry), null);
    });
    const deadActiveRows = deadGen1Rows(ACTIVE_PARTITION_ID);
    seedDeadFoundersInLedger(leader.db, ACTIVE_PARTITION_ID, deadActiveRows);
    const owner = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: leader,
      nodeAuthority: makeNodeAuthority(),
      systemTableCache: createMockCache({
        tables: [tableRow({activeVersion: 1, pendingVersion: null})],
        partitions: [versionedPartitionRow({
          partitionId: ACTIVE_PARTITION_ID, partitionVersion: 1,
        })],
        services: deadActiveRows,
      }),
      workflowOwner: makeStubWorkflowOwner(async (op) => {
        const match = deadActiveRows.find((r) => r.replica_id === op.replicaId);
        return {
          cleanupEligible: true,
          lifecyclePrecondition: preconditionFromServiceRow(match, op.operationId),
        };
      }),
      now: () => NOW_MS,
      logger: leader.logger,
    });
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    const removals = ledgerRows(leader).filter((r) => r.type === OperationType.REMOVE);
    assert.equal(removals.length, 1, 'admits cleanup REMOVE on active partition with 0 live voters');
    assert.equal(removals[0].replica_id, deadActiveRows[0].replica_id);
    owner.shutdown();
  });

  // (3) Negative safety on ReplicaPlacementOwner passes:
  // (a) stale epoch (rowVersion < activeVersion), (b) retiring aborted child,
  // (c) pre-cutover child with a live voter, (d) ledger still FOUNDED (sibling ACTIVE in ledger).
  const blockedCases = [
    {
      name: 'stale superseded epoch (rowVersion < activeVersion)',
      tbl: tableRow({activeVersion: 2, pendingVersion: 3}),
      part: versionedPartitionRow({partitionId: CHILD_PARTITION_ID, partitionVersion: 1}),
      services: deadChildRows,
      ledgerOverrides: {},
    },
    {
      name: 'retiring aborted split child',
      tbl: tableRow({
        activeVersion: 1,
        pendingVersion: 2,
        transitionState: PARTITION_TRANSITION_STATE.FAILED,
        transitionMetadata: {
          [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: 'split-aborted-1',
          [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ATTEMPT]: 1,
          [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_FENCE_TOKEN]: 1,
          [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]: 'tbl-related-events-p1',
          [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [CHILD_PARTITION_ID],
          [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
        },
      }),
      part: versionedPartitionRow({partitionId: CHILD_PARTITION_ID, partitionVersion: 2}),
      services: deadChildRows,
      ledgerOverrides: {},
    },
    {
      name: 'pre-cutover child with 1 live voter (must never admit ADD/REPLACE)',
      tbl: tableRow({activeVersion: 1, pendingVersion: 2}),
      part: versionedPartitionRow({partitionId: CHILD_PARTITION_ID, partitionVersion: 2}),
      services: [
        activeVoterRow(CHILD_PARTITION_ID, `${CHILD_PARTITION_ID}-g1-0`, 'n1', RAFT_ROLE.LEADER),
        ...deadChildRows.slice(1),
      ],
      ledgerOverrides: {},
    },
    {
      name: 'authoritative ledger still FOUNDED (sibling founder still ACTIVE in ledger)',
      tbl: tableRow({activeVersion: 1, pendingVersion: 2}),
      part: versionedPartitionRow({partitionId: CHILD_PARTITION_ID, partitionVersion: 2}),
      services: deadChildRows,
      ledgerOverrides: (_row, idx) => (idx === 2 ? {
        terminalFailed: false,
        workflowStep: WORKFLOW_STEP.ACTIVE,
        status: ReplicaStatus.ACTIVE,
        createAdmissionState: CREATE_ADMISSION_STATE.ACTIVE,
      } : {}),
    },
  ];
  for (const blockedCase of blockedCases) {
    await onLedgerLeader(async (leader) => {
      leader.controllablePort.setProposeHandler(async (entry) => {
        assert.equal(applyCommitted(leader, entry), null);
      });
      seedDeadFoundersInLedger(
        leader.db,
        CHILD_PARTITION_ID,
        deadChildRows,
        blockedCase.ledgerOverrides,
      );
      let decideCalls = 0;
      const owner = createReplicaPlacementOwner({
        nodeId: 'n1',
        ledgerPartitionService: leader,
        nodeAuthority: makeNodeAuthority(),
        systemTableCache: createMockCache({
          tables: [blockedCase.tbl],
          partitions: [blockedCase.part],
          services: blockedCase.services,
        }),
        workflowOwner: makeStubWorkflowOwner(async (op) => {
          decideCalls += 1;
          const match = deadChildRows.find((r) => r.replica_id === op.replicaId);
          return {
            cleanupEligible: true,
            lifecyclePrecondition: preconditionFromServiceRow(match, op.operationId),
          };
        }),
        now: () => NOW_MS,
        logger: leader.logger,
      });
      owner.setLeader(true);
      await owner.awaitCurrentWorkIdle();
      assert.equal(decideCalls, 0, `${blockedCase.name}: must not invoke failed-create claim`);
      assert.equal(
        ledgerRows(leader).filter((r) => r.type === OperationType.REMOVE).length,
        0,
        `${blockedCase.name}: must admit 0 REMOVE ops`,
      );
      assert.equal(
        ledgerRows(leader).filter((r) => r.type === OperationType.ADD).length,
        3,
        `${blockedCase.name}: must admit 0 new ADD ops`,
      );
      owner.shutdown();
    });
  }
});

// ---------------------------------------------------------------------------
// Repair 2: Provisioning guard against doomed re-FOUND over un-removed SERVICES
// ---------------------------------------------------------------------------

function assertProvisioningDeferredError(err, label) {
  assert.equal(err?.code, QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE,
    `${label}: TABLE_PARTITION_PROVISIONING_RETRYABLE`);
  assert.equal(err?.retryable, true, `${label}: retryable`);
  assert.equal(err?.deferRetry, true, `${label}: deferRetry`);
  assert.equal(isRetryableForEveryProvisioningCaller(err), true,
    `${label}: retryable for split, merge, and schema job callers`);
}

function isProvisioningDeferralError(err) {
  return err?.code === QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE &&
    err.deferRetry === true;
}

test('Repair 2: UNFOUNDED with un-removed authoritative SERVICES defers precheck, split/merge/schema provisioning, and stale-precheck W5 without minting Gen 2; clearing rows allows Gen 2', async (t) => {
  await withHeldSplitChild(asTapTeardownContext(t), async (scenario) => {
    await reapHeldFounders(scenario);
    const deadServiceRows = [
      failedFounderRow(SPLIT_CHILD.partitionId, `${SPLIT_CHILD.partitionId}-g1-0`, SPLIT_TARGETS[0], {
        previousState: ReplicaStatus.SYNCING, raftRole: RAFT_ROLE.FOLLOWER,
      }),
      failedFounderRow(SPLIT_CHILD.partitionId, `${SPLIT_CHILD.partitionId}-g1-1`, SPLIT_TARGETS[1]),
      failedFounderRow(SPLIT_CHILD.partitionId, `${SPLIT_CHILD.partitionId}-g1-2`, SPLIT_TARGETS[2]),
    ];
    let servicesBehavior = () => withAuthoritativeReadDefaults(TABLES.SERVICES, {
      success: true, rowSetComplete: true, partial: false, rows: deadServiceRows,
    });
    const gateway = scenario.coordinator.controlPlaneSystemTableGateway;
    const baseRead = gateway.readAuthoritativeRows.bind(gateway);
    gateway.readAuthoritativeRows = async (tableName, sql, params, options) => {
      if (tableName === TABLES.SERVICES) return servicesBehavior(sql, params, options);
      return baseRead(tableName, sql, params, options);
    };
    const gen1OpIds = heldFounders(scenario.ledger).map((row) => row.operation_id).sort();
    const expectedBlockingIds = deadServiceRows.map((row) => row.service_id);

    // (1) Precheck (direct, ManagedSplitWorkflow, ManagedMergeWorkflow) defers retryably.
    let probeErr = null;
    try {
      await probeSplitChild(scenario);
    } catch (error) {
      probeErr = error;
    }
    assertProvisioningDeferredError(probeErr, 'direct precheck');
    assert.deepEqual([...(probeErr.blockingServiceIds ?? [])], expectedBlockingIds);
    assert.deepEqual([...(probeErr.operationIds ?? [])].sort(), gen1OpIds);

    await assert.rejects(
      () => createSplitWorkflowProbe(scenario.engine).probeChildProvisioningAdmissions({
        partitionWorkflowId: SPLIT_CHILD.workflowId,
        minimumRoutableReplicaCount: REQUIRED_ROUTABLE_REPLICAS,
        childProvisioningTargetNodeIdsByPartitionId: {[SPLIT_CHILD.partitionId]: SPLIT_TARGETS},
      }),
      isProvisioningDeferralError,
    );
    await assert.rejects(
      () => createMergeWorkflowProbe(scenario.engine).planMergeTargetProvisioning({
        mergedPartitionId: SPLIT_CHILD.partitionId,
        workflowId: SPLIT_CHILD.workflowId,
        candidateTargetNodeIds: SPLIT_TARGETS,
        sourceRoutableNodeIds: SPLIT_TARGETS,
        replicaCount: SPLIT_TARGETS.length,
        leftInfo: {leader_node_id: SPLIT_TARGETS[0]},
        mergeBootstrapReplicaCount: REQUIRED_ROUTABLE_REPLICAS,
      }, {eligibleNodeIds: SPLIT_TARGETS}),
      isProvisioningDeferralError,
    );

    // (2) Full provisioning attempt emits ZERO Gen 2 FOUND rows.
    const retryErr = await retrySplitChildProvisioning(scenario);
    assertProvisioningDeferredError(retryErr, 'full provisioning retry');
    assert.equal(heldFounders(scenario.ledger).length, SPLIT_TARGETS.length,
      'zero doomed Gen 2 rows admitted while dead SERVICES rows remain');
    assert.equal(scenario.foundPayloads.length, 1);

    // (3) Stale precheck (W5) STILL blocked before admitPlacementStatement.
    const w5Err = await retrySplitChildProvisioning(scenario, {
      admissionConvergence: {
        allowed: true,
        existingRoutableNodeIds: [],
        requiredReplicaCount: SPLIT_TARGETS.length,
        minimumRoutableReplicaCount: REQUIRED_ROUTABLE_REPLICAS,
        maximumProvisionableReplicaCount: SPLIT_TARGETS.length,
        foundingAnswer: {
          state: FOUNDING_STATE.FOUNDED,
          adoptable: true,
          foundingEntryId: 'stale-entry',
          liveOperationIds: gen1OpIds,
          liveFounderNodeIds: SPLIT_TARGETS,
        },
      },
    });
    assertProvisioningDeferredError(w5Err, 'W5 stale-precheck');
    assert.equal(heldFounders(scenario.ledger).length, SPLIT_TARGETS.length,
      'W5 stale-precheck path admits zero doomed Gen 2 rows');

    // (4) Unavailable / incomplete / unwitnessed authoritative SERVICES fails closed retryably.
    for (const [label, brokenAnswer] of [
      ['read failed', {success: false, error: 'services-p1 leader unavailable'}],
      ['rowSetComplete=false', withAuthoritativeReadDefaults(TABLES.SERVICES, {
        success: true, rowSetComplete: false, partial: true, rows: [],
      })],
      ['missing leader witness', {
        success: true, rowSetComplete: true, partial: false, rows: [], readAuthorityWitness: null,
      }],
    ]) {
      servicesBehavior = () => brokenAnswer;
      assertProvisioningDeferredError(await retrySplitChildProvisioning(scenario), label);
      assert.equal(heldFounders(scenario.ledger).length, SPLIT_TARGETS.length,
        `${label}: zero Gen 2 rows admitted`);
    }

    // (5) Once FAILED_CREATE_CLEANUP deletes the dead rows, next retry cleanly founds Gen 2!
    servicesBehavior = () => withAuthoritativeReadDefaults(TABLES.SERVICES, {
      success: true, rowSetComplete: true, partial: false, rows: [],
    });
    const probeCleared = await probeSplitChild(scenario);
    assert.equal(probeCleared.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED);
    const foundedGen2Err = await retrySplitChildProvisioning(scenario);
    assert.equal(foundedGen2Err, null,
      `cleared SERVICES allows Gen 2 founding: ${foundedGen2Err?.message}`);
    assert.equal(scenario.foundPayloads.length, 2);
    assert.equal(heldFounders(scenario.ledger).length, 2 * SPLIT_TARGETS.length);
    assert.equal(liveFounders(scenario.ledger).length, SPLIT_TARGETS.length);
  });
});

// ---------------------------------------------------------------------------
// Repair 3: Target ReplicaHandler authoritative verification of GENESIS_REFUSED_GROUP_EXISTS
// ---------------------------------------------------------------------------

test('Repair 3: ReplicaHandler verifies stale cached GENESIS_REFUSED_GROUP_EXISTS against authoritative SERVICES while preserving O1 and failing closed when unavailable', async () => {
  const partitionId = 'tbl-gen2-verify-p2';
  const gen1StaleReplica = `${partitionId}-g1-0`;
  const gen2Founders = [`${partitionId}-g2-0`, `${partitionId}-g2-1`, `${partitionId}-g2-2`];
  const gen2Stamp = {
    kind: COMMITTED_MEMBERSHIP_STAMP_KIND.GENESIS,
    founders: gen2Founders,
    founderNodeIds: {
      [gen2Founders[0]]: 'n1',
      [gen2Founders[1]]: 'n2',
      [gen2Founders[2]]: 'n3',
    },
  };
  const cache = new SystemTableCache();
  cache.applySystemTableChange(SYSTEM_TABLE_NAME.TABLES, 'INSERT', tableRow({tableId: TABLE_ID}));
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.PARTITIONS,
    'INSERT',
    versionedPartitionRow({partitionId, tableId: TABLE_ID, partitionVersion: 2}),
  );
  // Stale local CDC cache still holds the deleted Gen 1 failed row outside Gen 2 founders.
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    'INSERT',
    failedFounderRow(partitionId, gen1StaleReplica, 'n1', {
      previousState: ReplicaStatus.SYNCING,
      raftRole: RAFT_ROLE.FOLLOWER,
    }),
  );

  let authoritativeResponse = null;
  let authoritativeReadCalls = 0;
  const gateway = {
    async readAuthoritativeRows(tableName) {
      assert.equal(tableName, SYSTEM_TABLE_NAME.SERVICES);
      authoritativeReadCalls += 1;
      return authoritativeResponse();
    },
  };
  const handler = new ReplicaHandler({
    nodeId: 'n1',
    systemTableCache: cache,
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: gateway,
    createPartitionService: async () => ({}),
    syncTimeoutMs: 500,
  });

  // (1) Authoritative SERVICES is empty (or only REMOVED) -> stale cache does NOT poison Gen 2!
  for (const rows of [
    [],
    [failedFounderRow(partitionId, gen1StaleReplica, 'n1', {status: ReplicaStatus.REMOVED})],
  ]) {
    authoritativeResponse = () => withAuthoritativeReadDefaults(TABLES.SERVICES, {
      success: true, rowSetComplete: true, partial: false, rows,
    });
    const resolved = await handler.resolveReplicaContextWithRetry(
      partitionId,
      gen2Founders[0],
      {bootstrapMembership: gen2Stamp},
    );
    assert.equal(resolved.existingReplicaCount, 0);
    assert.deepEqual(resolved.bootstrapMembership.founders, gen2Founders);
  }
  assert.equal(authoritativeReadCalls, 2);

  // (2) O1 INTACT: authoritative SERVICES STILL has a non-REMOVED row outside founders ->
  // STILL refuses with GENESIS_REFUSED_GROUP_EXISTS!
  for (const liveStatus of [ReplicaStatus.FAILED, ReplicaStatus.ACTIVE]) {
    authoritativeResponse = () => withAuthoritativeReadDefaults(TABLES.SERVICES, {
      success: true,
      rowSetComplete: true,
      partial: false,
      rows: [failedFounderRow(partitionId, gen1StaleReplica, 'n1', {status: liveStatus})],
    });
    await assert.rejects(
      () => handler.resolveReplicaContextWithRetry(
        partitionId,
        gen2Founders[0],
        {bootstrapMembership: gen2Stamp},
      ),
      (err) => err?.code === COMMITTED_MEMBERSHIP_REFUSAL.GENESIS_REFUSED_GROUP_EXISTS,
      `O1 must still refuse GENESIS when authoritative SERVICES holds ${liveStatus} row`,
    );
  }

  // (3) Unavailable / incomplete / unwitnessed authoritative SERVICES -> fails closed retryably!
  for (const [label, broken] of [
    ['read error', {success: false, error: 'services-p1 timeout'}],
    ['rowSetComplete=false', withAuthoritativeReadDefaults(TABLES.SERVICES, {
      success: true, rowSetComplete: false, partial: true, rows: [],
    })],
    ['missing witness', {
      success: true, rowSetComplete: true, partial: false, rows: [], readAuthorityWitness: null,
    }],
  ]) {
    authoritativeResponse = () => broken;
    await assert.rejects(
      () => handler.resolveReplicaContextWithRetry(
        partitionId,
        gen2Founders[0],
        {bootstrapMembership: gen2Stamp},
      ),
      (err) => err?.code === GENESIS_AUTHORITY_UNAVAILABLE && err.deferRetry === true,
      `${label}: must fail closed with GENESIS_GROUP_DISCOVERY_AUTHORITY_UNAVAILABLE`,
    );
  }

  // (4) Handler without gateway preserves raw GENESIS_REFUSED_GROUP_EXISTS.
  const noGatewayHandler = new ReplicaHandler({
    nodeId: 'n1',
    systemTableCache: cache,
    cdcIntegrationService: {},
    createPartitionService: async () => ({}),
    syncTimeoutMs: 500,
  });
  await assert.rejects(
    () => noGatewayHandler.resolveReplicaContextWithRetry(
      partitionId,
      gen2Founders[0],
      {bootstrapMembership: gen2Stamp},
    ),
    (err) => err?.code === COMMITTED_MEMBERSHIP_REFUSAL.GENESIS_REFUSED_GROUP_EXISTS,
  );
  await handler.shutdown();
  await noGatewayHandler.shutdown();
});

// ---------------------------------------------------------------------------
// Repair 4: Retire parked failed-create runtime on retained recovery
// ---------------------------------------------------------------------------

async function withParkedRetainedActivation(run) {
  const row = operationRow();
  const clock = new VirtualTimeSource({startMs: 1000});
  const fixture = await createHandlerFixture({
    row,
    targetRow: targetLifecycle(row),
    timeSource: clock,
    authorityFor: (cache) => sqlOperationsAuthority(cache, [row]),
  });
  const {handler, authority} = fixture;
  handler.syncTimeoutMs = CREATE_AUTHORITY_BUDGET_MS;
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  const releaseRequests = [];
  const releaseRouter = handler.messageRouter;
  const deliver = releaseRouter.deliver.bind(releaseRouter);
  releaseRouter.deliver = async (address, payload) => {
    assert.equal(payload.action, PARTICIPANT_RELEASE_ACTION.RELEASE);
    releaseRequests.push(payload);
    const delivered = await deliver(address, payload);
    assert.equal(
      deliveryAnswerOf(delivered)?.[PARTICIPANT_RELEASE_RESULT_FIELD]?.outcome,
      PARTICIPANT_CUTOVER_OUTCOME.CUT_OVER,
    );
    if (releaseRequests.length === 1) {
      entered.resolve();
      await held.promise;
      return buildDeliveryEnvelope({acknowledged: false, error: 'FRESH_CREATE_RELEASE_UNAVAILABLE'});
    }
    return delivered;
  };
  handler.initialize();
  await handler.awaitReplicaCreateAdmissionRecoveryBarrier();
  await waitForPhysicalStart(fixture);
  const worker = Promise.all([...handler.operationTasks]);
  try {
    fixture.releaseFactory();
    await entered.promise;
    clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
    held.resolve();
    await worker;
    await run({...fixture, row, clock});
  } finally {
    held.resolve();
    await worker;
    await handler.shutdown();
    authority.close();
  }
}

async function markServicesRowFailed(fixture, previousState) {
  const current = fixture.authority.lifecycleStore.durableRow(
    SYSTEM_TABLE_NAME.SERVICES,
    fixture.row.replica_id,
  );
  const updated = await fixture.authority.lifecycleStore.gateway.updateSystemTableRow(
    SYSTEM_TABLE_NAME.SERVICES,
    {service_id: fixture.row.replica_id, status: current.status},
    {
      status: ReplicaStatus.FAILED,
      previous_state: previousState,
      state_entered_at: current.state_entered_at + 10,
      updated_at: current.updated_at + 10,
    },
  );
  assert.equal(updated.outcome, 'applied');
  const failedRow = fixture.authority.lifecycleStore.durableRow(
    SYSTEM_TABLE_NAME.SERVICES,
    fixture.row.replica_id,
  );
  fixture.cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', failedRow);
  return failedRow;
}

test('Repair 4: retained recovery fences parked failed-create runtime when previous_state=syncing, preserves runtime when previous_state=active or REMOVE_REPLICA owns exit', async () => {
  // (1) previous_state='syncing' -> settles FAILED, releases claim, AND shuts down/fences runtime!
  await withParkedRetainedActivation(async (f) => {
    const owner = f.handler.getReplicaCreateAdmissionOwner();
    assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), true);
    assert.ok(f.handler.getTrackedService(f.row.replica_id), 'parked runtime is open before failure');
    await markServicesRowFailed(f, ReplicaStatus.SYNCING);
    f.handler.startReplicaCreateAdmissionRecovery();
    await f.handler.replicaCreateAdmissionRecoveryTask;
    assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
      CREATE_ADMISSION_STATE.FAILED);
    assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false);
    assert.equal(f.physicalShutdowns(), 1,
      'retained recovery must shut down failed-create openedService so REMOVE_REPLICA does not stall');
    assert.equal(f.handler.localServices.get(f.row.replica_id), undefined);
    assert.equal(f.handler.localReplicas.get(f.row.replica_id)?.service ?? null, null);
  });

  // (2) Fail-closed negative controls: non-create or absent previous_state (with null cleanup_token)
  // settles FAILED & releases claim, but preserves live runtime for REMOVE_REPLICA consensus exit!
  for (const previousState of [
    ReplicaStatus.ACTIVE,
    'ACTIVE',
    null,
    ReplicaStatus.REMOVING,
    ReplicaStatus.STOPPED,
  ]) {
    await withParkedRetainedActivation(async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      const liveService = f.handler.getTrackedService(f.row.replica_id);
      const failedRow = await markServicesRowFailed(f, previousState);
      assert.equal(failedRow.cleanup_token, null);
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
        CREATE_ADMISSION_STATE.FAILED);
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false);
      assert.equal(f.physicalShutdowns(), 0,
        `previous_state=${String(previousState)} must fail closed without shutting down runtime`);
      assert.equal(f.handler.localServices.get(f.row.replica_id), liveService);
    });
  }

  // (3) Negative control (Ruling F2): REMOVE_REPLICA in progress -> defers runtime shutdown!
  await withParkedRetainedActivation(async (f) => {
    const owner = f.handler.getReplicaCreateAdmissionOwner();
    const liveService = f.handler.getTrackedService(f.row.replica_id);
    await markServicesRowFailed(f, ReplicaStatus.SYNCING);
    f.handler.inProgressOperations.set('remove-active-1', {
      type: ReplicaOperationMessageType.REMOVE_REPLICA,
      replicaId: f.row.replica_id,
      partitionId: f.row.partition_id,
      startedAt: 2100,
    });
    try {
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false);
      assert.equal(f.physicalShutdowns(), 0,
        'in-progress REMOVE_REPLICA retains runtime shutdown authority (Ruling F2)');
      assert.equal(f.handler.localServices.get(f.row.replica_id), liveService);
    } finally {
      f.handler.inProgressOperations.delete('remove-active-1');
    }
  });
});

// ---------------------------------------------------------------------------
// End-to-End Composed Witness (All 4 Repairs Together)
// ---------------------------------------------------------------------------

function createNodeReplicaHandler({
  nodeId,
  dataDir,
  cache,
  gateway,
  executorOutcomeEmitter,
  nowFn,
  serviceRow,
}) {
  const stateMachine = new ReplicaStateMachine({
    nodeId,
    systemTableCache: cache,
    controlPlaneSystemTableGateway: gateway,
    now: nowFn,
  });
  stateMachine.registerReplicaSnapshot(serviceRow.service_id, {
    partitionId: serviceRow.partition_id,
    nodeId: serviceRow.node_id,
    state: serviceRow.status,
    serviceId: serviceRow.service_id,
    serviceType: serviceRow.service_type,
    serviceAddress: serviceRow.address,
    replicaIdentity: serviceRow.replica_id,
    groupId: serviceRow.group_id,
    cleanupToken: serviceRow.cleanup_token,
    createAttemptToken: serviceRow.create_attempt_token,
    createdAt: serviceRow.created_at,
    durableVersionColumn: 'state_entered_at',
    durableVersion: serviceRow.state_entered_at,
    authoritativeSnapshot: true,
  });
  return new ReplicaHandler({
    nodeId,
    dataDir,
    systemTableCache: cache,
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: gateway,
    replicaStateMachine: stateMachine,
    createPartitionService: async () => ({}),
    executorOutcomeEmitter,
  });
}

function wireSharedServicesGateway(coordinator, lifecycleStore, syncServicesToCache) {
  const coordGateway = coordinator.repository.controlPlaneSystemTableGateway;
  const baseRead = coordGateway.readAuthoritativeRows.bind(coordGateway);
  const baseMutate = coordGateway.submitMutation.bind(coordGateway);
  coordGateway.readAuthoritativeRows = async (tableName, sql, params, options) => {
    if (tableName === TABLES.SERVICES) {
      const result = await lifecycleStore.gateway.readAuthoritativeRows(
        tableName, sql, params, options,
      );
      return withAuthoritativeReadDefaults(tableName, result, options);
    }
    return withAuthoritativeReadDefaults(
      tableName,
      await baseRead(tableName, sql, params, options),
      options,
    );
  };
  coordGateway.submitMutation = async (mutation, options) => {
    if (mutation.tableName === TABLES.SERVICES) {
      const result = await lifecycleStore.gateway.submitMutation(mutation, options);
      syncServicesToCache();
      return result;
    }
    return baseMutate(mutation, options);
  };
  return {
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
}

function seedOnDiskReplicaFiles(dataDir, partitionId, replicaId) {
  const partitionDir = path.join(dataDir, STORAGE_DEFAULT.PARTITIONS_DIRNAME, partitionId);
  fs.mkdirSync(partitionDir, {recursive: true});
  const basePath = path.join(partitionDir, `${replicaId}${STORAGE_DEFAULT.DB_EXT}`);
  for (const suffix of ['', '-wal', '-shm']) {
    fs.writeFileSync(`${basePath}${suffix}`, `stale-gen1-bytes:${replicaId}${suffix}`);
  }
  return basePath;
}

test('End-to-end Bug #W1-Live-3 witness: failed Gen 1 pre-cutover founders -> provisioning defers -> ReplicaPlacementOwner cleans all 3 rows + disk files -> Gen 2 founds cleanly despite stale CDC cache', async (t) => {
  const tempDirs = THREE_NODES.map((nodeId) =>
    fs.mkdtempSync(path.join(os.tmpdir(), `w1-live3-${nodeId}-`)));
  const dataDirByNode = Object.fromEntries(THREE_NODES.map((n, i) => [n, tempDirs[i]]));
  const timeSource = new VirtualTimeSource({startMs: NOW_MS});
  const ledger = await startPlacementLedger({nodeId: 'n1', timeSource});
  const tbl = tableRow({tableId: TABLE_ID, activeVersion: 1, pendingVersion: 2});
  const childPartition = versionedPartitionRow({
    partitionId: CHILD_PARTITION_ID,
    tableId: TABLE_ID,
    partitionVersion: 2,
    replicaCount: 3,
  });
  const gen1Rows = deadGen1Rows(CHILD_PARTITION_ID);
  const gen1OpIds = seedDeadFoundersInLedger(ledger.leader.db, CHILD_PARTITION_ID, gen1Rows, {
    foundingIntentId: `split-w1-live3:${CHILD_PARTITION_ID}`,
  });

  // Real on-disk DB/WAL/SHM files for the syncing follower founder on n1.
  const n1DbPath = seedOnDiskReplicaFiles(
    dataDirByNode.n1,
    CHILD_PARTITION_ID,
    gen1Rows[0].replica_id,
  );
  assert.equal(fs.existsSync(n1DbPath), true, 'setup: n1 failed syncing founder created DB files');

  const lifecycleStore = createLifecycleStateStore({
    services: gen1Rows,
    partitions: [childPartition],
  });
  const cache = createMockCache({
    nodes: THREE_HOSTS,
    tables: [tbl],
    partitions: [childPartition],
    services: gen1Rows,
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

  const handlersByNode = new Map();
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
        const targetNodeId = String(target).split('/')[0];
        const handler = handlersByNode.get(targetNodeId);
        assert.ok(handler, `expected handler for ${targetNodeId}`);
        const answer = await handler.handleMessage({
          payload,
          correlationId: payload[ReplicaOperationField.OPERATION_ID],
        });
        syncServicesToCache();
        return buildDeliveryEnvelope({acknowledged: true}, answer);
      },
    },
  });
  const sharedGateway = wireSharedServicesGateway(
    coordinator,
    lifecycleStore,
    syncServicesToCache,
  );
  const nextTickMs = () => {
    fastClockMs += 10;
    return fastClockMs;
  };
  for (let i = 0; i < THREE_NODES.length; i += 1) {
    const nodeId = THREE_NODES[i];
    const handler = createNodeReplicaHandler({
      nodeId,
      dataDir: dataDirByNode[nodeId],
      cache,
      gateway: sharedGateway,
      executorOutcomeEmitter: coordinator.executorOutcomeEmitter,
      nowFn: nextTickMs,
      serviceRow: gen1Rows[i],
    });
    handler.initialize();
    await handler.awaitRemovedReplicaCleanupAdmissionBarrier();
    handlersByNode.set(nodeId, handler);
  }

  // Real SQLQueryEngine wired to the same coordinator & placement ledger.
  const {engine} = createServeRefreshFixture(asTapTeardownContext(t), createGateway());
  engine.rebalanceCoordinator = coordinator;
  engine.getAvailableStorageNodes = () => [...THREE_NODES];
  engine.getRoutablePartitionServiceNodeIds = () => [];
  engine.readProvisioningTargetAdmission = async () => ({allowed: true, rejection: null});
  for (const wait of [
    'waitForPartitionServiceMetadata',
    'waitForMinimumRoutableReplicaMetadata',
    'waitForRoutablePartitionServiceCount',
    'waitForPartitionLeaderService',
  ]) {
    engine[wait] = async () => {};
  }
  const splitProvisioningTarget = {
    partitionId: CHILD_PARTITION_ID,
    partitionWorkflowId: 'split-w1-live3',
    targetNodeIds: [...THREE_NODES],
    replicaCount: 3,
    minimumRoutableReplicaCount: 2,
  };

  try {
    bindPlacementAdmission(coordinator, ledger, false);
    const placementOwner = ledger.leader.rebalancerLeadershipSink;

    // Step 1 (Repair 2): Retry before cleanup finishes defers without minting Gen 2.
    await assert.rejects(
      () => engine.probeInitialTablePartitionProvisioning(splitProvisioningTarget),
      (err) => err?.code === QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE &&
        err.deferRetry === true &&
        err.blockingServiceIds?.length === 3,
    );
    await assert.rejects(
      () => engine.provisionInitialTablePartition(splitProvisioningTarget),
      (err) => err?.code === QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE &&
        err.deferRetry === true,
    );
    assert.equal(ledgerRows(ledger.leader).length, 3, 'zero doomed Gen 2 rows minted before cleanup');

    // Step 2 (Repair 1): ReplicaPlacementOwner sweeps all 3 dead founders sequentially on the
    // pre-cutover pending-epoch split child (1 syncing/follower + 2 pending/null).
    const completedRemovals = [];
    for (let step = 0; step < 3; step += 1) {
      syncServicesToCache();
      placementOwner.notify(PLACEMENT_TRIGGER.SERVICES_CHANGED);
      await placementOwner.awaitCurrentWorkIdle();
      const removeRows = ledgerRows(ledger.leader).filter(
        (r) => r.type === OperationType.REMOVE && !completedRemovals.includes(r.operation_id),
      );
      assert.equal(removeRows.length, 1, `pass ${step + 1}: admits one pl-... REMOVE`);
      const [removeRow] = removeRows;
      const admittedOp = await coordinator.getOperation(removeRow.operation_id);
      await coordinator.dispatchOperation(admittedOp);
      await waitFor(
        async () => (await coordinator.getOperation(removeRow.operation_id))?.workflowStep ===
          WORKFLOW_STEP.REMOVED,
        `pass ${step + 1}: REMOVE settles to REMOVED`,
      );
      await waitFor(
        () => !lifecycleStore.durable[TABLES.SERVICES].has(removeRow.replica_id),
        `pass ${step + 1}: authoritative SERVICES row deleted`,
      );
      completedRemovals.push(removeRow.operation_id);
    }
    assert.equal(lifecycleStore.durable[TABLES.SERVICES].size, 0,
      'all 3 dead Gen 1 SERVICES rows deleted');
    for (const opId of gen1OpIds) {
      const closedRow = ledger.leader.db.prepare(
        'SELECT create_admission_state FROM replica_operations WHERE operation_id = ?',
      ).get(opId);
      assert.equal(closedRow?.create_admission_state, CREATE_ADMISSION_STATE.CLOSED,
        `${opId}: CREATE admission closed`);
    }
    for (const suffix of ['', '-wal', '-shm']) {
      assert.equal(fs.existsSync(`${n1DbPath}${suffix}`), false,
        `n1 dead founder file ${suffix || '.db'} removed from disk`);
    }

    // Step 3: Next managed split retry cleanly founds Generation 2 in the real SQLite ledger!
    const dispatchedGen2 = [];
    coordinator.workflowOwner.executeOperation = async (operation) => {
      dispatchedGen2.push(operation);
      return {success: true};
    };
    const probeGen2 = await engine.probeInitialTablePartitionProvisioning(splitProvisioningTarget);
    assert.equal(probeGen2.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED);
    await engine.provisionInitialTablePartition(splitProvisioningTarget);
    const gen2Ops = ledgerRows(ledger.leader).filter(
      (row) => row.type === OperationType.ADD && !gen1OpIds.includes(row.operation_id),
    );
    assert.equal(gen2Ops.length, 3, 'Gen 2 admitted cleanly with 3 fresh founder rows');
    assert.equal(dispatchedGen2.length, 3, 'all 3 Gen 2 founders dispatched');

    // Step 4 (Repair 3): Deliberately inject 1 stale deleted Gen-1 failed row into n1's local
    // systemTableCache (simulating CDC DELETE lag) and verify n1's real ReplicaHandler resolves
    // Gen 2's GENESIS stamp cleanly via authoritative SERVICES with ZERO GENESIS_REFUSED_GROUP_EXISTS!
    cache.upsert(TABLES.SERVICES, structuredClone(gen1Rows[0]));
    const gen2Founders = gen2Ops.map((row) => row.replica_id);
    const gen2Stamp = {
      kind: COMMITTED_MEMBERSHIP_STAMP_KIND.GENESIS,
      founders: gen2Founders,
      founderNodeIds: Object.fromEntries(
        gen2Ops.map((row) => [row.replica_id, row.target_node_id]),
      ),
    };
    const n1Gen2Op = gen2Ops.find((row) => row.target_node_id === 'n1');
    const resolvedGen2 = await handlersByNode.get('n1').resolveReplicaContextWithRetry(
      CHILD_PARTITION_ID,
      n1Gen2Op.replica_id,
      {bootstrapMembership: gen2Stamp},
    );
    assert.equal(resolvedGen2.existingReplicaCount, 0);
    assert.deepEqual(resolvedGen2.bootstrapMembership.founders, gen2Founders);
  } finally {
    for (const handler of handlersByNode.values()) {
      await handler.shutdown();
    }
    await coordinator.shutdown();
    await ledger.stop();
    for (const dir of tempDirs) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
});

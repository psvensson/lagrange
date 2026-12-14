import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COLUMN,
  NODE_STATE,
  SERVICE_STATUS,
  SERVICE_TYPE,
  STATE,
  TABLES,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  SERVE_ELIGIBILITY_STATE,
  SERVE_ELIGIBILITY_UNAVAILABLE_REASON,
  ServeEligibilityOwner,
} from '../../src/control-plane/serve-eligibility-owner.js';
import {
  ControlPlaneReadinessService,
} from '../../src/control-plane/control-plane-readiness-service.js';
import {
  readCommittedNodeFloor,
} from '../../src/rebalancer/operation-workflow-committed-node-floor.js';
import {
  evaluatePlacementLearnerRetirement,
} from '../../src/rebalancer/operation-workflow-placement-learner-retirement.js';
import {
  LEARNER_RETIREMENT_OUTCOME,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  OPERATION_METADATA_KEY,
  OperationType,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  PLACEMENT_TRANSITION_KIND,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  applyRebalanceCoordinatorOperationCreationSupportMethods,
} from '../../src/rebalancer/rebalance-coordinator-operation-creation-support.js';

const NOW_MS = 1_765_800_000_000;
const PARTITION_ID = 'control_plane_publications-p1';
const REPLICA_CREATED_AT = NOW_MS - 30_000;

function makeNodeRow(nodeId, overrides = {}) {
  return {
    [COLUMN.NODE_ID]: nodeId,
    host_id: `host-${nodeId}`,
    [COLUMN.STATUS]: NODE_STATE.ACTIVE,
    [COLUMN.CONNECTION_STATE]: STATE.READY,
    [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + 60_000,
    [COLUMN.LAST_HEARTBEAT]: NOW_MS - 500,
    [COLUMN.BOOT_INCARNATION]: 3,
    ...overrides,
  };
}

function makePublicationRow(epoch = 10, nodeIds = ['n1', 'n2', 'n3']) {
  return {
    publication_id: `pub-${epoch}`,
    publication_kind: 'cluster_membership',
    publication_epoch: epoch,
    status: 'PUBLISHED',
    published_active_node_ids: JSON.stringify(nodeIds),
    required_ack_node_ids: JSON.stringify(nodeIds),
    acknowledged_node_ids: JSON.stringify(nodeIds),
    updated_at: NOW_MS,
  };
}

function makeVoterServiceRow(replicaId, nodeId, role = RAFT_ROLE.FOLLOWER) {
  return {
    service_id: replicaId,
    [COLUMN.REPLICA_ID]: replicaId,
    [COLUMN.PARTITION_ID]: PARTITION_ID,
    [COLUMN.NODE_ID]: nodeId,
    service_type: SERVICE_TYPE.PARTITION,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    [COLUMN.RAFT_ROLE]: role,
    [COLUMN.CREATED_AT]: REPLICA_CREATED_AT,
    state_entered_at: REPLICA_CREATED_AT + 1000,
    updated_at: REPLICA_CREATED_AT + 2000,
  };
}

function createReadinessHarness({nodesFail = false, publicationsFail = false, nodes = null} = {}) {
  const state = {
    nowMs: NOW_MS,
    nodesFail,
    publicationsFail,
    nodes: nodes || [makeNodeRow('n1'), makeNodeRow('n2'), makeNodeRow('n3')],
    publications: [makePublicationRow(10)],
    tableReads: [],
  };
  const readiness = new ControlPlaneReadinessService({
    nodeId: 'n1',
    systemTableCache: new SystemTableCache(),
    now: () => state.nowMs,
    authoritativeReadinessRepairQueryTimeoutMs: 1500,
    authoritativeControlPlaneView: {
      syncOwnerDependencies: () => {},
      readReadinessOwnerRows: async (tableName) => {
        state.tableReads.push(tableName);
        if (tableName === TABLES.NODES) {
          if (state.nodesFail) {
            return {success: false, error: 'ROUTER_MESSAGE_TIMEOUT', rows: []};
          }
          return {success: true, rows: state.nodes.map((r) => ({...r}))};
        }
        if (tableName === TABLES.CONTROL_PLANE_PUBLICATIONS) {
          if (state.publicationsFail) {
            return {success: false, error: 'ROUTER_MESSAGE_TIMEOUT', rows: []};
          }
          return {success: true, rows: state.publications.map((r) => ({...r}))};
        }
        return {success: false, error: `unexpected table ${tableName}`, rows: []};
      },
    },
  });
  return {readiness, state};
}

test('Positive: when control_plane_publications-p1 times out while nodes-p1 succeeds, all 3 committed-nodes callers succeed while dual-table serve eligibility stays fail-closed UNAVAILABLE', async () => {
  const {readiness, state} = createReadinessHarness({
    nodesFail: false,
    publicationsFail: true,
  });
  try {
    const replicaRows = [
      makeVoterServiceRow(`${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER),
      makeVoterServiceRow(`${PARTITION_ID}-r2`, 'n2', RAFT_ROLE.FOLLOWER),
      makeVoterServiceRow(`${PARTITION_ID}-r3`, 'n3', RAFT_ROLE.FOLLOWER),
    ];

    // 1. readCommittedNodeFloor succeeds without touching control_plane_publications.
    const floor = await readCommittedNodeFloor(
      {
        controlPlaneReadinessService: readiness,
        resolveTimeoutCheckNowMs: () => state.nowMs,
      },
      replicaRows,
    );
    assert.equal(floor.state, SERVE_ELIGIBILITY_STATE.READY);
    assert.equal(floor.nodeSemanticsById.get('n3')?.readyNow, true);

    // 2. evaluatePlacementLearnerRetirement -> currentNode resolves voterScope cleanly.
    const removeOp = {
      operationId: `pl-${PARTITION_ID}-1-0`,
      type: OperationType.REMOVE,
      partitionId: PARTITION_ID,
      replicaId: `${PARTITION_ID}-r3`,
      targetNodeId: 'n3',
      workflowStep: WORKFLOW_STEP.PENDING,
      stepsHistory: [{
        step: WORKFLOW_STEP.PENDING,
        timestamp: NOW_MS,
        [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
          transitionKind: PLACEMENT_TRANSITION_KIND.PLACEMENT,
          voterRetirement: {nodeBootIncarnation: 3, replicaCreatedAt: REPLICA_CREATED_AT},
        },
      }],
    };
    const criticalRows = [...replicaRows];
    criticalRows.authoritativeReadAvailable = true;
    const learnerEval = await evaluatePlacementLearnerRetirement(
      {
        controlPlaneReadinessService: readiness,
        getCriticalReplicaRowsForSafety: async () => criticalRows,
      },
      removeOp,
      'replica-handler',
    );
    assert.equal(learnerEval.state, LEARNER_RETIREMENT_OUTCOME.NOT_APPLICABLE);
    assert.deepEqual(learnerEval.voterScope, {
      nodeBootIncarnation: 3,
      replicaCreatedAt: REPLICA_CREATED_AT,
    });

    // 3. createPartitionOperationViaPlacementAdmission -> readPartitionVoterRemovalScope succeeds.
    let capturedStatement = null;
    class CoordinatorStub {}
    applyRebalanceCoordinatorOperationCreationSupportMethods(CoordinatorStub);
    const coordinator = new CoordinatorStub();
    Object.assign(coordinator, {
      nodeId: 'n1',
      controlPlaneReadinessService: readiness,
      workflowOwner: {
        getCriticalReplicaRowsForSafety: async () => criticalRows,
      },
      resolveFormationLatchEpochForPlacement: () => null,
      resolveAdaptiveCopyLimitsForMove: async () => ({kSrc: 1, kTgt: 1}),
      commitSingleCreatedPlacementOperation: async (_ctx, _id, _key, opts) => {
        await opts.prepareFreshPlacement();
        capturedStatement = opts.buildFreshStatement();
        return {operationId: `pl-${PARTITION_ID}-2-0`, partitionId: PARTITION_ID};
      },
    });
    const removeMove = {
      type: OperationType.REMOVE,
      nodeId: 'n3',
      replicaId: `${PARTITION_ID}-r3`,
    };
    await coordinator.createPartitionOperationViaPlacementAdmission({
      partitionId: PARTITION_ID,
      normalizedMoveType: OperationType.REMOVE,
      move: removeMove,
      requestedMove: removeMove,
      sourceNodeId: 'n1',
    });
    assert.deepEqual(capturedStatement?.moves?.[0]?.voterRetirement, {
      nodeBootIncarnation: 3,
      replicaCreatedAt: REPLICA_CREATED_AT,
    });

    // None of the 3 committed-nodes callers should have queried control_plane_publications.
    assert.equal(
      state.tableReads.includes(TABLES.CONTROL_PLANE_PUBLICATIONS),
      false,
      'committed-nodes-only callers must never depend on control_plane_publications',
    );

    // Dual-table serve eligibility MUST STILL fail closed UNAVAILABLE when publications fail.
    await readiness.readServeEligibility();
    const serveAnswer = readiness.answerServeEligibility('n1');
    assert.equal(serveAnswer.state, SERVE_ELIGIBILITY_STATE.UNAVAILABLE);
    assert.equal(serveAnswer.reason, SERVE_ELIGIBILITY_UNAVAILABLE_REASON.READ_FAILED);
    // And answerCommittedNodes() remains READY with authoritative nodes rows.
    const committedNodes = readiness.answerCommittedNodes();
    assert.equal(committedNodes.state, SERVE_ELIGIBILITY_STATE.READY);
    assert.equal(committedNodes.nodeRows.length, 3);
  } finally {
    readiness.shutdown();
  }
});

test('Negative controls: nodes-p1 failure, node revocation supersession, publication isolation, and shutdown all enforce fail-closed contracts', async () => {
  // (a) nodes-p1 fails even when control_plane_publications succeeds -> UNAVAILABLE
  {
    const {readiness, state} = createReadinessHarness({
      nodesFail: true,
      publicationsFail: false,
    });
    try {
      const floor = await readCommittedNodeFloor(
        {
          controlPlaneReadinessService: readiness,
          resolveTimeoutCheckNowMs: () => state.nowMs,
        },
        [makeVoterServiceRow(`${PARTITION_ID}-r1`, 'n1', RAFT_ROLE.LEADER)],
      );
      assert.equal(floor.state, SERVE_ELIGIBILITY_STATE.UNAVAILABLE);
      assert.equal(floor.reason, 'committed_node_read_unavailable');
      assert.equal(readiness.answerCommittedNodes().state, SERVE_ELIGIBILITY_STATE.UNAVAILABLE);
      assert.equal(
        readiness.answerCommittedNodes().reason,
        SERVE_ELIGIBILITY_UNAVAILABLE_REASON.READ_FAILED,
      );
    } finally {
      readiness.shutdown();
    }
  }

  // (b) Node revocation supersedes committedNodes; publication change does NOT supersede it;
  //     shutdown surfaces OWNER_STOPPED.
  {
    const state = {
      nowMs: NOW_MS,
      nodes: [makeNodeRow('n1'), makeNodeRow('n2')],
      publications: [makePublicationRow(10, ['n1', 'n2'])],
    };
    const owner = new ServeEligibilityOwner({
      readCommittedRows: async (tableName) => {
        if (tableName === TABLES.NODES) {
          return {success: true, rows: state.nodes.map((r) => ({...r}))};
        }
        return {success: true, rows: state.publications.map((r) => ({...r}))};
      },
      now: () => state.nowMs,
      readTimeoutMs: 1500,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle),
      isNodeLoadReady: () => true,
    });
    try {
      await owner.readServeEligibility();
      assert.equal(owner.answer('n1').state, SERVE_ELIGIBILITY_STATE.READY);
      assert.equal(owner.answerCommittedNodes().state, SERVE_ELIGIBILITY_STATE.READY);

      // Publication change supersedes serve-eligibility answer('n1'), NOT answerCommittedNodes().
      owner.noteSourceChange(TABLES.CONTROL_PLANE_PUBLICATIONS, 'UPDATE', makePublicationRow(11, ['n1', 'n2']));
      assert.equal(owner.answer('n1').state, SERVE_ELIGIBILITY_STATE.UNAVAILABLE);
      assert.equal(owner.answer('n1').reason, SERVE_ELIGIBILITY_UNAVAILABLE_REASON.STALE);
      assert.equal(owner.answerCommittedNodes().state, SERVE_ELIGIBILITY_STATE.READY);

      // Node revocation MUST supersede answerCommittedNodes() immediately (fail-closed).
      owner.noteSourceChange(TABLES.NODES, 'UPDATE', makeNodeRow('n2', {
        [COLUMN.STATUS]: NODE_STATE.STOPPED,
        [COLUMN.CONNECTION_STATE]: STATE.DISCONNECTED,
        [COLUMN.READY_LEASE_EXPIRES_AT]: null,
      }));
      assert.equal(owner.answerCommittedNodes().state, SERVE_ELIGIBILITY_STATE.UNAVAILABLE);
      assert.equal(owner.answerCommittedNodes().reason, SERVE_ELIGIBILITY_UNAVAILABLE_REASON.STALE);

      // Fresh readCommittedNodes() restores READY with the revoked node row.
      state.nodes = [
        makeNodeRow('n1'),
        makeNodeRow('n2', {
          [COLUMN.STATUS]: NODE_STATE.STOPPED,
          [COLUMN.CONNECTION_STATE]: STATE.DISCONNECTED,
          [COLUMN.READY_LEASE_EXPIRES_AT]: null,
        }),
      ];
      await owner.readCommittedNodes();
      const refreshed = owner.answerCommittedNodes();
      assert.equal(refreshed.state, SERVE_ELIGIBILITY_STATE.READY);
      const n2 = refreshed.nodeRows.find((r) => r[COLUMN.NODE_ID] === 'n2');
      assert.equal(n2[COLUMN.STATUS], NODE_STATE.STOPPED);

      // Shutdown fails closed with OWNER_STOPPED.
      owner.shutdown();
      const stopped = owner.answerCommittedNodes();
      assert.equal(stopped.state, SERVE_ELIGIBILITY_STATE.UNAVAILABLE);
      assert.equal(stopped.reason, SERVE_ELIGIBILITY_UNAVAILABLE_REASON.OWNER_STOPPED);
    } finally {
      owner.shutdown();
    }
  }

  // (c) When control_plane_publications is unavailable (owner.record === null), advancing
  //     past ready_lease_expires_at fires the committed-nodes lease timer OR fails closed
  //     on a failed follow-up readCommittedNodes() as UNAVAILABLE(STALE), and recovers to
  //     READY once nodes-p1 returns a renewed lease.
  {
    const state = {
      nowMs: NOW_MS,
      nodesFail: false,
      nodes: [makeNodeRow('n1', {[COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + 1000})],
      timers: [],
    };
    const owner = new ServeEligibilityOwner({
      readCommittedRows: async (tableName) => {
        if (tableName === TABLES.NODES) {
          if (state.nodesFail) {
            return {success: false, error: 'ROUTER_MESSAGE_TIMEOUT', rows: []};
          }
          return {success: true, rows: state.nodes.map((r) => ({...r}))};
        }
        return {success: false, error: 'ROUTER_MESSAGE_TIMEOUT', rows: []};
      },
      now: () => state.nowMs,
      readTimeoutMs: 1500,
      setTimeout: (fn, delayMs) => {
        const handle = {fn, delayMs, cleared: false};
        state.timers.push(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        if (handle) handle.cleared = true;
      },
      isNodeLoadReady: () => true,
    });
    try {
      await owner.readCommittedNodes();
      assert.equal(owner.record, null, 'publications were never read');
      assert.equal(owner.answerCommittedNodes().state, SERVE_ELIGIBILITY_STATE.READY);

      // 1. Lease timer armed for committedNodes when owner.record === null fires at expiry.
      const leaseTimers = state.timers.filter((t) => !t.cleared && t.delayMs === 1000);
      assert.equal(leaseTimers.length, 1, 'committedNodes lease expiry timer must be armed');
      state.nowMs = NOW_MS + 1000;
      leaseTimers[0].fn();
      const staleAfterTimer = owner.answerCommittedNodes();
      assert.equal(staleAfterTimer.state, SERVE_ELIGIBILITY_STATE.UNAVAILABLE);
      assert.equal(staleAfterTimer.reason, SERVE_ELIGIBILITY_UNAVAILABLE_REASON.STALE);

      // Renew lease and recover to READY.
      state.nodes = [makeNodeRow('n1', {[COLUMN.READY_LEASE_EXPIRES_AT]: state.nowMs + 1000})];
      await owner.readCommittedNodes();
      assert.equal(owner.answerCommittedNodes().state, SERVE_ELIGIBILITY_STATE.READY);

      // 2. Even without timer firing, advancing past lease expiry + failed follow-up
      //    readCommittedNodes() MUST mark committedNodes STALE (never stay READY indefinitely).
      state.nowMs += 2000;
      state.nodesFail = true;
      await owner.readCommittedNodes();
      const staleAfterFailedRead = owner.answerCommittedNodes();
      assert.equal(staleAfterFailedRead.state, SERVE_ELIGIBILITY_STATE.UNAVAILABLE);
      assert.equal(staleAfterFailedRead.reason, SERVE_ELIGIBILITY_UNAVAILABLE_REASON.STALE);

      // 3. Once nodes-p1 recovers with a renewed lease, answerCommittedNodes returns READY.
      state.nodesFail = false;
      state.nodes = [makeNodeRow('n1', {[COLUMN.READY_LEASE_EXPIRES_AT]: state.nowMs + 5000})];
      await owner.readCommittedNodes();
      assert.equal(owner.answerCommittedNodes().state, SERVE_ELIGIBILITY_STATE.READY);
    } finally {
      owner.shutdown();
    }
  }
});

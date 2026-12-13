import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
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
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {assignReplicaHandlerCommittedMembershipMethods} from
  '../../src/node/replica-handler-committed-membership-methods.js';
import {assignReplicaHandlerMembershipMethods} from
  '../../src/node/replica-handler-membership-methods.js';
import {ReplicaState, ReplicaStateMachine} from
  '../../src/node/replica-state-machine.js';
import {PartitionService} from '../../src/partition/partition-service-assembly.js';
import {MessageGroupService} from
  '../../src/message-group/message-group-service.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
  COMMITTED_MEMBERSHIP_REFUSAL,
} from '../../src/raft/raft-committed-membership-constants.js';
import {
  durableRecordBootstrap,
  genesisStamp,
} from '../../src/raft/raft-committed-membership-stamp.js';
import {
  decideTypedConfChangeOperation,
} from '../../src/raft/raft-rs-conf-change-admission.js';
import {
  RAFT_MEMBERSHIP_CHANGE_REFUSAL,
  RAFT_MEMBERSHIP_OPERATION,
  RAFT_OPERATION_OUTCOME,
} from '../../src/raft/raft-operation-port-constants.js';
import {COMMITTED_REPLICA_ROLE} from
  '../../src/raft/raft-rs-committed-membership-read.js';
import {raftRsConfStateKey} from '../../src/raft/raft-rs-conf-state-key.js';
import {deriveRaftRsPeerId} from '../../src/raft/raft-rs-peer-identity.js';
import {
  buildFailedCreateCleanupToken,
} from '../../src/rebalancer/failed-create-cleanup-token.js';
import {
  reconcileGrowthPromoteDispatchResponse,
} from '../../src/rebalancer/operation-workflow-growth-promote.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {OperationType} from '../../src/rebalancer/replica-operation-progress.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {decodeReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-row-methods.js';
import {
  PLACEMENT_FORMATION_STATE,
  PLACEMENT_MOVE_TYPE,
  PLACEMENT_TRIGGER,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  createReplicaPlacementOwner,
} from '../../src/rebalancer/replica-placement-owner.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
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
  createPlacementOwnerSqlLedgerHarness,
} from './helpers/placement-owner-ledger-test-harness.js';
import {
  createTestCoordinator,
  withAuthoritativeReadDefaults,
} from './test-helpers.js';

const NOW_MS = 2_000_000;
const LEASE_MS = 60_000;
const DEBUG_PARTITION_ID = 'debug_sessions-p1';
const INDICES_PARTITION_ID = 'indices-p1';
const REMOVE_PRECONDITION =
  ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION;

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

function nodeRow(nodeId, hostId, overrides = {}) {
  return {
    [COLUMN.NODE_ID]: nodeId,
    [COLUMN.STATUS]: NODE_STATE.ACTIVE,
    [COLUMN.CONNECTION_STATE]: STATE.READY,
    [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + LEASE_MS,
    [COLUMN.BOOT_INCARNATION]: 1,
    [COLUMN.HOST_ID]: hostId,
    ...overrides,
  };
}

function makePartitionRow(partitionId, leaderNodeId = 'n1', replicaCount = 3) {
  return {
    [COLUMN.PARTITION_ID]: partitionId,
    [COLUMN.TABLE_ID]: partitionId.replace(/-p\d+$/u, ''),
    [COLUMN.TABLE_NAME]: partitionId.replace(/-p\d+$/u, ''),
    [COLUMN.LEADER_NODE_ID]: leaderNodeId,
    replica_count: replicaCount,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
  };
}

function makeServiceRow(partitionId, replicaId, nodeId, overrides = {}) {
  return createLifecycleServiceRow({
    serviceId: replicaId,
    replicaId,
    partitionId,
    nodeId,
    status: SERVICE_STATUS.ACTIVE,
    raftRole: RAFT_ROLE.FOLLOWER,
    createdAt: NOW_MS - 1_000,
    stateEnteredAt: NOW_MS - 500,
    ...overrides,
  });
}

function createSimpleCache(partitions, services) {
  const state = {
    [TABLES.PARTITIONS]: [...partitions],
    [TABLES.SERVICES]: [...services],
    [TABLES.TABLES]: [],
  };
  return {
    state,
    getAll: (tableName) => [...(state[tableName] || [])],
    get: (tableName, id) => {
      if (tableName === TABLES.PARTITIONS) {
        return state[TABLES.PARTITIONS].find(
          (row) => row[COLUMN.PARTITION_ID] === id,
        ) || null;
      }
      if (tableName === TABLES.SERVICES) {
        return state[TABLES.SERVICES].find(
          (row) => row[COLUMN.SERVICE_ID] === id || row[COLUMN.REPLICA_ID] === id,
        ) || null;
      }
      return null;
    },
    onCacheApplyChange: () => {},
    offCacheApplyChange: () => {},
    subscribe: () => () => {},
  };
}

function buildCommittedMembershipStamp({
  voterEntries,
  learnerEntries = [],
  votersOutgoingEntries = [],
  leaderReplicaId,
  appliedIndex = 5,
}) {
  const identities = {};
  const nodeIds = {};
  const register = ([replicaId, nodeId]) => {
    const peerId = String(deriveRaftRsPeerId(replicaId));
    identities[peerId] = replicaId;
    nodeIds[peerId] = nodeId;
    return peerId;
  };
  const voters = voterEntries.map(register);
  const learners = learnerEntries.map(register);
  const votersOutgoing = votersOutgoingEntries.map(register);
  const confState = {
    voters,
    votersOutgoing,
    learners,
    learnersNext: [],
  };
  return Object.freeze({
    kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED,
    ...confState,
    appliedIndex,
    configurationKey: raftRsConfStateKey(confState),
    membershipGenerationIndex: appliedIndex,
    commitIndex: appliedIndex,
    term: 2,
    leaderId: leaderReplicaId || voterEntries[0][0],
    gateOpen: true,
    identities,
    nodeIds,
  });
}

function createGrowthPlacementHarness({
  partitionId = DEBUG_PARTITION_ID,
  nodes,
  services,
  answerCommittedMembership,
  leaderNodeId = 'n1',
}) {
  const cache = createSimpleCache([makePartitionRow(partitionId, leaderNodeId)], services);
  const ledger = createPlacementOwnerSqlLedgerHarness(cache, {
    nodeId: 'n1',
    nowMs: NOW_MS,
  });
  const nodeAuthority = {
    subscribe: () => () => {},
    scheduleRefresh: () => {},
    answerCommittedNodes: () => ({
      state: 'ready',
      epoch: {publicationEpoch: 7},
      nodeRows: nodes,
      formation: {state: PLACEMENT_FORMATION_STATE.FORMED, latchEpoch: 7},
    }),
  };
  const messageRouter = {
    deliver: async (_target, payload) => {
      if (payload?.[ReplicaOperationField.TYPE] ===
          ReplicaOperationMessageType.READ_COMMITTED_MEMBERSHIP) {
        const answer = await answerCommittedMembership(payload);
        return buildDeliveryEnvelope({acknowledged: true}, {
          status: ReplicaOperationResponseStatus.COMPLETED,
          [ReplicaOperationField.MEMBERSHIP]: answer,
        });
      }
      return buildDeliveryEnvelope({acknowledged: true}, {
        status: ReplicaOperationResponseStatus.ERROR,
        error: 'unexpected_message',
      });
    },
  };
  const workflowOwner = {
    nodeId: 'n1',
    systemTableCache: cache,
    messageRouter,
    getCriticalReplicaRowsForSafety: async () => [],
    isVoterReadyFloorCountableReplica: () => true,
    isOperationReplicaRow: () => false,
    getCriticalMinReplicaCount: () => 2,
    decideFailedCreateTargetCleanup: async () => ({cleanupEligible: false}),
    repository: {
      observeRetainedLedgerLeadershipStart: () => {},
      retireEndedRetainedTenures: () => {},
    },
  };
  const owner = createReplicaPlacementOwner({
    nodeId: 'n1',
    ledgerPartitionService: ledger.service,
    nodeAuthority,
    workflowOwner,
    systemTableCache: cache,
    now: () => NOW_MS,
    logger: ledger.service.logger,
    admitPlacement: ledger.admitPlacement,
    releasePlacementHold: ledger.releasePlacementHold,
  });
  return {cache, ledger, owner};
}

function insertLedgerRow(db, row) {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO replica_operations (${columns.join(', ')}) VALUES ` +
      `(${columns.map(() => '?').join(', ')})`,
  ).run(...columns.map((column) => row[column]));
}

async function waitFor(predicate, label, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(await predicate(), label);
}

// ---------------------------------------------------------------------------
// Bug 1 Producer Witness: Real PartitionService durable learner rejoin &
// MessageGroupService class parity
// ---------------------------------------------------------------------------

test('Bug 1 (producer): durable rejoin of a committed learner preserves ' +
  'RAFT_ROLE.LEARNER, never overwrites SERVICES.raft_role to follower, and ' +
  'transitions cleanly to FOLLOWER on GROWTH_PROMOTE', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-bug1-learner-rejoin-'));
  const transport = createInProcessMockTransport();
  const leaderReplicaId = `${DEBUG_PARTITION_ID}-r1`;
  const learner1Id = `${DEBUG_PARTITION_ID}-r2`;
  const learner2Id = `${DEBUG_PARTITION_ID}-r3`;
  const createdServices = [];
  const roleUpdatesByReplica = new Map();

  const schema = {
    tableName: 'debug_sessions',
    columns: [{name: 'session_id', type: 'TEXT', primaryKey: true}],
  };

  const makePartitionService = (opts) => {
    const nodeDir = path.join(tmpDir, opts.nodeId);
    fs.mkdirSync(nodeDir, {recursive: true});
    const svc = new PartitionService({
      partitionId: DEBUG_PARTITION_ID,
      tableId: 'debug_sessions',
      tableName: 'debug_sessions',
      schema,
      transport,
      dataDir: nodeDir,
      dbPath: path.join(nodeDir, `${opts.replicaId}.db`),
      systemTableCache: opts.systemTableCache ?? null,
      replicaId: opts.replicaId,
      nodeId: opts.nodeId,
      replicaIds: opts.replicaIds,
      bootstrapMembership: opts.bootstrapMembership ?? null,
      isJoiningExistingGroup: opts.isJoiningExistingGroup ?? false,
      deferElection: opts.deferElection ?? false,
      learnerFirstAdmission: opts.learnerFirstAdmission ?? false,
      suppressLifecycleLogs: true,
    });
    const recorded = roleUpdatesByReplica.get(opts.replicaId) || [];
    roleUpdatesByReplica.set(opts.replicaId, recorded);
    svc.queueRoleUpdate = (role) => {
      recorded.push(role);
    };
    createdServices.push(svc);
    return svc;
  };

  try {
    const leader = makePartitionService({
      nodeId: 'n1',
      replicaId: leaderReplicaId,
      replicaIds: [leaderReplicaId],
      bootstrapMembership: genesisStamp([leaderReplicaId], {[leaderReplicaId]: 'n1'}),
      learnerFirstAdmission: true,
    });
    await leader.initialize();
    await waitFor(() => leader.isLeader === true, 'leader elected');

    const stamp1 = await leader.raft.readCommittedMembership({purpose: 'bootstrap'});
    assert.equal(stamp1.kind, COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED);
    const learner1 = makePartitionService({
      nodeId: 'n2',
      replicaId: learner1Id,
      replicaIds: [leaderReplicaId, learner1Id],
      bootstrapMembership: stamp1,
      isJoiningExistingGroup: true,
      learnerFirstAdmission: true,
    });
    await learner1.initialize();
    await leader.admitRaftLearner({replicaIdentity: learner1Id, nodeId: 'n2'});
    await waitFor(async () => {
      const m = await leader.raft.readCommittedMembership({purpose: 'bootstrap'});
      return m.kind === COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED &&
        Object.values(m.identities || {}).includes(learner1Id);
    }, 'learner1 admitted to committed membership');

    const stamp2 = await leader.raft.readCommittedMembership({purpose: 'bootstrap'});
    const learner2 = makePartitionService({
      nodeId: 'n3',
      replicaId: learner2Id,
      replicaIds: [leaderReplicaId, learner1Id, learner2Id],
      bootstrapMembership: stamp2,
      isJoiningExistingGroup: true,
      learnerFirstAdmission: true,
    });
    await learner2.initialize();
    await leader.admitRaftLearner({replicaIdentity: learner2Id, nodeId: 'n3'});
    await waitFor(async () => {
      const m = await leader.raft.readCommittedMembership({purpose: 'bootstrap'});
      return m.kind === COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED &&
        (m.learners || []).length === 2;
    }, 'both learners admitted');
    await waitFor(
      () => learner1.raft.readStatus()?.memberRole === COMMITTED_REPLICA_ROLE.LEARNER,
      'learner1 observes committed LEARNER role in durable state',
    );

    // Shut down learner1 and perform a durable rejoin EVEN IF the caller
    // passes isJoiningExistingGroup: false (e.g., stale SERVICES.raft_role='follower').
    await learner1.shutdown();
    roleUpdatesByReplica.set(learner1Id, []);

    const staleLearnerCache = createSimpleCache(
      [makePartitionRow(DEBUG_PARTITION_ID, 'n1', 3)],
      [
        makeServiceRow(DEBUG_PARTITION_ID, leaderReplicaId, 'n1', {raftRole: RAFT_ROLE.LEADER}),
        // Stale follower projection (makes activeVoterCount === 2, even)
        makeServiceRow(DEBUG_PARTITION_ID, learner1Id, 'n2', {raftRole: RAFT_ROLE.FOLLOWER}),
        makeServiceRow(DEBUG_PARTITION_ID, learner2Id, 'n3', {raftRole: RAFT_ROLE.LEARNER}),
      ],
    );
    staleLearnerCache.filter = (tableName, pred) =>
      staleLearnerCache.getAll(tableName).filter(pred);

    const restoredLearner1 = makePartitionService({
      nodeId: 'n2',
      replicaId: learner1Id,
      replicaIds: [leaderReplicaId, learner1Id, learner2Id],
      bootstrapMembership: durableRecordBootstrap(),
      systemTableCache: staleLearnerCache,
      isJoiningExistingGroup: false,
      deferElection: true,
      learnerFirstAdmission: false,
    });
    await restoredLearner1.initialize();

    assert.equal(
      restoredLearner1.role,
      RAFT_ROLE.LEARNER,
      'durable rejoin of a committed learner must keep RAFT_ROLE.LEARNER',
    );
    assert.equal(
      restoredLearner1.isJoiningExistingGroup,
      true,
      'durable rejoin of a committed learner must enter joining-learner mode',
    );
    const updatesAfterRestore = roleUpdatesByReplica.get(learner1Id);
    assert.ok(
      !updatesAfterRestore.includes(RAFT_ROLE.FOLLOWER),
      `restored learner must never queue FOLLOWER before promotion; got ${JSON.stringify(updatesAfterRestore)}`,
    );

    // reassertDurableRaftRole must queue LEARNER (never FOLLOWER) for a committed learner.
    const updatesForReassert = roleUpdatesByReplica.get(learner1Id);
    updatesForReassert.length = 0;
    assert.equal(restoredLearner1.reassertDurableRaftRole(), true);
    assert.deepEqual(
      updatesForReassert,
      [RAFT_ROLE.LEARNER],
      'reassertDurableRaftRole must publish learner for a committed learner',
    );

    // Firing the learner promotion check timer or becomeFollower() before
    // GROWTH_PROMOTE commits must NEVER self-promote a committed Raft learner.
    await waitFor(
      () => Boolean(restoredLearner1.readLiveRaftLeaderId()),
      'restoredLearner1 discovers live Raft leader',
    );
    updatesForReassert.length = 0;
    await restoredLearner1.checkLearnerPromotion();
    assert.equal(
      restoredLearner1.role,
      RAFT_ROLE.LEARNER,
      'checkLearnerPromotion must never self-promote a committed Raft learner',
    );
    assert.equal(
      restoredLearner1.isJoiningExistingGroup,
      true,
      'checkLearnerPromotion must keep joining-learner mode for a committed Raft learner',
    );
    assert.ok(
      !updatesForReassert.includes(RAFT_ROLE.FOLLOWER),
      'checkLearnerPromotion must never queue FOLLOWER before GROWTH_PROMOTE commits',
    );
    restoredLearner1.becomeFollower();
    assert.equal(
      restoredLearner1.role,
      RAFT_ROLE.LEARNER,
      'becomeFollower must fail closed while committed memberRole is LEARNER',
    );
    assert.equal(
      restoredLearner1.isJoiningExistingGroup,
      true,
      'becomeFollower must preserve joining-learner mode while committed memberRole is LEARNER',
    );
    assert.ok(
      !updatesForReassert.includes(RAFT_ROLE.FOLLOWER),
      'becomeFollower must never queue FOLLOWER while committed memberRole is LEARNER',
    );

    // Promote both learners (1 -> 3) through real ReplicaHandler.handleProposeGrowthPromote.
    class TestHandler {
      constructor() {
        this.nodeId = 'n1';
        this.localServices = new Map([[leader.replicaId, leader]]);
      }
      getTrackedService(id) {
        return this.localServices.get(id) || null;
      }
      buildReplicaOperationResponse(status, extra = {}) {
        return {status, ...extra};
      }
    }
    assignReplicaHandlerMembershipMethods(TestHandler);
    assignReplicaHandlerCommittedMembershipMethods(TestHandler);
    const handler = new TestHandler();

    const prePromoteStamp = await leader.raft.readCommittedMembership({purpose: 'bootstrap'});
    await waitFor(async () => {
      const resp = await handler.handleProposeGrowthPromote({
        [ReplicaOperationField.OPERATION_ID]: 'op-bug1-promote-1-to-3',
        [ReplicaOperationField.PARTITION_ID]: DEBUG_PARTITION_ID,
        [ReplicaOperationField.REPLICA_ID]: learner1Id,
        [ReplicaOperationField.SOURCE_REPLICA_ID]: learner2Id,
        [ReplicaOperationField.PROMOTE_REPLICA_IDS]: [learner1Id, learner2Id],
        [ReplicaOperationField.EXPECTED_BASE_CONFIG]: prePromoteStamp.configurationKey,
      });
      return resp.committedVotersReached === true;
    }, '1->3 GROWTH_PROMOTE commits after learner durable rejoin');

    await waitFor(
      () => restoredLearner1.role === RAFT_ROLE.FOLLOWER,
      'restored learner transitions from LEARNER to FOLLOWER once promoted in Raft',
    );
  } finally {
    await Promise.allSettled(createdServices.map((svc) => svc.shutdown?.()));
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('Bug 1 (class parity): MessageGroupService.completeJoinConvergence keeps ' +
  'RAFT_ROLE.LEARNER when committed memberRole is LEARNER', () => {
  const queuedRoles = [];
  const fakeService = {
    role: RAFT_ROLE.LEARNER,
    isJoiningExistingGroup: true,
    joinConvergenceTimer: null,
    joinConvergenceActive: true,
    raft: {
      readStatus: () => ({memberRole: COMMITTED_REPLICA_ROLE.LEARNER}),
    },
    queueRoleUpdate: (role) => queuedRoles.push(role),
    startElection: () => {},
    emit: () => {},
    logger: {info: () => {}, warn: () => {}, debug: () => {}},
    groupId: 'mg-1',
    replicaId: 'mg-1-r2',
  };
  MessageGroupService.prototype.completeJoinConvergence.call(fakeService);
  assert.equal(
    fakeService.role,
    RAFT_ROLE.LEARNER,
    'MessageGroupService must not overwrite role to FOLLOWER while committed memberRole is LEARNER',
  );
  assert.ok(
    !queuedRoles.includes(RAFT_ROLE.FOLLOWER),
    'MessageGroupService must not queue FOLLOWER for a committed learner',
  );
});

// ---------------------------------------------------------------------------
// Bug 1 Growth-Promote Discriminating Controls (Cases 1 through 8)
// ---------------------------------------------------------------------------

test('Bug 1 controls (1)-(7): GROWTH_PROMOTE resolves committed membership, ' +
  'binds expectedBaseConfig, handles stale projection, unavailable voter, ' +
  'already-completed promotion, changed config, and joint consensus', async () => {
  const threeNodes = [nodeRow('n1', 'h1'), nodeRow('n2', 'h2'), nodeRow('n3', 'h3')];
  const fourNodes = [...threeNodes, nodeRow('n4', 'h4')];

  // (1) Valid 1 -> 3 growth control with bound expectedBaseConfig
  {
    const stamp1 = buildCommittedMembershipStamp({
      voterEntries: [[`${DEBUG_PARTITION_ID}-r1`, 'n1']],
      learnerEntries: [
        [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
        [`${DEBUG_PARTITION_ID}-r3`, 'n3'],
      ],
    });
    const {ledger, owner} = createGrowthPlacementHarness({
      nodes: threeNodes,
      services: [
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r1`, 'n1',
          {raftRole: RAFT_ROLE.LEADER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r2`, 'n2',
          {raftRole: RAFT_ROLE.LEARNER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r3`, 'n3',
          {raftRole: RAFT_ROLE.LEARNER}),
      ],
      answerCommittedMembership: () => stamp1,
    });
    try {
      owner.setLeader(true);
      await owner.awaitCurrentWorkIdle();
      const rows = ledger.db.prepare('SELECT * FROM replica_operations').all();
      assert.equal(rows.length, 1);
      const op = decodeReplicaOperationRow(rows[0]);
      assert.equal(op.type, PLACEMENT_MOVE_TYPE.GROWTH_PROMOTE);
      assert.deepEqual(
        op[ReplicaOperationField.PROMOTE_REPLICA_IDS],
        [`${DEBUG_PARTITION_ID}-r2`, `${DEBUG_PARTITION_ID}-r3`],
      );
      assert.equal(
        op[ReplicaOperationField.EXPECTED_BASE_CONFIG],
        stamp1.configurationKey,
        '(1) 1->3 GROWTH_PROMOTE must bind expectedBaseConfig',
      );
    } finally {
      owner.setLeader(false);
      await owner.awaitCurrentWorkIdle();
      ledger.db.close();
    }
  }

  // (2) Valid 2 -> 3 growth control with bound expectedBaseConfig
  {
    const stamp2 = buildCommittedMembershipStamp({
      voterEntries: [
        [`${DEBUG_PARTITION_ID}-r1`, 'n1'],
        [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
      ],
      learnerEntries: [[`${DEBUG_PARTITION_ID}-r3`, 'n3']],
    });
    const {ledger, owner} = createGrowthPlacementHarness({
      nodes: threeNodes,
      services: [
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r1`, 'n1',
          {raftRole: RAFT_ROLE.LEADER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r2`, 'n2',
          {raftRole: RAFT_ROLE.FOLLOWER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r3`, 'n3',
          {raftRole: RAFT_ROLE.LEARNER}),
      ],
      answerCommittedMembership: () => stamp2,
    });
    try {
      owner.setLeader(true);
      await owner.awaitCurrentWorkIdle();
      const rows = ledger.db.prepare('SELECT * FROM replica_operations').all();
      assert.equal(rows.length, 1);
      const op = decodeReplicaOperationRow(rows[0]);
      assert.equal(op.type, PLACEMENT_MOVE_TYPE.GROWTH_PROMOTE);
      assert.deepEqual(
        op[ReplicaOperationField.PROMOTE_REPLICA_IDS],
        [`${DEBUG_PARTITION_ID}-r3`],
      );
      assert.equal(
        op[ReplicaOperationField.EXPECTED_BASE_CONFIG],
        stamp2.configurationKey,
        '(2) 2->3 GROWTH_PROMOTE must bind expectedBaseConfig',
      );
    } finally {
      owner.setLeader(false);
      await owner.awaitCurrentWorkIdle();
      ledger.db.close();
    }
  }

  // (3) Stale operational projection: SERVICES.raft_role='follower' on committed learner r2
  //     Planner reads committed membership (1 voter + 2 learners) -> emits 2-learner cohort!
  {
    const stampStale = buildCommittedMembershipStamp({
      voterEntries: [[`${DEBUG_PARTITION_ID}-r1`, 'n1']],
      learnerEntries: [
        [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
        [`${DEBUG_PARTITION_ID}-r3`, 'n3'],
      ],
    });
    const {ledger, owner} = createGrowthPlacementHarness({
      nodes: threeNodes,
      services: [
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r1`, 'n1',
          {raftRole: RAFT_ROLE.LEADER}),
        // STALE projection: r2 is actually a committed LEARNER in Raft, but SERVICES says follower
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r2`, 'n2',
          {raftRole: RAFT_ROLE.FOLLOWER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r3`, 'n3',
          {raftRole: RAFT_ROLE.LEARNER}),
      ],
      answerCommittedMembership: () => stampStale,
    });
    try {
      owner.setLeader(true);
      await owner.awaitCurrentWorkIdle();
      const rows = ledger.db.prepare('SELECT * FROM replica_operations').all();
      assert.equal(rows.length, 1);
      const op = decodeReplicaOperationRow(rows[0]);
      assert.equal(op.type, PLACEMENT_MOVE_TYPE.GROWTH_PROMOTE);
      assert.deepEqual(
        op[ReplicaOperationField.PROMOTE_REPLICA_IDS],
        [`${DEBUG_PARTITION_ID}-r2`, `${DEBUG_PARTITION_ID}-r3`],
        '(3) stale follower projection on committed learner must emit 2-learner [r2, r3], never 1-learner [r3]',
      );
      assert.equal(
        op[ReplicaOperationField.EXPECTED_BASE_CONFIG],
        stampStale.configurationKey,
      );
    } finally {
      owner.setLeader(false);
      await owner.awaitCurrentWorkIdle();
      ledger.db.close();
    }
  }

  // (4) Unavailable existing committed voter: committed Raft already has 3 voters
  //     while n3 is unavailable/excluded from eligibility -> emits 0 GROWTH_PROMOTE ops
  {
    const stampThreeCommitted = buildCommittedMembershipStamp({
      voterEntries: [
        [`${DEBUG_PARTITION_ID}-r1`, 'n1'],
        [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
        [`${DEBUG_PARTITION_ID}-r3`, 'n3'],
      ],
      learnerEntries: [[`${DEBUG_PARTITION_ID}-r4`, 'n4']],
    });
    const {ledger, owner} = createGrowthPlacementHarness({
      nodes: [
        nodeRow('n1', 'h1'),
        nodeRow('n2', 'h2'),
        nodeRow('n3', 'h3', {status: NODE_STATE.FAILED}),
        nodeRow('n4', 'h4'),
      ],
      services: [
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r1`, 'n1',
          {raftRole: RAFT_ROLE.LEADER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r2`, 'n2',
          {raftRole: RAFT_ROLE.FOLLOWER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r4`, 'n4',
          {raftRole: RAFT_ROLE.LEARNER}),
      ],
      answerCommittedMembership: () => stampThreeCommitted,
    });
    try {
      owner.setLeader(true);
      await owner.awaitCurrentWorkIdle();
      const rows = ledger.db.prepare('SELECT * FROM replica_operations').all();
      assert.equal(
        rows.length,
        0,
        '(4) committed 3 voters with 1 unavailable must emit 0 GROWTH_PROMOTE ops',
      );
    } finally {
      owner.setLeader(false);
      await owner.awaitCurrentWorkIdle();
      ledger.db.close();
    }
  }

  // (5) Already-completed promotion: committed Raft already has 3 voters while
  //     SERVICES still lags at learner -> emits 0 redundant ops
  {
    const stampAlreadyPromoted = buildCommittedMembershipStamp({
      voterEntries: [
        [`${DEBUG_PARTITION_ID}-r1`, 'n1'],
        [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
        [`${DEBUG_PARTITION_ID}-r3`, 'n3'],
      ],
      learnerEntries: [],
    });
    const {ledger, owner} = createGrowthPlacementHarness({
      nodes: threeNodes,
      services: [
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r1`, 'n1',
          {raftRole: RAFT_ROLE.LEADER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r2`, 'n2',
          {raftRole: RAFT_ROLE.LEARNER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r3`, 'n3',
          {raftRole: RAFT_ROLE.LEARNER}),
      ],
      answerCommittedMembership: () => stampAlreadyPromoted,
    });
    try {
      owner.setLeader(true);
      await owner.awaitCurrentWorkIdle();
      const rows = ledger.db.prepare('SELECT * FROM replica_operations').all();
      assert.equal(
        rows.length,
        0,
        '(5) already-promoted committed voters with lagging SERVICES must emit 0 ops',
      );
    } finally {
      owner.setLeader(false);
      await owner.awaitCurrentWorkIdle();
      ledger.db.close();
    }
  }

  // (6) Changed configuration: K1-bound op fails BASE_CONFIGURATION_CHANGED (non-retryable),
  //     and the next placement pass replans cleanly on K2
  {
    const stampK1 = buildCommittedMembershipStamp({
      voterEntries: [[`${DEBUG_PARTITION_ID}-r1`, 'n1']],
      learnerEntries: [
        [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
        [`${DEBUG_PARTITION_ID}-r3`, 'n3'],
      ],
      appliedIndex: 5,
    });
    const stampK2 = buildCommittedMembershipStamp({
      voterEntries: [[`${DEBUG_PARTITION_ID}-r1`, 'n1']],
      learnerEntries: [
        [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
        [`${DEBUG_PARTITION_ID}-r4`, 'n4'],
      ],
      appliedIndex: 6,
    });
    assert.notEqual(stampK1.configurationKey, stampK2.configurationKey);

    let currentStamp = stampK1;
    const {cache, ledger, owner} = createGrowthPlacementHarness({
      nodes: fourNodes,
      services: [
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r1`, 'n1',
          {raftRole: RAFT_ROLE.LEADER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r2`, 'n2',
          {raftRole: RAFT_ROLE.LEARNER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r3`, 'n3',
          {raftRole: RAFT_ROLE.LEARNER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r4`, 'n4',
          {raftRole: RAFT_ROLE.LEARNER}),
      ],
      answerCommittedMembership: () => currentStamp,
    });
    try {
      owner.setLeader(true);
      await owner.awaitCurrentWorkIdle();
      let rows = ledger.db.prepare('SELECT * FROM replica_operations ORDER BY operation_id').all();
      assert.equal(rows.length, 1);
      const op1 = decodeReplicaOperationRow(rows[0]);
      assert.equal(op1[ReplicaOperationField.EXPECTED_BASE_CONFIG], stampK1.configurationKey);

      // Leader advances to K2 and refuses the K1-bound op with BASE_CONFIGURATION_CHANGED.
      const coordinator = createTestCoordinator({nodeId: 'n1', systemTableCache: cache});
      let failedReason = null;
      coordinator.workflowOwner.failOperation = async (op, reason) => {
        failedReason = reason;
        op.workflowStep = WORKFLOW_STEP.FAILED;
        op.status = ReplicaStatus.FAILED;
        op.completedAt = NOW_MS + 10;
        ledger.db.prepare(
          'UPDATE replica_operations SET workflow_step = ?, status = ?, error_message = ?, ' +
            'completed_at = ? WHERE operation_id = ?',
        ).run(WORKFLOW_STEP.FAILED, ReplicaStatus.FAILED, reason, NOW_MS + 10, op.operationId);
      };
      try {
        const dispatchOutcome = await reconcileGrowthPromoteDispatchResponse(
          coordinator.workflowOwner,
          op1,
          {
            status: ReplicaOperationResponseStatus.INITIATED,
            committedVotersReached: false,
            [ReplicaOperationField.PROPOSAL]: {
              outcome: RAFT_OPERATION_OUTCOME.CORE_REFUSED,
              reason: RAFT_MEMBERSHIP_CHANGE_REFUSAL.BASE_CONFIGURATION_CHANGED,
              retryable: false,
            },
          },
        );
        assert.equal(
          failedReason,
          RAFT_MEMBERSHIP_CHANGE_REFUSAL.BASE_CONFIGURATION_CHANGED,
          '(6) BASE_CONFIGURATION_CHANGED must fail the stale K1-bound op so placement can replan',
        );
        assert.equal(dispatchOutcome.success, false);
      } finally {
        await coordinator.shutdown();
      }

      // Next pass reads K2 and replans cleanly on K2 with [r2, r4].
      currentStamp = stampK2;
      owner.notify(PLACEMENT_TRIGGER.LEDGER_COMMIT);
      await owner.awaitCurrentWorkIdle();
      rows = ledger.db.prepare('SELECT * FROM replica_operations ORDER BY operation_id').all();
      assert.equal(rows.length, 2, '(6) next pass must admit replanned K2 GROWTH_PROMOTE');
      const op2 = decodeReplicaOperationRow(rows[1]);
      assert.equal(op2[ReplicaOperationField.EXPECTED_BASE_CONFIG], stampK2.configurationKey);
      assert.deepEqual(
        op2[ReplicaOperationField.PROMOTE_REPLICA_IDS],
        [`${DEBUG_PARTITION_ID}-r2`, `${DEBUG_PARTITION_ID}-r4`],
      );
    } finally {
      owner.setLeader(false);
      await owner.awaitCurrentWorkIdle();
      ledger.db.close();
    }
  }

  // (7) Joint consensus in progress (votersOutgoing.length > 0 / JOINT_CONFIGURATION refusal)
  //     -> defers cleanly, 0 ops emitted
  for (const jointAnswer of [
    buildCommittedMembershipStamp({
      voterEntries: [[`${DEBUG_PARTITION_ID}-r1`, 'n1']],
      votersOutgoingEntries: [[`${DEBUG_PARTITION_ID}-r0`, 'n0']],
      learnerEntries: [
        [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
        [`${DEBUG_PARTITION_ID}-r3`, 'n3'],
      ],
    }),
    {
      kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.REFUSED,
      reason: COMMITTED_MEMBERSHIP_REFUSAL.JOINT_CONFIGURATION,
    },
  ]) {
    const {ledger, owner} = createGrowthPlacementHarness({
      nodes: threeNodes,
      services: [
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r1`, 'n1',
          {raftRole: RAFT_ROLE.LEADER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r2`, 'n2',
          {raftRole: RAFT_ROLE.LEARNER}),
        makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r3`, 'n3',
          {raftRole: RAFT_ROLE.LEARNER}),
      ],
      answerCommittedMembership: () => jointAnswer,
    });
    try {
      owner.setLeader(true);
      await owner.awaitCurrentWorkIdle();
      const rows = ledger.db.prepare('SELECT * FROM replica_operations').all();
      assert.equal(
        rows.length,
        0,
        '(7) joint consensus in progress must defer and emit 0 GROWTH_PROMOTE ops',
      );
    } finally {
      owner.setLeader(false);
      await owner.awaitCurrentWorkIdle();
      ledger.db.close();
    }
  }
});

test('Bug 1 control (8): PROMOTION_WOULD_BE_EVEN parity safety remains strictly ' +
  'refused AND unchanged refused configuration never spins emitting repeated ops', async () => {
  // 8a. Direct core admission witness: 1 voter + 1 learner MUST still be refused PROMOTION_WOULD_BE_EVEN.
  const directParityRefusal = decideTypedConfChangeOperation({
    group: {appliedTerm: 2n, persistedLastIndex: 10n},
    status: {
      id: '101',
      raftState: 2,
      term: '2',
      applied: '10',
      commit: '10',
      pendingConfIndex: '0',
      progress: [{id: '202', state: 'Replicate', matched: '10'}],
    },
    confState: {voters: ['101'], votersOutgoing: [], learners: ['202'], learnersNext: []},
    operation: {
      kind: RAFT_MEMBERSHIP_OPERATION.GROWTH_PROMOTE,
      operationId: 'op-direct-even-check',
      promotePeerIds: ['202'],
    },
    leaderReplicaIdOf: () => 'r1',
  });
  assert.equal(directParityRefusal?.immediate?.outcome, RAFT_OPERATION_OUTCOME.CORE_REFUSED);
  assert.equal(
    directParityRefusal?.immediate?.reason,
    RAFT_MEMBERSHIP_CHANGE_REFUSAL.PROMOTION_WOULD_BE_EVEN,
    '(8a) odd-voter parity safety must stay strictly enforced',
  );
  assert.equal(directParityRefusal?.immediate?.retryable, false);

  const threeNodes = [nodeRow('n1', 'h1'), nodeRow('n2', 'h2'), nodeRow('n3', 'h3')];
  const stamp1 = buildCommittedMembershipStamp({
    voterEntries: [[`${DEBUG_PARTITION_ID}-r1`, 'n1']],
    learnerEntries: [
      [`${DEBUG_PARTITION_ID}-r2`, 'n2'],
      [`${DEBUG_PARTITION_ID}-r3`, 'n3'],
    ],
  });
  const {ledger, owner} = createGrowthPlacementHarness({
    nodes: threeNodes,
    services: [
      makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r1`, 'n1',
        {raftRole: RAFT_ROLE.LEADER}),
      makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r2`, 'n2',
        {raftRole: RAFT_ROLE.LEARNER}),
      makeServiceRow(DEBUG_PARTITION_ID, `${DEBUG_PARTITION_ID}-r3`, 'n3',
        {raftRole: RAFT_ROLE.LEARNER}),
    ],
    answerCommittedMembership: () => stamp1,
  });
  try {
    // Seed a terminal FAILED GROWTH_PROMOTE for the exact same (expectedBaseConfig, promoteReplicaIds)
    // with PROMOTION_WOULD_BE_EVEN: subsequent passes under unchanged evidence must emit 0 new ops.
    insertLedgerRow(ledger.db, buildCanonicalReplicaOperationRow({
      operationId: 'op-prior-even-refusal',
      type: OperationType.GROWTH_PROMOTE,
      partitionId: DEBUG_PARTITION_ID,
      entityType: UNIFIED_SERVICE_TYPE.PARTITION,
      entityId: DEBUG_PARTITION_ID,
      replicaId: `${DEBUG_PARTITION_ID}-r2`,
      sourceReplicaId: `${DEBUG_PARTITION_ID}-r3`,
      sourceNodeId: 'n1',
      targetNodeId: 'n1',
      status: ReplicaStatus.FAILED,
      workflowStep: WORKFLOW_STEP.FAILED,
      createdAt: NOW_MS - 100,
      updatedAt: NOW_MS - 50,
      completedAt: NOW_MS - 50,
      errorMessage: RAFT_MEMBERSHIP_CHANGE_REFUSAL.PROMOTION_WOULD_BE_EVEN,
      stepsHistory: [{
        step: WORKFLOW_STEP.FAILED,
        timestamp: NOW_MS - 50,
        promoteReplicaIds: [`${DEBUG_PARTITION_ID}-r2`, `${DEBUG_PARTITION_ID}-r3`],
        [ReplicaOperationField.EXPECTED_BASE_CONFIG]: stamp1.configurationKey,
      }],
    }, null));

    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    owner.notify(PLACEMENT_TRIGGER.SERVICES_CHANGED);
    await owner.awaitCurrentWorkIdle();
    owner.notify(PLACEMENT_TRIGGER.LEDGER_COMMIT);
    await owner.awaitCurrentWorkIdle();

    const rows = ledger.db.prepare('SELECT * FROM replica_operations').all();
    assert.equal(
      rows.length,
      1,
      '(8) unchanged configuration after PROMOTION_WOULD_BE_EVEN refusal must not spin admitting new ops',
    );
  } finally {
    owner.setLeader(false);
    await owner.awaitCurrentWorkIdle();
    ledger.db.close();
  }
});

// ---------------------------------------------------------------------------
// Bug 2 Witnesses: Orphaned pre-active create row reclaimed safely via exact
// create_attempt_token + created_at CAS; active/live-op rows NEVER reclaimed
// ---------------------------------------------------------------------------

test('Bug 2: orphaned pre-active create row after terminal FAILED ADD is ' +
  'classified as failedCreate, unblocks 1->3 growth, and is reclaimed via exact CAS', async () => {
  const threeNodes = [nodeRow('n1', 'h1'), nodeRow('n2', 'h2'), nodeRow('n3', 'h3')];
  const r1 = `${INDICES_PARTITION_ID}-r1`;
  const rOrphan = `${INDICES_PARTITION_ID}-r-orphan`;
  const r3 = `${INDICES_PARTITION_ID}-r3`;
  const orphanCreatedAt = NOW_MS - 400;
  const orphanAttemptToken = `attempt:${rOrphan}:1`;

  const orphanedPendingRow = createLifecycleServiceRow({
    serviceId: rOrphan,
    replicaId: rOrphan,
    partitionId: INDICES_PARTITION_ID,
    nodeId: 'n2',
    status: ReplicaStatus.PENDING,
    previousState: null,
    raftRole: null,
    cleanupToken: null,
    createAttemptToken: orphanAttemptToken,
    createdAt: orphanCreatedAt,
    stateEnteredAt: NOW_MS - 350,
  });

  const store = createLifecycleStateStore({
    services: [
      makeServiceRow(INDICES_PARTITION_ID, r1, 'n1', {raftRole: RAFT_ROLE.LEADER}),
      orphanedPendingRow,
      makeServiceRow(INDICES_PARTITION_ID, r3, 'n3', {raftRole: RAFT_ROLE.LEARNER}),
    ],
    partitions: [{
      ...createPartitionRow({partitionId: INDICES_PARTITION_ID, nodeId: 'n1'}),
      replica_count: 3,
    }],
  });
  store.cache.onCacheApplyChange = () => {};
  store.cache.offCacheApplyChange = () => {};

  const ledger = createPlacementOwnerSqlLedgerHarness(store.cache, {
    nodeId: 'n1',
    nowMs: NOW_MS,
  });
  insertLedgerRow(ledger.db, buildCanonicalReplicaOperationRow({
    operationId: 'op-failed-add-orphan-1',
    type: OperationType.ADD,
    partitionId: INDICES_PARTITION_ID,
    entityType: UNIFIED_SERVICE_TYPE.PARTITION,
    entityId: INDICES_PARTITION_ID,
    replicaId: rOrphan,
    sourceNodeId: 'n1',
    targetNodeId: 'n2',
    status: ReplicaStatus.FAILED,
    workflowStep: WORKFLOW_STEP.FAILED,
    createdAt: orphanCreatedAt,
    updatedAt: NOW_MS - 200,
    completedAt: NOW_MS - 200,
    stepsHistory: [{step: WORKFLOW_STEP.FAILED, timestamp: NOW_MS - 200}],
    createAdmissionState: CREATE_ADMISSION_STATE.FAILED,
    createAdmissionToken: 'admission:op-failed-add-orphan-1',
    createAdmissionReplicaCreatedAt: orphanCreatedAt,
    createAdmissionAttemptToken: orphanAttemptToken,
    createAdmissionPreviousAttemptToken: null,
    createAdmissionAttemptSeq: 1,
    createAdmissionWorkflowUpdatedAt: orphanCreatedAt,
    createAdmissionOwnerIncarnation: 1,
  }, null));

  const stateMachine = new ReplicaStateMachine({
    nodeId: 'n2',
    systemTableCache: store.cache,
    controlPlaneSystemTableGateway: store.gateway,
    now: () => NOW_MS + 50,
  });
  const handler = new ReplicaHandler({
    nodeId: 'n2',
    dataDir: '/tmp/bug2-orphan-claim',
    systemTableCache: store.cache,
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: store.gateway,
    replicaStateMachine: stateMachine,
    createPartitionService: async () => ({}),
    executorOutcomeEmitter: {emitOutcome: () => {}},
  });
  handler.getReplicaCreateAdmissionOwner = () => ({
    runExclusive: async (_opId, fn) => fn(),
    readOperation: async (opId) =>
      ledger.db.prepare('SELECT * FROM replica_operations WHERE operation_id = ?').get(opId) || null,
  });

  const coordinator = createTestCoordinator({
    nodeId: 'n1',
    replaceWitness: false,
    systemTableCache: store.cache,
    messageRouter: {
      getConnectionState: () => STATE.CONNECTED,
      pingNode: async () => true,
      isOutboundQueueAvailable: () => true,
      deliver: async (_target, payload) => {
        if (payload?.[ReplicaOperationField.TYPE] ===
            ReplicaOperationMessageType.CLAIM_FAILED_CREATE_CLEANUP) {
          const resp = await handler.handleClaimFailedCreateCleanup(payload);
          return buildDeliveryEnvelope({acknowledged: true}, resp);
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
      const result = await store.gateway.readAuthoritativeRows(
        tableName, sql, params, options,
      );
      return withAuthoritativeReadDefaults(tableName, result, options);
    }
    return withAuthoritativeReadDefaults(
      tableName, await baseCoordRead(tableName, sql, params, options), options,
    );
  };

  const nodeAuthority = {
    subscribe: () => () => {},
    scheduleRefresh: () => {},
    answerCommittedNodes: () => ({
      state: 'ready',
      epoch: {publicationEpoch: 3},
      nodeRows: threeNodes,
      formation: {state: PLACEMENT_FORMATION_STATE.FORMED, latchEpoch: 3},
    }),
  };
  const owner = createReplicaPlacementOwner({
    nodeId: 'n1',
    ledgerPartitionService: ledger.service,
    nodeAuthority,
    workflowOwner: coordinator.workflowOwner,
    systemTableCache: store.cache,
    now: () => NOW_MS,
    logger: ledger.service.logger,
    admitPlacement: ledger.admitPlacement,
    releasePlacementHold: ledger.releasePlacementHold,
  });

  try {
    // 1. Orphaned pending row on n2 must NOT block underVoterTargetDeficit from adding a fresh learner on n2.
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    const afterGrowthUnblock = ledger.db.prepare(
      'SELECT * FROM replica_operations WHERE operation_id != ? ORDER BY operation_id',
    ).all('op-failed-add-orphan-1');
    assert.equal(
      afterGrowthUnblock.length,
      1,
      'orphaned pending row must not starve host count and must allow fresh learner ADD on n2',
    );
    assert.equal(afterGrowthUnblock[0].type, OperationType.ADD);
    assert.equal(afterGrowthUnblock[0].target_node_id, 'n2');

    // Mark that fresh ADD completed and simulate settled 3/3 active voters alongside the orphaned pending row.
    const freshLearnerId = afterGrowthUnblock[0].replica_id;
    ledger.db.prepare(
      'UPDATE replica_operations SET workflow_step = ?, status = ?, completed_at = ? ' +
        'WHERE operation_id = ?',
    ).run(
      WORKFLOW_STEP.ACTIVE,
      ReplicaStatus.ACTIVE,
      NOW_MS + 10,
      afterGrowthUnblock[0].operation_id,
    );
    store.durable[TABLES.SERVICES].set(
      freshLearnerId,
      makeServiceRow(INDICES_PARTITION_ID, freshLearnerId, 'n2', {raftRole: RAFT_ROLE.FOLLOWER}),
    );
    store.durable[TABLES.SERVICES].set(
      r3,
      makeServiceRow(INDICES_PARTITION_ID, r3, 'n3', {raftRole: RAFT_ROLE.FOLLOWER}),
    );
    store.projection[TABLES.SERVICES].set(
      freshLearnerId,
      store.durable[TABLES.SERVICES].get(freshLearnerId),
    );
    store.projection[TABLES.SERVICES].set(
      r3,
      store.durable[TABLES.SERVICES].get(r3),
    );

    // 2. Now settled 3/3 voters + orphaned pending row -> FAILED_CREATE_CLEANUP claims via atomic CAS
    //    (pending -> failed + cleanup_token='failed-create:op-failed-add-orphan-1') and admits REMOVE!
    owner.notify(PLACEMENT_TRIGGER.LEDGER_COMMIT);
    await owner.awaitCurrentWorkIdle();

    const removeOps = ledger.db.prepare(
      'SELECT * FROM replica_operations WHERE type = ? ORDER BY operation_id',
    ).all(OperationType.REMOVE);
    assert.equal(
      removeOps.length,
      1,
      'orphaned pending create row must be claimed and scheduled for FAILED_CREATE_CLEANUP REMOVE',
    );
    assert.equal(removeOps[0].replica_id, rOrphan);
    const decodedRemove = decodeReplicaOperationRow(removeOps[0]);
    const precondition = decodedRemove[REMOVE_PRECONDITION];
    assert.equal(precondition.status, ReplicaStatus.FAILED);
    assert.equal(
      precondition.cleanup_token,
      buildFailedCreateCleanupToken('op-failed-add-orphan-1'),
    );
    const claimedRow = store.durable[TABLES.SERVICES].get(rOrphan);
    assert.equal(claimedRow.status, ReplicaState.FAILED);
    assert.equal(claimedRow.previous_state, ReplicaStatus.PENDING);
    assert.equal(
      claimedRow.cleanup_token,
      buildFailedCreateCleanupToken('op-failed-add-orphan-1'),
    );
  } finally {
    owner.setLeader(false);
    await owner.awaitCurrentWorkIdle();
    await coordinator.shutdown();
    ledger.db.close();
  }
});

test('Bug 2 (negative controls): active row, voter row, mismatched token/created_at, ' +
  'and live-op pending row are NEVER reclaimed', async () => {
  const rLive = `${INDICES_PARTITION_ID}-r-live`;
  const rActive = `${INDICES_PARTITION_ID}-r-active`;
  const rMismatch = `${INDICES_PARTITION_ID}-r-mismatch`;
  const createdAt = NOW_MS - 400;

  const livePendingRow = createLifecycleServiceRow({
    serviceId: rLive,
    replicaId: rLive,
    partitionId: INDICES_PARTITION_ID,
    nodeId: 'n2',
    status: ReplicaStatus.PENDING,
    previousState: null,
    raftRole: null,
    cleanupToken: null,
    createAttemptToken: `attempt:${rLive}:1`,
    createdAt,
    stateEnteredAt: NOW_MS - 350,
  });
  const activeRow = createLifecycleServiceRow({
    serviceId: rActive,
    replicaId: rActive,
    partitionId: INDICES_PARTITION_ID,
    nodeId: 'n2',
    status: ReplicaStatus.ACTIVE,
    previousState: ReplicaStatus.SYNCING,
    raftRole: RAFT_ROLE.LEARNER,
    cleanupToken: null,
    createAttemptToken: `attempt:${rActive}:1`,
    createdAt,
    stateEnteredAt: NOW_MS - 350,
  });
  const mismatchPendingRow = createLifecycleServiceRow({
    serviceId: rMismatch,
    replicaId: rMismatch,
    partitionId: INDICES_PARTITION_ID,
    nodeId: 'n2',
    status: ReplicaStatus.PENDING,
    previousState: null,
    raftRole: null,
    cleanupToken: null,
    createAttemptToken: `attempt:${rMismatch}:2`,
    createdAt: createdAt + 100,
    stateEnteredAt: NOW_MS - 350,
  });

  const store = createLifecycleStateStore({
    services: [livePendingRow, activeRow, mismatchPendingRow],
    partitions: [{
      ...createPartitionRow({partitionId: INDICES_PARTITION_ID, nodeId: 'n1'}),
      replica_count: 3,
    }],
  });
  const stateMachine = new ReplicaStateMachine({
    nodeId: 'n2',
    systemTableCache: store.cache,
    controlPlaneSystemTableGateway: store.gateway,
    now: () => NOW_MS + 50,
  });

  // Active row must NEVER be claimed by claimFailedCreateCleanup
  assert.equal(
    await stateMachine.claimFailedCreateCleanup(
      activeRow,
      buildFailedCreateCleanupToken('op-active-attempt'),
    ),
    false,
    'active row must never be reclaimed',
  );
  assert.equal(store.durable[TABLES.SERVICES].get(rActive).status, ReplicaStatus.ACTIVE);

  const handler = new ReplicaHandler({
    nodeId: 'n2',
    dataDir: '/tmp/bug2-neg-controls',
    systemTableCache: store.cache,
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: store.gateway,
    replicaStateMachine: stateMachine,
    createPartitionService: async () => ({}),
    executorOutcomeEmitter: {emitOutcome: () => {}},
  });

  const opsById = new Map([
    ['op-live', {
      operation_id: 'op-live',
      type: OperationType.ADD,
      partition_id: INDICES_PARTITION_ID,
      replica_id: rLive,
      target_node_id: 'n2',
      workflow_step: WORKFLOW_STEP.CREATING,
      status: ReplicaStatus.CREATING,
      completed_at: null,
      create_admission_state: CREATE_ADMISSION_STATE.OPEN,
      create_admission_attempt_token: `attempt:${rLive}:1`,
      create_admission_previous_attempt_token: null,
      create_admission_replica_created_at: createdAt,
    }],
    ['op-mismatch', {
      operation_id: 'op-mismatch',
      type: OperationType.ADD,
      partition_id: INDICES_PARTITION_ID,
      replica_id: rMismatch,
      target_node_id: 'n2',
      workflow_step: WORKFLOW_STEP.FAILED,
      status: ReplicaStatus.FAILED,
      completed_at: NOW_MS - 100,
      create_admission_state: CREATE_ADMISSION_STATE.FAILED,
      create_admission_attempt_token: `attempt:${rMismatch}:1`,
      create_admission_previous_attempt_token: null,
      create_admission_replica_created_at: createdAt,
    }],
  ]);
  handler.getReplicaCreateAdmissionOwner = () => ({
    runExclusive: async (_opId, fn) => fn(),
    readOperation: async (opId) => opsById.get(opId) || null,
  });

  // Non-terminal (live) op must NEVER reclaim its pending row
  const liveClaim = await handler.handleClaimFailedCreateCleanup({
    [ReplicaOperationField.OPERATION_ID]: 'op-live',
    [ReplicaOperationField.OPERATION_TYPE]: OperationType.ADD,
    [ReplicaOperationField.PARTITION_ID]: INDICES_PARTITION_ID,
    [ReplicaOperationField.REPLICA_ID]: rLive,
    [REMOVE_PRECONDITION]: livePendingRow,
  });
  assert.equal(liveClaim.status, ReplicaOperationResponseStatus.ERROR);
  assert.equal(store.durable[TABLES.SERVICES].get(rLive).status, ReplicaStatus.PENDING);

  // Mismatched attempt token / created_at must NEVER reclaim a pending row
  const mismatchClaim = await handler.handleClaimFailedCreateCleanup({
    [ReplicaOperationField.OPERATION_ID]: 'op-mismatch',
    [ReplicaOperationField.OPERATION_TYPE]: OperationType.ADD,
    [ReplicaOperationField.PARTITION_ID]: INDICES_PARTITION_ID,
    [ReplicaOperationField.REPLICA_ID]: rMismatch,
    [REMOVE_PRECONDITION]: mismatchPendingRow,
  });
  assert.equal(mismatchClaim.status, ReplicaOperationResponseStatus.ERROR);
  assert.equal(store.durable[TABLES.SERVICES].get(rMismatch).status, ReplicaStatus.PENDING);
});

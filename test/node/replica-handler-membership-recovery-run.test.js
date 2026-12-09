// Characterization of the permanent member loss recovery orchestration: the
// ordered external interactions (committed-membership reads, conf-change
// proposals, handler messages, fence notices, SERVICES gateway writes) and the
// answers of the recovery run and of the recovered SERVICES publication chain.
// A scripted raft port, a recording handler and gateway, and the real SQLite
// recovery store; the run, the publication and the partition administration
// are the product code. It pins today's order; it grants no decision.
import assert from 'node:assert/strict';
import {afterEach, before, test} from 'node:test';
import Database from 'better-sqlite3';
import {runtimeBuildProvenance} from
  '../../src/diagnostics/runtime-build-provenance.js';
import {executePermanentMemberLossRecovery} from
  '../../src/node/replica-handler-membership-recovery.js';
import {
  hasUnpublishedCompletedMembershipRecovery,
  persistRecoveredServicesRowsAsync,
  reconcileCompletedMembershipRecoveryPublications,
} from '../../src/node/replica-handler-membership-recovery-publication.js';
import {
  handleMembershipRecoveryFenceNotice,
  isLocalReplicaExcludedFenced,
} from '../../src/partition/partition-membership-recovery.js';
import {ReplicaHandler} from '../../src/node/replica-handler-class.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {ensureMembershipRecoveryTables, readCommittedMembershipRecoveryByIdIn} from
  '../../src/partition/partition-membership-recovery-store.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR as ERROR,
  PARTITION_MEMBERSHIP_RECOVERY_SQL as RECOVERY_SQL,
} from '../../src/partition/partition-membership-recovery-constants.js';
import {PARTITION_WRITE_LEADERSHIP_REFUSAL} from
  '../../src/partition/partition-service-constants.js';
import {RAFT_RS_PEER_IDENTITY_SQL} from '../../src/raft/raft-rs-peer-identity-constants.js';
import {deriveRaftRsPeerId} from '../../src/raft/raft-rs-peer-identity.js';
import {registerPeerIdentityReservationOwner} from
  '../../src/raft/raft-rs-membership-administration.js';
import {RAFT_MEMBERSHIP_OPERATION, RAFT_OPERATION_OUTCOME} from
  '../../src/raft/raft-operation-port-constants.js';
import {settledTurn} from '../../src/raft/raft-rs-turn-answer.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {ReplicaOperationResponseStatus} from '../../src/rebalancer/replica-operation-constants.js';
import {committedStampFor} from './replica-handler-bootstrap-stamps.js';

const PARTITION = 'recovery-p1';
const LEADER = 'recovery-p1-r1';
const SOURCE = 'recovery-p1-r2';
const PEER = 'recovery-p1-r3';
const TARGET = 'recovery-p1-r4';
const NODE = 'recovery-node-1';
const SOURCE_NODE = 'recovery-node-2';
const DECISION = 'membership-recovery-recovery-p1-0-characterize';
const NOW_MS = 1_000;
const COMMIT_INDEX = 5;
const RUN_BUDGET_MS = 300;
const TARGET_ADDRESS = `${NODE}/partition/${TARGET}`;
const cleanups = [];

before(async () => {
  await runtimeBuildProvenance();
});

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function peerOf(replicaId) {
  return String(deriveRaftRsPeerId(replicaId));
}

function groupState(voters, learners = []) {
  return {voters: [...voters], learners: [...learners], generation: 0, role: RAFT_ROLE.LEADER,
    applyAdmit: true, catchUp: true, promote: RAFT_OPERATION_OUTCOME.CORE_OK,
    observedAppliedIndex: COMMIT_INDEX, readOverrides: []};
}

function membershipOf(state) {
  return {...committedStampFor(state.voters, {appliedIndex: COMMIT_INDEX,
    learners: state.learners}), membershipGenerationIndex: state.generation};
}

function applyChange(state, change) {
  if (change.type === RAFT_MEMBERSHIP_OPERATION.ADMIT && state.applyAdmit) {
    state.learners.push(change.replicaIdentity);
    state.generation += 1;
  }
  if (change.type === RAFT_MEMBERSHIP_OPERATION.LEARNER_CAUGHT_UP) {
    return {outcome: RAFT_OPERATION_OUTCOME.CORE_OK, caughtUp: state.catchUp};
  }
  if (change.type === RAFT_MEMBERSHIP_OPERATION.REPLACE_PROMOTE) {
    if (state.promote !== RAFT_OPERATION_OUTCOME.CORE_OK) {
      return {outcome: state.promote, reason: 'promotion refused by the scripted port'};
    }
    state.learners = state.learners.filter((id) => id !== change.targetReplicaIdentity);
    state.voters.push(change.targetReplicaIdentity);
    state.generation += 1;
  }
  if (change.type === RAFT_MEMBERSHIP_OPERATION.REMOVE_PEER) {
    state.voters = state.voters.filter((id) => id !== change.replicaIdentity);
    state.generation += 1;
  }
  return {outcome: RAFT_OPERATION_OUTCOME.CORE_OK};
}

function scriptedPort(state, events) {
  return {
    readStatus() {
      return {outcome: RAFT_OPERATION_OUTCOME.CORE_OK, role: state.role, term: 1,
        leaderId: LEADER, commitIndex: COMMIT_INDEX, appliedIndex: COMMIT_INDEX,
        configurationKey: membershipOf(state).configurationKey,
        membershipGenerationIndex: state.generation, confChangePending: false, peers: []};
    },
    async readCommittedMembership({purpose}) {
      events.push(`read ${purpose}`);
      return state.readOverrides.shift() ?? membershipOf(state);
    },
    proposeConfChange(change) {
      events.push(`propose ${change.type}`);
      return settledTurn(applyChange(state, change));
    },
  };
}

function recoveryDatabase() {
  const db = new Database(':memory:');
  cleanups.push(() => db.close());
  db.exec(RAFT_RS_PEER_IDENTITY_SQL.CREATE_TABLE);
  ensureMembershipRecoveryTables(db);
  db.prepare(RECOVERY_SQL.INSERT_RECOVERY).run(DECISION, DECISION, PARTITION,
    membershipOf(groupState([LEADER, SOURCE, PEER])).configurationKey, 0,
    peerOf(SOURCE), SOURCE, 10, SOURCE_NODE, 1,
    peerOf(TARGET), TARGET, 20, NODE, 1, 3, 1);
  return db;
}

function quietLogger(events = null) {
  const ignore = () => {};
  return {info: ignore, warn: ignore, error: ignore,
    debug: events === null ? ignore : (message) => events.push(`debug ${message}`)};
}

function recordingGateway(events, behaviour = {}) {
  return {
    async submitMutation(mutation, options) {
      events.push(`insert ${mutation.tableName} ${mutation.row.service_id} ` +
        `${mutation.row.status} ${options.ignoreExisting}`);
      return behaviour.insert ? behaviour.insert() : {success: true};
    },
    async updateSystemTableRow(tableName, key, changes) {
      events.push(`update ${tableName} ${key.service_id} ${changes.status}`);
      return behaviour.update ? behaviour.update() : {success: true};
    },
    async deleteSystemTableRow(tableName, key) {
      events.push(`delete ${tableName} ${key.service_id}`);
      return behaviour.delete ? behaviour.delete(key.service_id) : {success: true};
    },
  };
}

function targetObservation(state, appliedIndex) {
  return {replicaIdentity: TARGET, appliedIndex,
    configurationKey: membershipOf(state).configurationKey,
    membershipGenerationIndex: state.generation};
}

async function defaultResponder(state, payload) {
  const build = await runtimeBuildProvenance();
  return {status: ReplicaOperationResponseStatus.COMPLETED,
    actualTargetNodeBootIncarnation: 1,
    buildDigest: build.digest,
    targetObservation: targetObservation(state, state.observedAppliedIndex),
    partitionId: payload.partitionId};
}

function recoveryScene({state, gateway = null, responder = defaultResponder,
  reservation = true} = {}) {
  const events = [];
  const cache = {getAll: () => [], get: () => null, filter: () => []};
  const leader = {partitionId: PARTITION, replicaId: LEADER, tableId: 'recovery_table',
    tableName: 'recovery_table', schema: null, keyRange: null, db: recoveryDatabase(),
    isShutdown: false, systemTableCache: cache, logger: quietLogger(),
    raft: scriptedPort(state, events),
    reassertDurableLeaderNodeId: () => events.push('reassert leader node'),
    reassertDurableRaftRole: () => events.push('reassert raft role')};
  const localServices = new Map([[LEADER, leader]]);
  const handler = {nodeId: NODE, shuttingDown: false, localServices,
    membershipRecoveryInFlight: new Map(), timeSource: {now: () => NOW_MS},
    systemTableCache: cache, logger: quietLogger(events),
    controlPlaneSystemTableGateway: gateway ?? recordingGateway(events),
    getTrackedService: (replicaId) => localServices.get(replicaId) ?? null,
    messageRouter: {async deliver(address, payload) {
      events.push(`deliver ${payload.type} ${address}`);
    }},
    async handleMessage({payload}) {
      events.push(`message ${payload.type}${payload.promoted === true ? ' promoted' : ''}` +
        `${payload.bootstrapMembership ? ' stamped' : ''}`);
      return responder(state, payload);
    }};
  if (reservation) {
    cleanups.push(registerPeerIdentityReservationOwner({groupId: PARTITION,
      localReplicaIdentity: LEADER, reserve: (replicaId) => peerOf(replicaId)}));
  }
  const recovery = readCommittedMembershipRecoveryByIdIn(leader.db, DECISION);
  return {events, handler, leader, recovery};
}

function runRequest(fields = {}) {
  return {partitionId: PARTITION, leaderReplicaId: LEADER, decisionId: DECISION,
    reconstructOnly: true, deadlineAtMs: NOW_MS + RUN_BUDGET_MS, ...fields};
}

function refusal(failureCode, fields = {}) {
  return {success: false, committed: false, partitionId: PARTITION, failureCode, ...fields};
}

async function settledPublication(handler) {
  return handler.recoveryPublicationChains?.get(PARTITION);
}

const RUN_PREFIX = ['read witness', 'read bootstrap',
  'message MATERIALIZE_RECOVERY_LEARNER stamped', 'propose admit'];
const LEARNER_PHASE = ['read bootstrap', 'message MATERIALIZE_RECOVERY_LEARNER stamped',
  'message OBSERVE_RECOVERY_LEARNER', 'propose learner-caught-up'];
const TARGET_PUBLICATION = ['read retirement', `insert services ${TARGET} active true`,
  'read retirement', `update services ${TARGET} active`, 'read retirement'];

test('a full recovery admits, re-materializes, catches up, promotes, retires the source ' +
  'and publishes the recovered rows in that order', async () => {
  const state = groupState([LEADER, SOURCE, PEER]);
  const {events, handler, leader, recovery} = recoveryScene({state});
  const answer = await executePermanentMemberLossRecovery(handler, runRequest());
  assert.deepEqual(answer, {success: true, committed: true, outcome: 'committed',
    stage: 'source_retired', partitionId: PARTITION, decisionId: DECISION, recovery,
    voterReplicaIds: [LEADER, PEER, TARGET]});
  assert.equal(Object.isFrozen(answer), true);
  assert.equal(Object.isFrozen(answer.voterReplicaIds), true);
  assert.deepEqual(leader.replicaIds, [LEADER, PEER, TARGET]);
  assert.equal(handler.membershipRecoveryInFlight.has(PARTITION), false);
  assert.equal(await settledPublication(handler), true);
  assert.ok(events.indexOf(`insert services ${TARGET} active true`) <
    events.indexOf(`delete services ${SOURCE}`),
  'target services row is published immediately upon voter promotion before source deletion');
  assert.ok(events.includes(
    `deliver PARTITION_MEMBERSHIP_RECOVERY_FENCE_NOTICE ${SOURCE_NODE}/partition/${SOURCE}`),
  'excluded source fence notice is delivered after source retirement');
  assert.ok(events.includes('reassert leader node') && events.includes('reassert raft role'));
  assert.equal(events.filter((e) => e === `insert services ${TARGET} active true`).length, 2,
    'promotion-time publication and post-retirement publication both run idempotently on the chain');
  assert.deepEqual(leader.lastCompletedMembershipRecovery, recovery);
  assert.equal(leader.lastCompletedMembershipRecoveryPersisted, true);
  assert.deepEqual([...leader.persistedCompletedRecoveryDecisionIds], [DECISION]);
});

test('a refused materialization without supersession returns its failure code', async () => {
  const state = groupState([LEADER, SOURCE, PEER]);
  const {events, handler} = recoveryScene({state, responder: () => ({
    status: ReplicaOperationResponseStatus.ERROR, failureCode: ERROR.TARGET_INVALID,
    error: 'scripted materialization refusal', actualTargetNodeBootIncarnation: 1})});
  const answer = await executePermanentMemberLossRecovery(handler, runRequest());
  assert.deepEqual(answer, refusal(ERROR.TARGET_INVALID,
    {error: 'scripted materialization refusal'}));
  assert.deepEqual(events, RUN_PREFIX.slice(0, 3));
});

test('a learner behind its boundary with fail-fast refuses catch-up and names both indexes',
  async () => {
    const state = groupState([LEADER, SOURCE, PEER], [TARGET]);
    state.observedAppliedIndex = 1;
    const {events, handler} = recoveryScene({state});
    const answer = await executePermanentMemberLossRecovery(handler,
      runRequest({failFastOnCatchUpBehind: true}));
    assert.deepEqual(answer, refusal(ERROR.TARGET_CATCHUP_INCOMPLETE,
      {targetAppliedIndex: 1, requiredAppliedBoundary: COMMIT_INDEX}));
    assert.deepEqual(events, ['read witness', ...LEARNER_PHASE]);
  });

test('a refused promotion ends the run as a configuration in transition', async () => {
  const state = groupState([LEADER, SOURCE, PEER], [TARGET]);
  state.promote = RAFT_OPERATION_OUTCOME.CORE_REFUSED;
  const {events, handler} = recoveryScene({state});
  const answer = await executePermanentMemberLossRecovery(handler, runRequest());
  assert.deepEqual(answer, refusal(ERROR.CONFIGURATION_IN_TRANSITION));
  assert.deepEqual(events, ['read witness', ...LEARNER_PHASE, 'propose replace-promote']);
});

test('a promoted target whose source cannot be reserved is refused before any proposal',
  async () => {
    const state = groupState([LEADER, SOURCE, PEER, TARGET]);
    const {events, handler} = recoveryScene({state, reservation: false});
    const answer = await executePermanentMemberLossRecovery(handler, runRequest());
    assert.deepEqual(answer, refusal(ERROR.CONFIGURATION_IN_TRANSITION));
    assert.deepEqual(events, ['read witness']);
  });

test('an admitted learner that never commits exhausts the run deadline', async () => {
  const state = groupState([LEADER, SOURCE, PEER]);
  state.applyAdmit = false;
  const {events, handler} = recoveryScene({state});
  const answer = await executePermanentMemberLossRecovery(handler, runRequest());
  assert.deepEqual(answer,
    refusal(PARTITION_WRITE_LEADERSHIP_REFUSAL.COMMIT_DEADLINE_EXCEEDED));
  assert.deepEqual(events.slice(0, RUN_PREFIX.length), RUN_PREFIX);
  const polls = events.slice(RUN_PREFIX.length);
  assert.ok(polls.length >= 2, 'the membership wait polls more than once');
  assert.deepEqual(new Set(polls), new Set(['read witness']));
});

test('no local leader and an unknown reconstructed record are refused without a read',
  async () => {
    const state = groupState([LEADER, SOURCE, PEER]);
    const {events, handler} = recoveryScene({state});
    assert.deepEqual(await executePermanentMemberLossRecovery(handler,
      runRequest({decisionId: 'membership-recovery-unknown'})),
    refusal(ERROR.BINDING_ABSENT));
    handler.localServices.clear();
    assert.deepEqual(await executePermanentMemberLossRecovery(handler, runRequest()),
      refusal(PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER));
    assert.deepEqual(events, []);
  });

function publicationState(overrides = []) {
  const state = groupState([LEADER, PEER, TARGET]);
  state.readOverrides = overrides;
  return state;
}

function withoutTarget() {
  return membershipOf(groupState([LEADER, PEER]));
}

async function publish(scene) {
  return persistRecoveredServicesRowsAsync(scene.handler, scene.recovery, TARGET_ADDRESS,
    scene.leader);
}

test('a target still voting is inserted, refreshed and re-read before the source is deleted',
  async () => {
    const scene = recoveryScene({state: publicationState()});
    assert.equal(await publish(scene), true);
    assert.deepEqual(scene.events, [...TARGET_PUBLICATION, `delete services ${SOURCE}`]);
    assert.deepEqual([...scene.leader.persistedCompletedRecoveryDecisionIds], [DECISION]);
  });

test('a target withdrawn after its write is excluded and deleted with the source', async () => {
  const scene = recoveryScene({state: publicationState([null, null, withoutTarget()])});
  assert.equal(await publish(scene), true);
  assert.deepEqual(scene.events, [...TARGET_PUBLICATION, `delete services ${TARGET}`,
    `delete services ${SOURCE}`]);
});

test('a target absent before publication is retracted, and a failed retraction stays pending',
  async () => {
    const scene = recoveryScene({state: publicationState([withoutTarget()])});
    assert.equal(await publish(scene), true);
    assert.deepEqual(scene.events, ['read retirement', `delete services ${TARGET}`,
      `delete services ${SOURCE}`]);

    const events = [];
    const failing = recoveryScene({state: publicationState([withoutTarget()]),
      gateway: recordingGateway(events, {delete(serviceId) {
        if (serviceId === TARGET) throw new Error('scripted retraction failure');
        return {success: true};
      }})});
    assert.equal(await publish(failing), false);
    assert.deepEqual(failing.events, ['read retirement']);
    assert.deepEqual(events, [`delete services ${TARGET}`, `delete services ${SOURCE}`]);
    assert.equal(failing.leader.persistedCompletedRecoveryDecisionIds, undefined);
  });

test('failed target and source writes are logged at debug and leave publication pending',
  async () => {
    const events = [];
    const scene = recoveryScene({state: publicationState(), gateway: recordingGateway(events, {
      insert() {
        throw new Error('scripted insert failure');
      },
      delete() {
        throw new Error('scripted delete failure');
      }})});
    assert.equal(await publish(scene), false);
    assert.deepEqual(scene.events, ['read retirement',
      `debug ${ERROR.CONFIGURATION_IN_TRANSITION}`, `debug ${ERROR.CONFIGURATION_IN_TRANSITION}`]);
    assert.deepEqual(events, [`insert services ${TARGET} active true`,
      `delete services ${SOURCE}`]);
  });

test('a replica that is no longer leader publishes nothing, and chains run per partition',
  async () => {
    const state = publicationState();
    state.role = RAFT_ROLE.FOLLOWER;
    const scene = recoveryScene({state});
    assert.equal(await publish(scene), false);
    assert.deepEqual(scene.events, []);

    state.role = RAFT_ROLE.LEADER;
    const first = publish(scene);
    const second = publish(scene);
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.deepEqual(scene.events, [...TARGET_PUBLICATION, `delete services ${SOURCE}`,
      ...TARGET_PUBLICATION, `delete services ${SOURCE}`]);
  });

test('promotion-time publication publishes promoted target without prematurely deleting voting source or marking completion',
  async () => {
    const state = groupState([LEADER, SOURCE, PEER, TARGET]);
    const scene = recoveryScene({state});
    const ok = await publish(scene);
    assert.equal(ok, true);
    assert.deepEqual(scene.events, TARGET_PUBLICATION);
    assert.equal(scene.events.includes(`delete services ${SOURCE}`), false,
      'source row must not be deleted while source is still a committed voter');
    assert.equal(scene.leader.persistedCompletedRecoveryDecisionIds, undefined,
      'recovery must not be marked fully persisted before source retirement');
  });

test('reconcileCompletedMembershipRecoveryPublications redrives excluded source fence notice ' +
  'until ack or NO_HANDLER', async () => {
  const state = groupState([LEADER, PEER, TARGET]);
  const fenceAttempts = [];
  const responses = [
    () => buildDeliveryEnvelope({acknowledged: false, errorCode: 'ROUTER_NO_CONNECTION'}),
    () => Promise.reject(Object.assign(
      new Error('transient timeout'), {code: 'ROUTER_MESSAGE_TIMEOUT'})),
    () => buildDeliveryEnvelope({acknowledged: true}, {success: true, fenced: true}),
  ];
  const scene = recoveryScene({state});
  const serviceRows = new Map([[TARGET, {service_id: TARGET, status: 'active'}]]);
  scene.handler.systemTableCache = {
    getAll: () => [...serviceRows.values()],
    get: (_table, id) => serviceRows.get(id) ?? null,
    filter: () => [...serviceRows.values()],
  };
  scene.leader.systemTableCache = scene.handler.systemTableCache;
  scene.handler.messageRouter = {
    async deliver(address, payload) {
      fenceAttempts.push({address, type: payload.type});
      return responses.shift()();
    },
  };
  const first = await reconcileCompletedMembershipRecoveryPublications(
    scene.handler, scene.leader);
  assert.equal(first.pendingPublication, true, 'failed fence delivery stays pending');
  assert.equal(hasUnpublishedCompletedMembershipRecovery(scene.handler, scene.leader), true);
  assert.equal(fenceAttempts.length, 1);

  const second = await reconcileCompletedMembershipRecoveryPublications(
    scene.handler, scene.leader);
  assert.equal(second.pendingPublication, true, 'thrown fence delivery stays pending');
  assert.equal(fenceAttempts.length, 2);

  const third = await reconcileCompletedMembershipRecoveryPublications(
    scene.handler, scene.leader);
  assert.equal(third.pendingPublication, false, 'acknowledged fence notice settles redrive');
  assert.equal(hasUnpublishedCompletedMembershipRecovery(scene.handler, scene.leader), false);
  assert.equal(fenceAttempts.length, 3);

  const fourth = await reconcileCompletedMembershipRecoveryPublications(
    scene.handler, scene.leader);
  assert.equal(fourth.pendingPublication, false);
  assert.equal(fenceAttempts.length, 3, 'settled fence notice is not redriven again');

  // NO_HANDLER also settles redrive cleanly.
  const noHandlerScene = recoveryScene({state: groupState([LEADER, PEER, TARGET])});
  let noHandlerCalls = 0;
  noHandlerScene.handler.messageRouter = {
    async deliver() {
      noHandlerCalls += 1;
      return buildDeliveryEnvelope({acknowledged: false, noHandler: true});
    },
  };
  const settled = await reconcileCompletedMembershipRecoveryPublications(
    noHandlerScene.handler, noHandlerScene.leader);
  assert.equal(settled.pendingPublication, false, 'NO_HANDLER settles fence redrive');
  assert.equal(noHandlerCalls, 1);
});

test('ReplicaHandler wires excluded-member fence teardown and refuses to register ' +
  'locally fenced replicas on reload', async () => {
  const unregistered = [];
  const router = {
    handlers: new Map(),
    unregisterExact(address, fn) {
      if (this.handlers.get(address) !== fn) return false;
      this.handlers.delete(address);
      unregistered.push(address);
      return true;
    },
  };
  const cache = {getAll: () => [], get: () => null, filter: () => []};
  const handler = new ReplicaHandler({
    nodeId: SOURCE_NODE,
    systemTableCache: cache,
    cdcIntegrationService: {},
    messageRouter: router,
    createPartitionService: () => {
      throw new Error('not called');
    },
  });
  cleanups.push(() => handler.participantReleaseRecovery.shutdown());
  const db = new Database(':memory:');
  cleanups.push(() => db.close());
  ensureMembershipRecoveryTables(db);
  const transportHandler = () => {};
  const address = `${SOURCE_NODE}/partition/${SOURCE}`;
  router.handlers.set(address, transportHandler);
  let shutdownCalls = 0;
  const evictedService = {
    partitionId: PARTITION,
    replicaId: SOURCE,
    nodeId: SOURCE_NODE,
    unifiedAddress: address,
    transport: router,
    transportHandler,
    db,
    initialized: true,
    isShutdown: false,
    async shutdown() {
      this.isShutdown = true;
      shutdownCalls += 1;
      this.transport.unregisterExact(this.unifiedAddress, this.transportHandler);
    },
  };
  handler.localServices.set(SOURCE, evictedService);
  handler.localReplicas.set(SOURCE, {
    replicaId: SOURCE, partitionId: PARTITION, status: 'active', service: evictedService,
  });
  const fenceAnswer = await handleMembershipRecoveryFenceNotice(evictedService, {
    recovery: {
      decisionId: DECISION, partitionId: PARTITION, sourceReplicaId: SOURCE,
      sourcePeerId: peerOf(SOURCE), sourceNodeId: SOURCE_NODE,
      sourceNodeBootIncarnation: 1, sourceReplicaCreatedAt: 10,
      configurationKey: 'k', membershipGenerationIndex: 1,
    },
  });
  assert.equal(fenceAnswer.success, true);
  assert.equal(fenceAnswer.fenced, true);
  assert.equal(shutdownCalls, 1, 'fenced service is shut down');
  assert.deepEqual(unregistered, [address], 'fenced service router endpoint is unregistered');
  assert.equal(handler.localServices.has(SOURCE), false, 'removed from localServices');
  assert.equal(handler.localReplicas.has(SOURCE), false, 'removed from localReplicas');

  // Simulated restart: a reopened service reading the same persisted DB must never enter
  // localServices even without any in-memory flag set beforehand.
  const reopenedFenced = {
    partitionId: PARTITION,
    replicaId: SOURCE,
    nodeId: SOURCE_NODE,
    db,
    initialized: true,
    isShutdown: false,
    shutdownCalls: 0,
    async shutdown() {
      this.isShutdown = true;
      this.shutdownCalls += 1;
    },
  };
  assert.equal(isLocalReplicaExcludedFenced(reopenedFenced), true,
    'durable local fence survives restart in SQLite');
  handler.localServices.set(SOURCE, reopenedFenced);
  assert.equal(handler.localServices.has(SOURCE), false,
    'TrackedServiceRegistry.set never registers an excluded-fenced replica');
  handler.registerExistingReplica({
    replicaId: SOURCE, partitionId: PARTITION, tableName: 'recovery_table',
    status: 'active', service: reopenedFenced,
  });
  assert.equal(handler.localServices.has(SOURCE), false,
    'registerExistingReplica never registers an excluded-fenced replica');
  assert.equal(handler.localReplicas.has(SOURCE), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reopenedFenced.isShutdown, true, 'reopened fenced service is shut down');
});

test('permanently unreachable source does not block services publication and stops fence redrive ' +
  'after bounded attempts', async () => {
  const state = groupState([LEADER, PEER, TARGET]);
  const order = [];
  const scene = recoveryScene({
    state,
    gateway: {
      async submitMutation(mutation) {
        order.push(`publish:${mutation.row.service_id}`);
        return {success: true};
      },
      async updateSystemTableRow() {
        return {success: true};
      },
      async deleteSystemTableRow(_table, key) {
        order.push(`delete:${key.service_id}`);
        return {success: true};
      },
    },
  });
  const serviceRows = new Map([[TARGET, {service_id: TARGET, status: 'active'}]]);
  scene.handler.systemTableCache = {
    getAll: () => [...serviceRows.values()],
    get: (_table, id) => serviceRows.get(id) ?? null,
    filter: () => [...serviceRows.values()],
  };
  scene.leader.systemTableCache = scene.handler.systemTableCache;
  let fenceCalls = 0;
  scene.handler.messageRouter = {
    async deliver(address) {
      fenceCalls += 1;
      order.push(`fence:${address}`);
      return buildDeliveryEnvelope({acknowledged: false, errorCode: 'ROUTER_NO_CONNECTION'});
    },
  };

  const first = await reconcileCompletedMembershipRecoveryPublications(scene.handler, scene.leader);
  assert.equal(first.pendingPublication, true, 'attempt 1 keeps active fence redrive pending');
  assert.equal(order[0], `publish:${TARGET}`,
    'recovered SERVICES publication runs BEFORE fence-notice delivery');
  assert.equal(order[1], `delete:${SOURCE}`);
  assert.equal(order[2], `fence:${SOURCE_NODE}/partition/${SOURCE}`);

  const second = await reconcileCompletedMembershipRecoveryPublications(
    scene.handler, scene.leader);
  assert.equal(second.pendingPublication, true, 'attempt 2 still within active redrive cap');

  const third = await reconcileCompletedMembershipRecoveryPublications(scene.handler, scene.leader);
  assert.equal(third.pendingPublication, false,
    'attempt 3 exhausts bounded active redrive so dead node stops spinning');
  assert.equal(hasUnpublishedCompletedMembershipRecovery(scene.handler, scene.leader), false,
    'exhausted dead-node fence redrive clears pending recovery status');
  assert.equal(fenceCalls, 3);

  const fourth = await reconcileCompletedMembershipRecoveryPublications(
    scene.handler, scene.leader);
  assert.equal(fourth.pendingPublication, false);
  assert.equal(fenceCalls, 3, 'no further active fence deliveries after cap reached');
});

test('superseded recovery records never poison hasUnpublishedCompletedMembershipRecovery',
  async () => {
    const SUPERSEDED_TARGET = 'recovery-p1-r9';
    const state = groupState([LEADER, PEER, TARGET]);
    const scene = recoveryScene({state});
    // Insert an earlier superseded recovery R0 (SOURCE -> SUPERSEDED_TARGET) alongside R1 (DECISION).
    scene.leader.db.prepare(RECOVERY_SQL.INSERT_RECOVERY).run(
      'membership-recovery-superseded-r0', 'membership-recovery-superseded-r0', PARTITION,
      membershipOf(groupState([LEADER, SOURCE, PEER])).configurationKey, 0,
      peerOf(SOURCE), SOURCE, 10, SOURCE_NODE, 1,
      peerOf(SUPERSEDED_TARGET), SUPERSEDED_TARGET, 15, NODE, 1, 2, 1,
    );
    // Ensure R0 appears BEFORE DECISION (ordering is by intent_log_index = 2 < 3).
    scene.leader.settledSupersededTargetReplicaIds = new Set([SUPERSEDED_TARGET]);
    const serviceRows = new Map([[TARGET, {service_id: TARGET, status: 'active'}]]);
    scene.handler.systemTableCache = {
      getAll: () => [...serviceRows.values()],
      get: (_table, id) => serviceRows.get(id) ?? null,
      filter: () => [...serviceRows.values()],
    };
    scene.leader.systemTableCache = scene.handler.systemTableCache;
    scene.handler.messageRouter = {
      async deliver() {
        return buildDeliveryEnvelope({acknowledged: true}, {success: true, fenced: true});
      },
    };
    const res = await reconcileCompletedMembershipRecoveryPublications(scene.handler, scene.leader);
    assert.equal(res.pendingPublication, false);
    assert.equal(hasUnpublishedCompletedMembershipRecovery(scene.handler, scene.leader), false,
      'superseded R0 must not permanently poison hasUnpublishedCompletedMembershipRecovery');
  });

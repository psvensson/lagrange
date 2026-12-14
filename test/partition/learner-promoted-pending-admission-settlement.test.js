import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {TABLES, WORKFLOW_STEP} from '../../src/constants/index.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  PARTITION_SERVICE_EVENT,
  PARTITION_SERVICE_LEARNER_PROMOTION_SCHEDULE_REASON,
  PARTITION_SERVICE_MESSAGE_TYPE,
} from '../../src/partition/partition-service-constants.js';
import {
  admitPartitionRaftLearner,
  admitPartitionRaftPeer,
  reservePartitionRaftPeerIdentity,
} from '../../src/partition/partition-service-raft-membership-administration.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_MEMBERSHIP_ADMISSION_OUTCOME} from
  '../../src/raft/raft-operation-port-constants.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from
  '../../src/raft/raft-committed-membership-constants.js';
import {committedStampOfAnswer} from
  '../../src/raft/raft-committed-membership-stamp.js';
import {COMMITTED_REPLICA_ROLE} from
  '../../src/raft/raft-rs-committed-membership-read.js';
import {ReplicaOperationField, ReplicaOperationResponseStatus} from
  '../../src/rebalancer/replica-operation-constants.js';
import {MessageRouter} from '../../src/transport/message-router.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';
import {committedAddOperation} from './committed-operation-gateway-fixture.js';
import {withFoundingStamp} from './partition-founding-stamp.js';
import {waitForCondition} from './partition-service-test-support.js';

const NODE_ID = 'learner-promote-settle-node';
const TABLE_NAME = 'learner_promote_settle';
const CADENCE_MS = 40;
const QUIET_WINDOW_MS = CADENCE_MS * 4;
const WAIT_BOUND_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

async function createPromotionSettlementRig(t, {
  partitionId,
  cadenceMs = CADENCE_MS,
  leaderOptions = {},
  learnerOptions = {},
}) {
  const leaderId = `${partitionId}-r1`;
  const learnerId = `${partitionId}-r2`;
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID}});
  LoggingService.getInstance().initialize({level: 'error'});

  const workDir = await mkdtemp(join(tmpdir(), 'learner-promote-settle-'));
  const router = new MessageRouter({
    nodeId: NODE_ID,
    bootIncarnation: TEST_BOOT_INCARNATION,
  });
  await router.initialize({startServer: false});

  const cache = new SystemTableCache();
  const handler = new ReplicaHandler({
    nodeId: NODE_ID,
    ownerIncarnation: TEST_BOOT_INCARNATION,
    dataDir: workDir,
    systemTableCache: cache,
    cdcIntegrationService: {},
    replicaStateMachine: {},
    createPartitionService: () => null,
    messageRouter: router,
  });
  handler.registerWithRouter(router);

  const tracked = [];
  t.after(async () => {
    try {
      await handler.shutdown();
      const results = await Promise.allSettled(tracked.map((svc) => svc.shutdown()));
      const failures = results.filter((entry) => entry.status === 'rejected')
        .map((entry) => entry.reason);
      if (failures.length > 0) throw new AggregateError(failures);
    } finally {
      await router.shutdown();
      await rm(workDir, {recursive: true, force: true});
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
    }
  });

  const buildService = (replicaId, extra) => {
    const svc = new PartitionService(withFoundingStamp({
      partitionId,
      tableId: TABLE_NAME,
      tableName: TABLE_NAME,
      schema: {columns: [{name: 'id', type: 'TEXT', primaryKey: true}]},
      replicaId,
      replicaIds: [leaderId],
      nodeId: NODE_ID,
      transport: router,
      deferElection: true,
      dbPath: join(workDir, `${replicaId}.sqlite`),
      systemTableCache: cache,
      learnerCatchUpCheckIntervalMs: cadenceMs,
      ...extra,
    }));
    tracked.push(svc);
    return svc;
  };

  const leader = buildService(leaderId, leaderOptions);
  await leader.initialize();
  handler.localServices.set(leaderId, leader);
  await leader.raft.campaign();
  assert.equal(leader.raft.readStatus().role, RAFT_ROLE.LEADER);

  const stamp = committedStampOfAnswer(await leader.raft.readCommittedMembership({
    purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP,
  }));
  assert.ok(stamp, 'leader must provide a valid committed bootstrap stamp');

  const learner = buildService(learnerId, {
    replicaIds: [leaderId, learnerId],
    bootstrapMembership: stamp,
    isJoiningExistingGroup: true,
    rebalanceCoordinator: {placementAdmissionEnabled: true},
    ...learnerOptions,
  });
  await learner.initialize();
  handler.localServices.set(learnerId, learner);
  assert.equal(learner.role, RAFT_ROLE.LEARNER);

  const operation = committedAddOperation(partitionId, [learnerId, NODE_ID]);
  let gatewayMode = 'ok';
  const origRead = leader.controlPlaneSystemTableGateway.readAuthoritativeRows
    .bind(leader.controlPlaneSystemTableGateway);
  leader.controlPlaneSystemTableGateway.readAuthoritativeRows = async (
    tableName, sql, params, options,
  ) => {
    if (tableName !== TABLES.REPLICA_OPERATIONS) {
      return origRead(tableName, sql, params, options);
    }
    if (gatewayMode === 'unavailable') {
      return {success: false, error: 'leader operation authority temporarily unavailable'};
    }
    if (gatewayMode === 'terminal') {
      return {
        success: true,
        rows: [{...operation, status: 'failed', workflow_step: WORKFLOW_STEP.FAILED}],
      };
    }
    return {
      success: true,
      rows: params?.[0] === operation.operation_id ? [operation] : [],
    };
  };

  let admitAttempts = 0;
  let dropNextAdmitReply = false;
  const origDeliver = router.deliver.bind(router);
  router.deliver = async (address, payload, options) => {
    if (payload?.type === PARTITION_SERVICE_MESSAGE_TYPE.ADMIT_REPLICA) {
      admitAttempts += 1;
      const delivered = await origDeliver(address, payload, options);
      if (dropNextAdmitReply) {
        dropNextAdmitReply = false;
        throw new Error('simulated lost admission reply');
      }
      return delivered;
    }
    return origDeliver(address, payload, options);
  };

  const settledEvents = [];
  learner.on(PARTITION_SERVICE_EVENT.REPLICA_ADMISSION_SETTLED, (event) => {
    settledEvents.push(event);
  });

  const addLearner = async (extraReplicaId, extraOptions = {}) => {
    const currentStamp = committedStampOfAnswer(await leader.raft.readCommittedMembership({
      purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP,
    }));
    const peerLearner = buildService(extraReplicaId, {
      replicaIds: [leaderId, learnerId, extraReplicaId],
      bootstrapMembership: currentStamp,
      isJoiningExistingGroup: true,
      rebalanceCoordinator: {placementAdmissionEnabled: true},
      ...extraOptions,
    });
    await peerLearner.initialize();
    handler.localServices.set(extraReplicaId, peerLearner);
    return peerLearner;
  };

  return {
    leader,
    learner,
    handler,
    operation,
    settledEvents,
    addLearner,
    getAdmitAttempts: () => admitAttempts,
    setGatewayMode: (mode) => {
      gatewayMode = mode;
    },
    setDropNextAdmitReply: (flag) => {
      dropNextAdmitReply = flag;
    },
  };
}

async function promoteWithLostReplyAndPendingAdmission(rig) {
  const {learner, operation} = rig;
  rig.setDropNextAdmitReply(true);
  const initialRequest = await learner.requestReplicaAdmission(operation.operation_id);
  assert.equal(initialRequest.state, 'pending');
  assert.equal(initialRequest.lastOutcome, 'transport_failed');
  rig.setGatewayMode('unavailable');
  assert.equal(await waitForCondition(() =>
    learner.role === RAFT_ROLE.FOLLOWER &&
    learner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.VOTER,
  WAIT_BOUND_MS), true, 'voter MEMBERSHIP_CHANGED transitions learner immediately to FOLLOWER');
  assert.equal(learner.replicaAdmissionRequest?.state, 'pending');
  assert.notEqual(learner.learnerPromotionTimer, null,
    'pending admission keeps retry cadence armed after voter promotion');
}

test('promoted voter with pending admission transitions to FOLLOWER, retries while deferred, ' +
  'settles on ADMITTED, and stops cadence', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const rig = await createPromotionSettlementRig(t, {partitionId: 'lp-settle-case1'});
  const {learner, operation, settledEvents} = rig;

  await promoteWithLostReplyAndPendingAdmission(rig);

  // Verify the cadence actively retries while already FOLLOWER and responses are deferred.
  assert.equal(await waitForCondition(() => rig.getAdmitAttempts() >= 3, WAIT_BOUND_MS), true,
    'retry cadence continues driving pending admission while responses are deferred');
  assert.equal(learner.role, RAFT_ROLE.FOLLOWER);
  assert.equal(learner.replicaAdmissionRequest?.state, 'pending');
  assert.notEqual(learner.learnerPromotionTimer, null);

  // Allow the existing owner to answer ALREADY_MEMBER (ADMITTED).
  rig.setGatewayMode('ok');
  assert.equal(await waitForCondition(() =>
    learner.replicaAdmissionRequest?.state === 'admitted',
  WAIT_BOUND_MS), true, 'pending admission settles once owner answers ADMITTED');

  assert.equal(learner.replicaAdmissionRequest.lastOutcome, 'already_member');
  assert.equal(settledEvents.length, 1);
  assert.equal(settledEvents[0].operationId, operation.operation_id);
  assert.equal(learner.learnerPromotionTimer, null,
    'settled admission stops the retry cadence immediately');

  const attemptsAtSettlement = rig.getAdmitAttempts();
  await delay(QUIET_WINDOW_MS);
  assert.equal(learner.learnerPromotionTimer, null);
  assert.equal(rig.getAdmitAttempts(), attemptsAtSettlement,
    'zero further admission attempts occur after settlement');
});

test('promoted voter with pending admission and learnerPromotionTimer === null ' +
  'arms cadence and settles', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const rig = await createPromotionSettlementRig(t, {partitionId: 'lp-settle-case2'});
  const {leader, learner, operation} = rig;

  rig.setGatewayMode('unavailable');
  const first = await learner.requestReplicaAdmission(operation.operation_id);
  assert.equal(first.state, 'pending');
  assert.equal(first.lastOutcome, 'authority_unavailable');
  assert.equal(learner.role, RAFT_ROLE.LEARNER);

  // Disarm the timer once no promotion check is in flight, prior to voter promotion.
  learner.cancelLearnerPromotionMonitor();
  assert.equal(await waitForCondition(() =>
    learner.learnerPromotionWake.checkInFlight === false,
  WAIT_BOUND_MS), true);
  learner.cancelLearnerPromotionMonitor();
  assert.equal(learner.learnerPromotionTimer, null);
  assert.equal(learner.learnerPromotionWake.checkInFlight, false);

  // Promote learner to voter through the real native Raft conf-change path.
  reservePartitionRaftPeerIdentity(leader, learner.replicaId);
  const admitted = admitPartitionRaftPeer(leader, {
    replicaIdentity: learner.replicaId,
    nodeId: NODE_ID,
  });
  assert.ok([
    RAFT_MEMBERSHIP_ADMISSION_OUTCOME.PROPOSED,
    RAFT_MEMBERSHIP_ADMISSION_OUTCOME.QUEUED,
    RAFT_MEMBERSHIP_ADMISSION_OUTCOME.IN_FLIGHT,
    RAFT_MEMBERSHIP_ADMISSION_OUTCOME.ALREADY_MEMBER,
  ].includes(admitted.outcome), JSON.stringify(admitted));

  assert.equal(await waitForCondition(() =>
    learner.role === RAFT_ROLE.FOLLOWER &&
    learner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.VOTER,
  WAIT_BOUND_MS), true, 'learner observes committed voter membership and becomes FOLLOWER');

  assert.notEqual(learner.learnerPromotionTimer, null,
    'voter observation arms retry cadence when admission is still pending and timer was null');
  assert.equal(await waitForCondition(() => rig.getAdmitAttempts() >= 2, WAIT_BOUND_MS), true,
    'newly armed cadence executes follow-up admission retry');

  rig.setGatewayMode('ok');
  assert.equal(await waitForCondition(() =>
    learner.replicaAdmissionRequest?.state === 'admitted',
  WAIT_BOUND_MS), true, 're-armed cadence settles pending admission to ADMITTED');

  assert.equal(learner.learnerPromotionTimer, null);
  const settledAttempts = rig.getAdmitAttempts();
  await delay(QUIET_WINDOW_MS);
  assert.equal(learner.learnerPromotionTimer, null);
  assert.equal(rig.getAdmitAttempts(), settledAttempts);
});

test('promoted voter stops retry cadence on terminal refusal (OPERATION_NOT_ADMITTING)',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const rig = await createPromotionSettlementRig(t, {partitionId: 'lp-settle-case3'});
    const {learner, settledEvents} = rig;

    await promoteWithLostReplyAndPendingAdmission(rig);

    // Transition the authoritative operation to terminal FAILED -> OPERATION_NOT_ADMITTING.
    rig.setGatewayMode('terminal');
    assert.equal(await waitForCondition(() =>
      learner.replicaAdmissionRequest?.state === 'refused',
    WAIT_BOUND_MS), true, 'terminal refusal settles the pending request as refused');

    assert.equal(learner.replicaAdmissionRequest.lastOutcome, 'operation_not_admitting');
    assert.equal(settledEvents.length, 1);
    assert.equal(learner.learnerPromotionTimer, null,
      'terminal OPERATION_NOT_ADMITTING stops the retry cadence');

    const attemptsAtRefusal = rig.getAdmitAttempts();
    await delay(QUIET_WINDOW_MS);
    assert.equal(learner.learnerPromotionTimer, null);
    assert.equal(rig.getAdmitAttempts(), attemptsAtRefusal,
      'zero further admission attempts occur after terminal refusal');
  });

test('already-settled follower cancels learnerPromotionTimer and clears pendingReasons ' +
  'immediately on voter observation', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  // Subcase A: replicaAdmissionRequest unset (null/undefined).
  const nullRig = await createPromotionSettlementRig(t, {
    partitionId: 'lp-settle-case4a',
    cadenceMs: TEST_TIMEOUT_MS,
  });
  assert.equal(nullRig.learner.replicaAdmissionRequest ?? null, null);
  assert.notEqual(nullRig.learner.learnerPromotionTimer, null);
  nullRig.learner.learnerPromotionWake.pendingReasons.add(
    PARTITION_SERVICE_LEARNER_PROMOTION_SCHEDULE_REASON.SERVICES_ROW_VISIBLE,
  );
  assert.equal(nullRig.learner.learnerPromotionWake.pendingReasons.size, 1);

  reservePartitionRaftPeerIdentity(nullRig.leader, nullRig.learner.replicaId);
  admitPartitionRaftPeer(nullRig.leader, {
    replicaIdentity: nullRig.learner.replicaId,
    nodeId: NODE_ID,
  });
  assert.equal(await waitForCondition(() =>
    nullRig.learner.role === RAFT_ROLE.FOLLOWER &&
    nullRig.learner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.VOTER,
  WAIT_BOUND_MS), true);

  assert.equal(nullRig.learner.learnerPromotionTimer, null,
    'null admission request immediately cancels learnerPromotionTimer on voter observation');
  assert.equal(nullRig.learner.learnerPromotionWake.pendingReasons.size, 0,
    'null admission request clears learnerPromotionWake.pendingReasons');

  // Subcase B: replicaAdmissionRequest already settled as 'admitted' while still a learner,
  // then promoted to voter through real 1->3 growth-promote path.
  const admittedRig = await createPromotionSettlementRig(t, {
    partitionId: 'lp-settle-case4b',
    cadenceMs: CADENCE_MS,
  });
  admittedRig.leader.learnerFirstAdmission = true;
  admittedRig.learner.learnerFirstAdmission = true;
  admittedRig.leader.raft.startScheduling();
  await admittedRig.learner.requestReplicaAdmission(admittedRig.operation.operation_id);
  const learnerAdmitted = await waitForCondition(() =>
    admittedRig.learner.replicaAdmissionRequest?.state === 'admitted' &&
    admittedRig.learner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.LEARNER,
  WAIT_BOUND_MS);
  assert.equal(learnerAdmitted, true, JSON.stringify({
    req: admittedRig.learner.replicaAdmissionRequest,
    learnerRole: admittedRig.learner.role,
    learnerMemberRole: admittedRig.learner.raft.readStatus().memberRole,
  }));
  assert.equal(admittedRig.learner.role, RAFT_ROLE.LEARNER);

  const cohortPartnerId = 'lp-settle-case4b-r3';
  const cohortPartner = await admittedRig.addLearner(cohortPartnerId);
  cohortPartner.learnerFirstAdmission = true;
  admitPartitionRaftLearner(admittedRig.leader, {
    replicaIdentity: cohortPartnerId,
    nodeId: NODE_ID,
  });
  assert.equal(await waitForCondition(() =>
    cohortPartner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.LEARNER &&
    (admittedRig.leader.raft.readStatus().peers || []).filter((p) => p.learner === true)
      .length === 2,
  WAIT_BOUND_MS), true, 'second learner admitted for odd-parity 1->3 growth promotion');

  admittedRig.learner.learnerCatchUpCheckIntervalMs = TEST_TIMEOUT_MS;
  admittedRig.learner.cancelLearnerPromotionMonitor();
  admittedRig.learner.scheduleLearnerPromotion();
  assert.notEqual(admittedRig.learner.learnerPromotionTimer, null);
  admittedRig.learner.learnerPromotionWake.pendingReasons.add(
    PARTITION_SERVICE_LEARNER_PROMOTION_SCHEDULE_REASON.PUBLISHED_EPOCH_CHANGED,
  );
  assert.equal(admittedRig.learner.learnerPromotionWake.pendingReasons.size, 1);

  const promoteResponse = await admittedRig.handler.handleProposeGrowthPromote({
    [ReplicaOperationField.OPERATION_ID]: admittedRig.operation.operation_id,
    [ReplicaOperationField.PARTITION_ID]: admittedRig.learner.partitionId,
    [ReplicaOperationField.REPLICA_ID]: admittedRig.learner.replicaId,
    [ReplicaOperationField.SOURCE_REPLICA_ID]: cohortPartnerId,
    [ReplicaOperationField.PROMOTE_REPLICA_IDS]: [
      admittedRig.learner.replicaId,
      cohortPartnerId,
    ],
    [ReplicaOperationField.EXPECTED_BASE_CONFIG]:
      admittedRig.leader.raft.readStatus().configurationKey,
  });
  assert.equal(promoteResponse.status, ReplicaOperationResponseStatus.INITIATED,
    JSON.stringify(promoteResponse));

  assert.equal(await waitForCondition(() =>
    admittedRig.learner.role === RAFT_ROLE.FOLLOWER &&
    admittedRig.learner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.VOTER,
  WAIT_BOUND_MS), true,
  'growth promotion transitions already-admitted learner to FOLLOWER: ' +
  JSON.stringify(promoteResponse));

  assert.equal(admittedRig.learner.learnerPromotionTimer, null,
    'already-admitted follower immediately cancels learnerPromotionTimer');
  assert.equal(admittedRig.learner.learnerPromotionWake.pendingReasons.size, 0,
    'already-admitted follower clears learnerPromotionWake.pendingReasons');
});

test('shutdown control stops retry cadence and leaves learnerPromotionTimer === null ' +
  'even with pending admission', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const rig = await createPromotionSettlementRig(t, {partitionId: 'lp-settle-case5'});
  const {learner} = rig;

  await promoteWithLostReplyAndPendingAdmission(rig);

  await learner.shutdown();
  assert.equal(learner.isShutdown, true);
  assert.equal(learner.learnerPromotionTimer, null,
    'shutdown clears learnerPromotionTimer even while admission is pending');

  // Re-invoking settlement or scheduling after shutdown cannot re-arm the timer.
  await learner.settlePendingReplicaAdmissionAfterPromotion();
  learner.scheduleLearnerPromotion();
  assert.equal(learner.learnerPromotionTimer, null);

  const attemptsAfterShutdown = rig.getAdmitAttempts();
  await delay(QUIET_WINDOW_MS);
  assert.equal(learner.learnerPromotionTimer, null);
  assert.equal(rig.getAdmitAttempts(), attemptsAfterShutdown);
});

test('error-path control: checkLearnerPromotion rejecting on an already-settled follower ' +
  'does not re-arm learnerPromotionTimer', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const rig = await createPromotionSettlementRig(t, {
    partitionId: 'lp-settle-case6',
    cadenceMs: 25,
  });
  const {learner, operation} = rig;

  await learner.requestReplicaAdmission(operation.operation_id);
  assert.equal(await waitForCondition(() =>
    learner.role === RAFT_ROLE.FOLLOWER &&
    learner.replicaAdmissionRequest?.state === 'admitted',
  WAIT_BOUND_MS), true, 'follower is already settled before error-path check');
  assert.equal(learner.learnerPromotionTimer, null);

  let checkCalls = 0;
  learner.checkLearnerPromotion = async function rejectingCheck() {
    this.learnerPromotionTimer = null;
    checkCalls += 1;
    throw new Error('injected promotion check failure on settled follower');
  };

  learner.scheduleLearnerPromotion();
  assert.notEqual(learner.learnerPromotionTimer, null);

  assert.equal(await waitForCondition(() => checkCalls === 1, WAIT_BOUND_MS), true,
    'scheduled timer executes checkLearnerPromotion once');
  await delay(125);

  assert.equal(checkCalls, 1, 'rejection on settled follower triggers no retry');
  assert.equal(learner.learnerPromotionTimer, null,
    'scheduleLearnerPromotion catch handler must not re-arm timer for settled follower');
});

test('transitionLocalPromotedLearners re-arms cadence when learnerPromotionTimer is null ' +
  'and admission is still pending', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const rig = await createPromotionSettlementRig(t, {
    partitionId: 'lp-settle-case7',
    cadenceMs: 30,
  });
  const {leader, learner, handler, operation} = rig;
  leader.learnerFirstAdmission = true;
  learner.learnerFirstAdmission = true;
  leader.raft.startScheduling();
  rig.setDropNextAdmitReply(true);

  await learner.requestReplicaAdmission(operation.operation_id);
  // Hold admission unavailable immediately after the dropped initial reply so the
  // 30ms cadence cannot settle before cohort setup and handleProposeGrowthPromote.
  rig.setGatewayMode('unavailable');
  assert.equal(learner.replicaAdmissionRequest?.state, 'pending');
  assert.equal(learner.replicaAdmissionRequest?.lastOutcome, 'transport_failed');
  assert.equal(await waitForCondition(() =>
    learner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.LEARNER,
  WAIT_BOUND_MS), true, 'learner committed in Raft while admission reply dropped');

  const cohortPartnerId = 'lp-settle-case7-r3';
  const cohortPartner = await rig.addLearner(cohortPartnerId);
  cohortPartner.learnerFirstAdmission = true;
  admitPartitionRaftLearner(leader, {replicaIdentity: cohortPartnerId, nodeId: NODE_ID});
  assert.equal(await waitForCondition(() =>
    cohortPartner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.LEARNER &&
    (leader.raft.readStatus().peers || []).filter((p) => p.learner === true).length === 2 &&
    leader.raft.readStatus().confChangePending === false,
  WAIT_BOUND_MS), true, 'both learners committed for 1->3 growth promote');

  // Wait for any in-flight check to finish, then disarm the learner monitor right
  // before handleProposeGrowthPromote invokes transitionLocalPromotedLearners.
  assert.equal(await waitForCondition(() =>
    learner.learnerPromotionWake.checkInFlight === false,
  WAIT_BOUND_MS), true, 'no learner promotion check in flight before disarm');
  learner.cancelLearnerPromotionMonitor();
  assert.equal(learner.role, RAFT_ROLE.LEARNER);
  assert.equal(learner.replicaAdmissionRequest?.state, 'pending');
  assert.equal(learner.learnerPromotionTimer, null);

  const promoteResponse = await handler.handleProposeGrowthPromote({
    [ReplicaOperationField.OPERATION_ID]: operation.operation_id,
    [ReplicaOperationField.PARTITION_ID]: learner.partitionId,
    [ReplicaOperationField.REPLICA_ID]: learner.replicaId,
    [ReplicaOperationField.SOURCE_REPLICA_ID]: cohortPartnerId,
    [ReplicaOperationField.PROMOTE_REPLICA_IDS]: [learner.replicaId, cohortPartnerId],
    [ReplicaOperationField.EXPECTED_BASE_CONFIG]: leader.raft.readStatus().configurationKey,
  });
  assert.equal(promoteResponse.status, ReplicaOperationResponseStatus.INITIATED,
    JSON.stringify(promoteResponse));
  assert.equal(promoteResponse.committedVotersReached, true,
    'growth promote must reach committed voters and invoke transitionLocalPromotedLearners: ' +
    JSON.stringify(promoteResponse));
  assert.equal(learner.role, RAFT_ROLE.FOLLOWER,
    'transitionLocalPromotedLearners immediately transitions learner to FOLLOWER');
  assert.notEqual(learner.learnerPromotionTimer, null,
    'transitionLocalPromotedLearners immediately re-arms learnerPromotionTimer while pending');

  rig.setGatewayMode('ok');
  assert.equal(await waitForCondition(() =>
    learner.role === RAFT_ROLE.FOLLOWER &&
    learner.replicaAdmissionRequest?.state === 'admitted' &&
    learner.learnerPromotionTimer === null,
  WAIT_BOUND_MS), true,
  're-armed cadence settles pending admission and stops cleanly');
});

test('becomeFollower during in-flight checkLearnerPromotion re-arms pending admission ' +
  'and cancels monitor when settled', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const rig = await createPromotionSettlementRig(t, {
    partitionId: 'lp-settle-case8',
    cadenceMs: 30,
  });
  const {learner, operation} = rig;
  rig.setDropNextAdmitReply(true);

  await learner.requestReplicaAdmission(operation.operation_id);
  // Hold admission unavailable until after becomeFollower() is exercised so the
  // 30ms cadence cannot settle prematurely under scheduling contention.
  rig.setGatewayMode('unavailable');
  assert.equal(learner.replicaAdmissionRequest?.state, 'pending');
  assert.equal(learner.replicaAdmissionRequest?.lastOutcome, 'transport_failed');
  assert.equal(await waitForCondition(() =>
    learner.raft.readStatus().memberRole === COMMITTED_REPLICA_ROLE.VOTER,
  WAIT_BOUND_MS), true, 'voter committed while admission reply dropped');
  assert.equal(await waitForCondition(() =>
    learner.learnerPromotionWake.checkInFlight === false,
  WAIT_BOUND_MS), true, 'no learner promotion check in flight before becomeFollower');

  // Simulate proof-gate becomeFollower() while checkInFlight is true and timer is cleared.
  learner.role = RAFT_ROLE.LEARNER;
  learner.cancelLearnerPromotionMonitor();
  learner.learnerPromotionWake.checkInFlight = true;
  try {
    learner.becomeFollower();
  } finally {
    learner.drainLearnerPromotionWake();
  }
  assert.equal(learner.role, RAFT_ROLE.FOLLOWER);
  assert.notEqual(learner.learnerPromotionTimer, null,
    'becomeFollower must re-arm learnerPromotionTimer when admission is still pending');

  rig.setGatewayMode('ok');
  assert.equal(await waitForCondition(() =>
    learner.replicaAdmissionRequest?.state === 'admitted' &&
    learner.learnerPromotionTimer === null,
  WAIT_BOUND_MS), true, 'pending admission settles and stops cadence');

  // Calling becomeFollower again on an already-settled follower cancels any armed monitor.
  learner.scheduleLearnerPromotion();
  assert.notEqual(learner.learnerPromotionTimer, null);
  learner.becomeFollower();
  assert.equal(learner.learnerPromotionTimer, null,
    'becomeFollower on already-settled follower cancels learnerPromotionTimer');
});

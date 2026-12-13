// Real admitted multi-node SQL_TRANSACTIONS control group + dependent services-p1.
// Every replica runs real PartitionService + native raft-rs WASM + ReplicaHandler over
// real loopback transport; no fabricated Raft status, membership, release answer, or OPEN.
import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';

import {formAdmittedGroup} from './partition-admitted-group-fixture.js';
import {createLoopbackTransport, waitForCondition} from './partition-service-test-support.js';
import {withFoundingStamp} from './partition-founding-stamp.js';
import {answerCommittedOperations, committedAddOperation} from
  './committed-operation-gateway-fixture.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {SERVICE_STATUS, SERVICE_TYPE, TABLES} from '../../src/constants/index.js';
import {ReplicaHandler} from '../../src/node/replica-handler-class.js';
import {requestParticipantRelease} from '../../src/node/participant-release-client.js';
import {CDCOperation, PartitionService} from '../../src/partition/partition-service.js';
import {PARTITION_WRITE_LEADERSHIP_REFUSAL} from
  '../../src/partition/partition-service-constants.js';
import {
  participantCutoverPauseOf,
  participantReleaseAdmissionOf,
  raiseParticipantCutoverPause,
} from '../../src/partition/partition-participant-transaction-pause.js';
import {retirePartitionRaftPeer} from
  '../../src/partition/partition-service-raft-membership-administration.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_ACTION as ACTION,
  PARTICIPANT_RELEASE_ADMISSION as ADMISSION,
  PARTICIPANT_RELEASE_MISSING_FACT as MISSING_FACT,
  PARTICIPANT_RELEASE_RESULT_FIELD as RESULT_FIELD,
  PARTICIPANT_RELEASE_TRIGGER as TRIGGER,
  PARTICIPANT_RELEASE_TYPE,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {runtimeBuildProvenance} from '../../src/diagnostics/runtime-build-provenance.js';
import {SERVICES_SCHEMA} from '../../src/bootstrap/system-table-core-schema-definitions.js';
import {SQL_TRANSACTIONS_SCHEMA} from
  '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from
  '../../src/raft/raft-committed-membership-constants.js';
import {committedStampOfAnswer, durableRecordBootstrap} from
  '../../src/raft/raft-committed-membership-stamp.js';
import {
  RAFT_LEADERSHIP_TRANSFER_SUCCESSOR,
  RAFT_MEMBERSHIP_ADMISSION_OUTCOME,
} from '../../src/raft/raft-operation-port-constants.js';
import {
  COMMITTED_REPLICA_ROLE,
  projectReplicaRole,
} from '../../src/raft/raft-rs-committed-membership-read.js';
import {RAFT_RS_TRANSPORT_PROTOCOL} from '../../src/raft/raft-rs-ingress-constants.js';
import {ROLE as RAFT_RS_ROLE} from '../../src/raft/raft-rs-runtime-owner-constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {deliveryAnswerOf} from '../../src/transport/transport-semantic-outcome.js';
import {TRANSACTION_SCHEMA_ENFORCEMENT_STATE} from
  '../../src/query/distributed/distributed-transaction-schema-enforcement.js';

const CONTROL_PARTITION = INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS];
const SERVICES_PARTITION = INITIAL_PARTITION_IDS[TABLES.SERVICES];
const NODE_1 = 'evict-node-1';
const NODE_2 = 'evict-node-2';
const NODE_3 = 'evict-node-3';
const NODE_4 = 'evict-node-4';
const PRE_CANDIDATE_ROLE = RAFT_RS_ROLE[3];
const BUDGET_MS = 20000;
const TEST_TIMEOUT_MS = 60000;
const SERVICES_INSERT_SQL =
  'INSERT INTO services (service_id, service_type, node_id, partition_id, ' +
  'replica_id, status, cleanup_token, created_at, updated_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
const SERVICES_DELETE_SQL =
  'DELETE FROM services WHERE service_id = ? AND cleanup_token = ?';

function serviceRow(partitionId, [replicaId, nodeId]) {
  return {
    service_id: replicaId,
    replica_id: replicaId,
    partition_id: partitionId,
    service_type: SERVICE_TYPE.PARTITION,
    node_id: nodeId,
    status: SERVICE_STATUS.ACTIVE,
  };
}

function addressOf([replicaId, nodeId]) {
  return `${nodeId}/partition/${replicaId}`;
}

async function witnessRoleOf(service) {
  const answer = await service.raft.readCommittedMembership({
    purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.WITNESS,
  });
  return projectReplicaRole(answer, service.replicaId);
}

async function transferControlLeader(fromService, toService, cohort = []) {
  const answer = await turnChainValue(fromService.raft.transferLeadership({
    successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED,
    replicaIdentity: toService.replicaId,
  }));
  assert.ok(answer, 'transferLeadership returned a turn answer');
  assert.equal(await waitForCondition(() => {
    const leaderStatus = toService.raft.readStatus();
    if (leaderStatus.role !== RAFT_ROLE.LEADER ||
        leaderStatus.appliedIndex !== leaderStatus.lastIndex ||
        leaderStatus.commitIndex !== leaderStatus.lastIndex) {
      return false;
    }
    return cohort.every((member) => {
      const status = member.raft.readStatus();
      return status.leaderId === toService.replicaId &&
        status.term === leaderStatus.term &&
        status.appliedIndex === leaderStatus.appliedIndex &&
        status.commitIndex === status.lastIndex;
    });
  }, BUDGET_MS, 20), true,
  `${toService.replicaId} must become Raft leader and replicate its new-term no-op`);
}

function createHandlerForNode({nodeId, systemTableCache, transport, dataDir, hintFn}) {
  const cdcIntegrationService = hintFn === null ? {} : {
    sqlQueryEngine: {
      queryExecutor: {
        bootstrapTopologySnapshotOwner: {
          resolveCanonicalPartitionLeaderNodeId: (partitionId) => hintFn(partitionId),
        },
      },
    },
  };
  const handler = new ReplicaHandler({
    nodeId,
    ownerIncarnation: 1,
    systemTableCache,
    cdcIntegrationService,
    createPartitionService: (options) => new PartitionService(options),
    messageRouter: transport,
    dataDir,
  });
  handler.registerWithRouter(transport);
  return handler;
}

async function createEvictionHarness(t, {hintRef = {nodeId: NODE_3}} = {}) {
  const transport = createLoopbackTransport();
  const baseDeliver = transport.deliver.bind(transport);
  const droppedRaftAddresses = new Set();
  let dropAllControlRaft = false;
  let customDeliverWrapper = null;

  transport.deliver = function(address, payload, ...rest) {
    if (payload?.protocol === RAFT_RS_TRANSPORT_PROTOCOL &&
        payload.groupId === CONTROL_PARTITION &&
        (dropAllControlRaft || droppedRaftAddresses.has(address))) {
      return null;
    }
    if (customDeliverWrapper !== null) {
      return customDeliverWrapper(baseDeliver, address, payload, ...rest);
    }
    return baseDeliver(address, payload, ...rest);
  };

  const controlMembers = [
    [`${CONTROL_PARTITION}-r1`, NODE_1],
    [`${CONTROL_PARTITION}-r2`, NODE_2],
    [`${CONTROL_PARTITION}-r3`, NODE_3],
  ];
  const controlGroup = await formAdmittedGroup({
    partitionId: CONTROL_PARTITION,
    members: controlMembers,
    tempPrefix: 'evicted-control-owner-',
    budgetMs: BUDGET_MS,
    transport,
    serviceOptions: {
      tableId: TABLES.SQL_TRANSACTIONS,
      tableName: TABLES.SQL_TRANSACTIONS,
      schema: SQL_TRANSACTIONS_SCHEMA,
    },
  });
  const servicesGroup = await formAdmittedGroup({
    partitionId: SERVICES_PARTITION,
    members: [[`${SERVICES_PARTITION}-r1`, NODE_1]],
    tempPrefix: 'evicted-control-services-',
    budgetMs: BUDGET_MS,
    transport,
    serviceOptions: {
      tableId: TABLES.SERVICES,
      tableName: TABLES.SERVICES,
      schema: SERVICES_SCHEMA,
    },
  });

  const [r1, r2, r3] = controlGroup.services;
  const [services] = servicesGroup.services;
  const extraServices = [];
  const handlers = new Map();
  const dataDir = path.dirname(controlGroup.dbFileOf(controlMembers[0]));
  const extraCaches = [];

  t.after(async () => {
    customDeliverWrapper = null;
    dropAllControlRaft = true;
    for (const handler of handlers.values()) {
      await handler.participantReleaseRecovery.shutdown();
      handler.unregisterFromRouter(transport);
    }
    for (const svc of extraServices) {
      await svc.shutdown();
    }
    await servicesGroup.dispose();
    await controlGroup.dispose();
  });

  const handlerSpecs = [
    [NODE_1, r1.systemTableCache, (pid) => (pid === CONTROL_PARTITION ? hintRef.nodeId : null)],
    [NODE_2, r2.systemTableCache, null],
    [NODE_3, r3.systemTableCache, null],
  ];
  for (const [nodeId, sysCache, hintFn] of handlerSpecs) {
    const handler = createHandlerForNode({
      nodeId,
      systemTableCache: sysCache,
      transport,
      dataDir,
      hintFn,
    });
    await handler.participantReleaseRecovery.shutdown();
    handlers.set(nodeId, handler);
  }
  handlers.get(NODE_1).localServices.set(r1.replicaId, r1);
  handlers.get(NODE_1).localServices.set(services.replicaId, services);
  handlers.get(NODE_2).localServices.set(r2.replicaId, r2);
  handlers.get(NODE_3).localServices.set(r3.replicaId, r3);

  await transferControlLeader(r1, r3, [r1, r2, r3]);

  const build = await runtimeBuildProvenance();
  assert.equal(build.state, 'measured', build.reason);

  const releaseOperatorOn = (nodeId, partitionId) =>
    handlers.get(nodeId).participantReleaseRecovery.releaseOperator({
      partitionId,
      targetBuildDigest: build.digest,
      deadlineAtMs: handlers.get(nodeId).timeSource.now() + BUDGET_MS,
    });

  const releaseExistingOriginOn = (nodeId, partitionId) =>
    requestParticipantRelease(handlers.get(nodeId), {
      partitionId,
      nodeId,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.EXISTING_ORIGIN,
      deadlineAtMs: handlers.get(nodeId).timeSource.now() + BUDGET_MS,
    });

  assert.equal((await releaseOperatorOn(NODE_3, CONTROL_PARTITION)).outcome, OUTCOME.CUT_OVER);
  assert.equal((await releaseOperatorOn(NODE_1, SERVICES_PARTITION)).outcome, OUTCOME.CUT_OVER);

  async function admitControlVoter(leader, replicaId, targetNodeId, {
    updateNode1Cache = true,
  } = {}) {
    const member = [replicaId, targetNodeId];
    const addOp = committedAddOperation(CONTROL_PARTITION, member);
    const allLive = [...controlGroup.services, ...extraServices].filter((s) => !s.isShutdown);
    for (const svc of allLive) {
      answerCommittedOperations(svc, [addOp]);
    }
    const stamp = committedStampOfAnswer(await leader.raft.readCommittedMembership({
      purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP,
    }));
    assert.ok(stamp, 'leader must serve committed-membership bootstrap stamp');

    const visibleMembers = [
      ...controlMembers,
      ...extraServices.map((s) => [s.replicaId, s.nodeId]),
      member,
    ];
    const cache = new SystemTableCache();
    cache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.INSERT, {
      partition_id: CONTROL_PARTITION,
      replica_count: visibleMembers.length,
    });
    for (const row of visibleMembers) {
      cache.applySystemTableChange(
        TABLES.SERVICES, CDCOperation.INSERT, serviceRow(CONTROL_PARTITION, row));
    }
    extraCaches.push(cache);

    const replica = new PartitionService(withFoundingStamp({
      partitionId: CONTROL_PARTITION,
      replicaId,
      replicaIds: visibleMembers.map(([id]) => id),
      peerAddresses: visibleMembers.map(addressOf),
      nodeId: targetNodeId,
      dbPath: path.join(dataDir, `${replicaId}.db`),
      transport,
      systemTableCache: cache,
      tableId: TABLES.SQL_TRANSACTIONS,
      tableName: TABLES.SQL_TRANSACTIONS,
      schema: SQL_TRANSACTIONS_SCHEMA,
      deferElection: true,
      bootstrapMembership: stamp,
    }));
    answerCommittedOperations(replica, [addOp]);
    extraServices.push(replica);
    await replica.initialize();

    for (const svc of allLive) {
      if (!updateNode1Cache && svc.nodeId === NODE_1) continue;
      svc.systemTableCache.applySystemTableChange(
        TABLES.SERVICES, CDCOperation.INSERT, serviceRow(CONTROL_PARTITION, member));
    }
    if (!handlers.has(targetNodeId)) {
      const handler = createHandlerForNode({
        nodeId: targetNodeId,
        systemTableCache: cache,
        transport,
        dataDir,
        hintFn: null,
      });
      await handler.participantReleaseRecovery.shutdown();
      handlers.set(targetNodeId, handler);
    }
    handlers.get(targetNodeId).localServices.set(replicaId, replica);

    const request = await replica.requestReplicaAdmission(addOp.operation_id);
    assert.equal(
      ['in_flight', 'proposed', 'already_member'].includes(request.lastOutcome),
      true,
      `leader must accept ${replicaId} admission (${request.lastOutcome})`,
    );
    replica.startElection();
    assert.equal(await waitForCondition(() => {
      const status = leader.raft.readStatus();
      return status.followerProgress[replicaId] === status.commitIndex;
    }, BUDGET_MS, 20), true, `${replicaId} must catch up to leader commitIndex`);
    await replica.driveReplicaAdmission();
    assert.equal(request.state, 'admitted');
    return replica;
  }

  async function replaceNode1WithNode4({dropRaftToNode1 = false, releaseNewCohort = true} = {}) {
    const r4 = await admitControlVoter(r3, `${CONTROL_PARTITION}-r4`, NODE_4);
    if (dropRaftToNode1) {
      droppedRaftAddresses.add(addressOf([r1.replicaId, NODE_1]));
    }
    const retired = await retirePartitionRaftPeer(r3, r1.replicaId);
    assert.equal(retired.outcome, RAFT_MEMBERSHIP_ADMISSION_OUTCOME.PROPOSED,
      JSON.stringify(retired));
    const survivors = [r2, r3, r4];
    assert.equal(await waitForCondition(async () => {
      for (const member of survivors) {
        const status = member.raft.readStatus();
        if (status.appliedIndex !== status.lastIndex ||
            status.commitIndex !== status.lastIndex) {
          return false;
        }
        const ans = await member.raft.readCommittedMembership({
          purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.WITNESS,
        });
        if (projectReplicaRole(ans, r1.replicaId) !== COMMITTED_REPLICA_ROLE.ABSENT) return false;
        if (projectReplicaRole(ans, r4.replicaId) !== COMMITTED_REPLICA_ROLE.VOTER) return false;
      }
      return true;
    }, BUDGET_MS, 20), true, '{node-2, node-3, node-4} must commit RemoveNode(r1)');

    if (dropRaftToNode1) {
      assert.equal(await waitForCondition(() => {
        const status = r1.raft.readStatus();
        return status.role === PRE_CANDIDATE_ROLE && status.leaderAddress === null;
      }, BUDGET_MS, 25), true,
      'evicted node-1 without RemoveNode must time out into leaderless PreCandidate');
      assert.equal(await witnessRoleOf(r1), COMMITTED_REPLICA_ROLE.VOTER,
        'unapplied RemoveNode leaves stale local confState VOTER on node-1');
      assert.equal(r1.raft.readStatus().memberRole, COMMITTED_REPLICA_ROLE.VOTER);
    } else {
      assert.equal(await waitForCondition(async () =>
        (await witnessRoleOf(r1)) === COMMITTED_REPLICA_ROLE.ABSENT, BUDGET_MS, 20), true,
      'node-1 must apply RemoveNode(r1) to COMMITTED_REPLICA_ROLE.ABSENT');
      assert.equal(r1.raft.readStatus().memberRole, COMMITTED_REPLICA_ROLE.ABSENT);
    }

    if (releaseNewCohort) {
      const reopened = await releaseOperatorOn(NODE_3, CONTROL_PARTITION);
      assert.equal(reopened.outcome, OUTCOME.CUT_OVER, JSON.stringify(reopened));
      assert.equal(reopened.census.length, 3);
      assert.equal(participantCutoverPauseOf(r3), null);
    }
    assert.equal(r1.isShutdown, false, 'evicted r1 remains alive in handler1.localServices');
    assert.strictEqual(handlers.get(NODE_1).localServices.get(r1.replicaId), r1);
    return r4;
  }

  return {
    transport,
    controlGroup,
    servicesGroup,
    r1,
    r2,
    r3,
    services,
    handlers,
    build,
    hintRef,
    droppedRaftAddresses,
    setDropAllControlRaft(value) {
      dropAllControlRaft = value;
    },
    setDeliverWrapper(fn) {
      customDeliverWrapper = fn;
    },
    releaseOperatorOn,
    releaseExistingOriginOn,
    admitControlVoter,
    replaceNode1WithNode4,
  };
}

function recordControlReleaseTraffic(harness) {
  const actions = [];
  const releases = [];
  harness.setDeliverWrapper(async (baseDeliver, address, payload, ...rest) => {
    if (payload?.type === PARTICIPANT_RELEASE_TYPE &&
        payload.partitionId === CONTROL_PARTITION) {
      actions.push({address, action: payload.action, replicaId: payload.replicaId ?? null});
    }
    const response = await baseDeliver(address, payload, ...rest);
    if (payload?.type === PARTICIPANT_RELEASE_TYPE &&
        payload.partitionId === CONTROL_PARTITION &&
        payload.action === ACTION.RELEASE) {
      releases.push({
        address,
        answer: deliveryAnswerOf(response)?.[RESULT_FIELD] ?? null,
      });
    }
    return response;
  });
  return {actions, releases};
}

test('Witness 1A (applied ABSENT eviction): dependent ignores retired ABSENT local replica and verifies OPEN control read-only',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const harness = await createEvictionHarness(t);
    const r4 = await harness.replaceNode1WithNode4({dropRaftToNode1: false});

    // Subcase 1A-i: right after RemoveNode(r1) applies locally, raft-0.7.0 may retain
    // stale leaderAddress=node-3 on ABSENT r1; transfer leadership to node-4 and prove
    // handler1 excludes ABSENT r1 completely (routes directly to node-4, zero calls to node-3).
    await transferControlLeader(harness.r3, r4, [harness.r2, harness.r3, r4]);
    assert.equal((await harness.releaseOperatorOn(NODE_4, CONTROL_PARTITION)).outcome,
      OUTCOME.CUT_OVER);
    harness.hintRef.nodeId = NODE_4;
    const traffic1 = recordControlReleaseTraffic(harness);
    raiseParticipantCutoverPause(harness.services);
    const answer1 = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(answer1.outcome, OUTCOME.CUT_OVER, JSON.stringify(answer1));
    assert.equal(traffic1.releases.some((r) => r.address === `${NODE_3}/service/replica-handler`),
      false, 'retired ABSENT replica stale leaderAddress must not be used');
    assert.equal(traffic1.actions.some((a) => a.action === ACTION.PAUSE), false,
      'OPEN control leader on node-4 must not be paused during dependent check');

    // Subcase 1A-ii: reopen evicted ABSENT r1 from durable storage (leaderAddress === null,
    // WITNESS role === ABSENT, alive in handler1.localServices).
    harness.setDeliverWrapper(null);
    const reopenedR1 = new PartitionService(withFoundingStamp({
      partitionId: CONTROL_PARTITION,
      replicaId: harness.r1.replicaId,
      replicaIds: [harness.r1.replicaId, harness.r2.replicaId, harness.r3.replicaId, r4.replicaId],
      peerAddresses: [
        addressOf([harness.r1.replicaId, NODE_1]),
        addressOf([harness.r2.replicaId, NODE_2]),
        addressOf([harness.r3.replicaId, NODE_3]),
        addressOf([r4.replicaId, NODE_4]),
      ],
      nodeId: NODE_1,
      dbPath: harness.controlGroup.dbFileOf([harness.r1.replicaId, NODE_1]),
      transport: harness.transport,
      systemTableCache: harness.r1.systemTableCache,
      tableId: TABLES.SQL_TRANSACTIONS,
      tableName: TABLES.SQL_TRANSACTIONS,
      schema: SQL_TRANSACTIONS_SCHEMA,
      bootstrapMembership: durableRecordBootstrap(),
    }));
    await harness.r1.shutdown();
    harness.controlGroup.services[0] = reopenedR1;
    await reopenedR1.initialize();
    harness.handlers.get(NODE_1).localServices.set(reopenedR1.replicaId, reopenedR1);
    assert.equal(await witnessRoleOf(reopenedR1), COMMITTED_REPLICA_ROLE.ABSENT);
    assert.equal(reopenedR1.raft.readStatus().memberRole, COMMITTED_REPLICA_ROLE.ABSENT);
    assert.equal(reopenedR1.raft.readStatus().leaderAddress, null);

    const traffic2 = recordControlReleaseTraffic(harness);
    raiseParticipantCutoverPause(harness.services);
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.CLOSED);

    const answer2 = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(answer2.outcome, OUTCOME.CUT_OVER, JSON.stringify(answer2));
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);
    assert.equal(participantCutoverPauseOf(r4), null,
      'OPEN control leader on node-4 must remain unpaused');
    assert.ok(traffic2.actions.some((a) => a.action === ACTION.INSPECT),
      'read-only INSPECT verified control cohort');
    assert.equal(traffic2.actions.some((a) => a.action === ACTION.PAUSE), false,
      'OPEN control cohort must not be paused during dependent check');
    assert.equal(reopenedR1.isShutdown, false,
      'evicted control replica is still live in handler1.localServices');
  });

test('Witness 1B (exact live GCP unapplied-RemoveNode eviction): PreCandidate stale-VOTER on node-1 still discovers node-3',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const harness = await createEvictionHarness(t);
    await harness.replaceNode1WithNode4({dropRaftToNode1: true});

    // Subcase 1: canonical routing hint names node-3.
    const traffic = recordControlReleaseTraffic(harness);
    raiseParticipantCutoverPause(harness.services);
    const answer = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(answer.outcome, OUTCOME.CUT_OVER, JSON.stringify(answer));
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);
    assert.equal(participantCutoverPauseOf(harness.r3), null);
    assert.equal(traffic.actions.some((a) => a.action === ACTION.PAUSE), false,
      'OPEN control leader must not be paused on read-only check');

    // Subcase 2: canonical hint is null -> falls back to remote peer discovery hints without deadlock.
    harness.hintRef.nodeId = null;
    raiseParticipantCutoverPause(harness.services);
    const answerNoHint = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(answerNoHint.outcome, OUTCOME.CUT_OVER, JSON.stringify(answerNoHint));
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);
    assert.equal(harness.r1.isShutdown, false);
  });

test('Witness 2: dependent services-p1 releases and commits SQL cleanup BEFORE evicted control replica is shut down',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const harness = await createEvictionHarness(t);
    const seeded = await harness.services.executeQuery(SERVICES_INSERT_SQL, [
      harness.r1.replicaId, 'partition', NODE_1, CONTROL_PARTITION,
      harness.r1.replicaId, 'removing', 'cleanup-evicted-r1', 1, 1,
    ]);
    assert.equal(seeded.success, true, JSON.stringify(seeded));

    await harness.replaceNode1WithNode4({dropRaftToNode1: true});

    raiseParticipantCutoverPause(harness.services);
    const blocked = await harness.services.executeQuery(SERVICES_DELETE_SQL, [
      harness.r1.replicaId, 'cleanup-evicted-r1',
    ]);
    assert.equal(blocked.success, false);
    assert.equal(blocked.failureCode, PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);

    const released = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(released.outcome, OUTCOME.CUT_OVER, JSON.stringify(released));
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);

    // Evicted r1 is STILL alive & registered in handler1.localServices before cleanup commits.
    assert.equal(harness.r1.isShutdown, false);
    assert.strictEqual(harness.handlers.get(NODE_1).localServices.get(harness.r1.replicaId),
      harness.r1);

    const cleanup = await harness.services.executeQuery(SERVICES_DELETE_SQL, [
      harness.r1.replicaId, 'cleanup-evicted-r1',
    ]);
    assert.equal(cleanup.success, true, JSON.stringify(cleanup));
    assert.equal(cleanup.changes, 1);
    assert.equal(harness.services.db.prepare(
      'SELECT service_id FROM services WHERE service_id = ?',
    ).get(harness.r1.replicaId), undefined);

    // Only after SQL cleanup commits do we shut down and remove the evicted control replica.
    await harness.r1.shutdown();
    harness.handlers.get(NODE_1).localServices.delete(harness.r1.replicaId);
    assert.equal(harness.r1.isShutdown, true);
  });

test('Witness 3: 2/3 live OPEN quorum authorizes dependent release without pausing control AND genuinely leaderless cohort fails closed',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const harness = await createEvictionHarness(t);

    // 3B first (before total isolation): r1 is STILL a committed voter in {r1, r2, r3},
    // isolated from Raft heartbeats so r1 times out into leaderless PreCandidate while
    // node-3 remains healthy OPEN leader with live OPEN follower node-2 (2/3 quorum).
    // Prospective contract refinement (rolling-restart 7aef0183a / 3cf5a1731): an
    // already-OPEN sql_transactions-p1 with sourceCohortComplete authorizes dependent
    // EXISTING_ORIGIN release from a live 2/3 OPEN quorum without waiting on 1
    // partitioned minority voter or destructively pausing OPEN control. Witness 3A
    // (quorum lost / leaderless), Witness 5 (leadership transfer / control loss
    // mid-release), and hard veto cases (BUILD_MISMATCH, origin/schema drift, synced
    // paused follower, blocking topology, newer term/leader) remain strictly fail-closed.
    harness.droppedRaftAddresses.add(addressOf([harness.r1.replicaId, NODE_1]));
    assert.equal(await waitForCondition(() => {
      const status = harness.r1.raft.readStatus();
      return status.role === PRE_CANDIDATE_ROLE && status.leaderAddress === null;
    }, BUDGET_MS, 25), true, 'active voter r1 enters leaderless PreCandidate');
    assert.equal(harness.r3.raft.readStatus().role, RAFT_ROLE.LEADER,
      'node-3 keeps quorum leadership with node-2');
    assert.equal(participantCutoverPauseOf(harness.r3), null);

    const traffic = recordControlReleaseTraffic(harness);
    raiseParticipantCutoverPause(harness.services);
    const quorumAnswer = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(quorumAnswer.outcome, OUTCOME.CUT_OVER, JSON.stringify(quorumAnswer));
    assert.ok(traffic.actions.some((a) => a.action === ACTION.INSPECT),
      'OPEN control leader ran read-only INSPECT over its live quorum');
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);
    assert.equal(traffic.actions.some((a) => a.action === ACTION.PAUSE), false,
      `partitioned minority voter must NOT destructively pause OPEN control leader: ${JSON.stringify(traffic.actions)}`);
    assert.equal(participantCutoverPauseOf(harness.r3), null,
      'OPEN control leader stays unpaused when minority voter is partitioned');
    assert.equal(participantReleaseAdmissionOf(harness.r3).state, ADMISSION.OPEN);

    // 3A: genuinely leaderless current cohort (isolate all control Raft traffic so node-3 steps down).
    harness.setDropAllControlRaft(true);
    assert.equal(await waitForCondition(() =>
      harness.controlGroup.services.every((s) =>
        s.raft.readStatus().role !== RAFT_ROLE.LEADER), BUDGET_MS, 25), true,
    'all three control voters must become leaderless');

    raiseParticipantCutoverPause(harness.services);
    const leaderlessAnswer = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(leaderlessAnswer.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(leaderlessAnswer));
    assert.equal(leaderlessAnswer.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.CLOSED);
    const refusedWriteLeaderless = await harness.services.executeQuery(SERVICES_INSERT_SQL, [
      'refused-none', 'partition', NODE_1, SERVICES_PARTITION, 'refused-none',
      'active', null, 1, 1,
    ]);
    assert.equal(refusedWriteLeaderless.success, false);
    assert.equal(refusedWriteLeaderless.failureCode,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);
  });

test('Witness 4: stale topology leader hint cannot authorize release and must redirect to real leader proof',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const harness = await createEvictionHarness(t);
    const r4 = await harness.replaceNode1WithNode4({dropRaftToNode1: false});

    // 4B-1: stale hint points to follower node-2 while node-3 is genuine leader.
    harness.hintRef.nodeId = NODE_2;
    const traffic1 = recordControlReleaseTraffic(harness);
    raiseParticipantCutoverPause(harness.services);
    const viaFollowerHint = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(viaFollowerHint.outcome, OUTCOME.CUT_OVER, JSON.stringify(viaFollowerHint));
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);
    assert.equal(traffic1.releases[0]?.address, `${NODE_2}/service/replica-handler`);
    assert.equal(traffic1.releases[0]?.answer?.outcome, OUTCOME.NOT_LEADER,
      'stale follower hint itself refuses with NOT_LEADER (zero authority from hint)');
    const proofFromLeader = traffic1.releases.find((r) =>
      r.address === `${NODE_3}/service/replica-handler` && r.answer?.outcome === OUTCOME.CUT_OVER);
    assert.ok(proofFromLeader, 'release succeeds only after fresh proof from real leader node-3');
    assert.equal(proofFromLeader.answer.census.length, 3);
    assert.ok(proofFromLeader.answer.census.every((facts) =>
      facts.origin !== null &&
      facts.queryCensus?.enforcement?.state === TRANSACTION_SCHEMA_ENFORCEMENT_STATE.ENFORCED));

    // 4B-2: stale hint points to evicted ABSENT node-1 itself -> refuses NOT_LEADER, redirects via peers to node-3.
    harness.hintRef.nodeId = NODE_1;
    const traffic2 = recordControlReleaseTraffic(harness);
    raiseParticipantCutoverPause(harness.services);
    const viaEvictedSelfHint = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(viaEvictedSelfHint.outcome, OUTCOME.CUT_OVER, JSON.stringify(viaEvictedSelfHint));
    assert.equal(traffic2.releases[0]?.address, `${NODE_1}/service/replica-handler`);
    assert.equal(traffic2.releases[0]?.answer?.outcome, OUTCOME.NOT_LEADER,
      'evicted node-1 stale self-hint refuses with NOT_LEADER');
    assert.ok(traffic2.releases.some((r) =>
      r.address === `${NODE_3}/service/replica-handler` && r.answer?.outcome === OUTCOME.CUT_OVER),
    'redirected control proof comes from real leader node-3');

    // 4A: isolate {node-2, node-3, node-4} so NO current leader exists anywhere -> stale hints cannot authorize!
    harness.setDeliverWrapper(null);
    harness.setDropAllControlRaft(true);
    assert.equal(await waitForCondition(() =>
      [harness.r2, harness.r3, r4].every((s) =>
        s.raft.readStatus().role !== RAFT_ROLE.LEADER), BUDGET_MS, 25), true,
    'control cohort becomes completely leaderless');

    for (const staleHint of [NODE_1, NODE_2]) {
      harness.hintRef.nodeId = staleHint;
      raiseParticipantCutoverPause(harness.services);
      const refused = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
      assert.equal(refused.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(refused));
      assert.equal(refused.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
      assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.CLOSED);
    }
  });

test('Witness 5: leadership change or loss between initial and final control gates remains fenced',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    // 5B: leadership transfers from node-3 to node-4 mid-release -> final gate re-verifies new leader/term.
    const harness = await createEvictionHarness(t);
    const r4 = await harness.replaceNode1WithNode4({dropRaftToNode1: false});
    const termBefore = harness.r3.raft.readStatus().term;

    const pauseEntered = Promise.withResolvers();
    const pauseContinue = Promise.withResolvers();
    const controlReleaseAnswers = [];
    let heldOnce = false;
    harness.setDeliverWrapper(async (baseDeliver, address, payload, ...rest) => {
      const response = await baseDeliver(address, payload, ...rest);
      if (payload?.type === PARTICIPANT_RELEASE_TYPE &&
          payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.RELEASE) {
        controlReleaseAnswers.push({
          address,
          answer: deliveryAnswerOf(response)?.[RESULT_FIELD] ?? null,
        });
      }
      if (!heldOnce && payload?.type === PARTICIPANT_RELEASE_TYPE &&
          payload.partitionId === SERVICES_PARTITION &&
          payload.action === ACTION.PAUSE) {
        heldOnce = true;
        pauseEntered.resolve();
        await pauseContinue.promise;
      }
      return response;
    });

    raiseParticipantCutoverPause(harness.services);
    const inFlight = harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    await pauseEntered.promise;
    assert.ok(controlReleaseAnswers.some((entry) =>
      entry.address === `${NODE_3}/service/replica-handler` &&
      entry.answer?.outcome === OUTCOME.CUT_OVER),
    'initial control gate verified node-3 before dependent PAUSE');

    // Transfer leadership to node-4 while hintRef STILL points to old leader node-3!
    await transferControlLeader(harness.r3, r4, [harness.r2, harness.r3, r4]);
    const termAfter = r4.raft.readStatus().term;
    assert.ok(termAfter > termBefore, 'leadership transfer advances consensus term');
    pauseContinue.resolve();

    const migrated = await inFlight;
    assert.equal(migrated.outcome, OUTCOME.CUT_OVER, JSON.stringify(migrated));
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);
    const finalNode4Proof = controlReleaseAnswers.findLast((entry) =>
      entry.address === `${NODE_4}/service/replica-handler` &&
      entry.answer?.outcome === OUTCOME.CUT_OVER);
    assert.ok(finalNode4Proof,
      `final control gate must verify new leader node-4: ${JSON.stringify(controlReleaseAnswers)}`);
    assert.ok(finalNode4Proof.answer.census.every((facts) =>
      facts.leaderReplicaId === r4.replicaId && facts.membership.term === termAfter),
    'final control proof reflects the fresh post-transfer leader and term');

    // 5A: control authority is lost completely mid-release -> zero RESUME, stays CLOSED.
    harness.hintRef.nodeId = NODE_4;
    const pauseEnteredLoss = Promise.withResolvers();
    const pauseContinueLoss = Promise.withResolvers();
    let dependentResumes = 0;
    let heldLoss = false;
    harness.setDeliverWrapper(async (baseDeliver, address, payload, ...rest) => {
      if (payload?.type === PARTICIPANT_RELEASE_TYPE &&
          payload.partitionId === SERVICES_PARTITION &&
          payload.action === ACTION.RESUME) {
        dependentResumes += 1;
      }
      const response = await baseDeliver(address, payload, ...rest);
      if (!heldLoss && payload?.type === PARTICIPANT_RELEASE_TYPE &&
          payload.partitionId === SERVICES_PARTITION &&
          payload.action === ACTION.PAUSE) {
        heldLoss = true;
        pauseEnteredLoss.resolve();
        await pauseContinueLoss.promise;
      }
      return response;
    });

    raiseParticipantCutoverPause(harness.services);
    const lostAttempt = harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    await pauseEnteredLoss.promise;
    await Promise.all([r4.shutdown(), harness.r2.shutdown()]);
    pauseContinueLoss.resolve();

    const lostAnswer = await lostAttempt;
    assert.equal(lostAnswer.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(lostAnswer));
    assert.equal(lostAnswer.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
    assert.equal(dependentResumes, 0,
      'final control loss must prevent any dependent RESUME');
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.CLOSED);
  });

test('Witness 6: same-node replacement replica is never confused with its retired ABSENT predecessor',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const harness = await createEvictionHarness(t);

    // Admit fresh replacement sql_transactions-p1-r4 ON NODE_1 (same physical node as retired r1),
    // with retired r1 already inserted FIRST in handler1.localServices!
    const r4 = await harness.admitControlVoter(harness.r3, `${CONTROL_PARTITION}-r4`, NODE_1);
    const keys = [...harness.handlers.get(NODE_1).localServices.keys()]
      .filter((key) => key.startsWith(`${CONTROL_PARTITION}-`));
    assert.deepEqual(keys, [harness.r1.replicaId, r4.replicaId],
      'retired predecessor r1 precedes replacement r4 in handler1.localServices');

    const retired = await retirePartitionRaftPeer(harness.r3, harness.r1.replicaId);
    assert.equal(retired.outcome, RAFT_MEMBERSHIP_ADMISSION_OUTCOME.PROPOSED);
    assert.equal(await waitForCondition(async () =>
      (await witnessRoleOf(harness.r1)) === COMMITTED_REPLICA_ROLE.ABSENT &&
      (await witnessRoleOf(r4)) === COMMITTED_REPLICA_ROLE.VOTER, BUDGET_MS, 20), true,
    'r1 must become ABSENT while same-node replacement r4 is committed VOTER');
    assert.equal(harness.r1.raft.readStatus().memberRole, COMMITTED_REPLICA_ROLE.ABSENT);
    assert.equal(r4.raft.readStatus().memberRole, COMMITTED_REPLICA_ROLE.VOTER);

    // 6A-1: Transfer leadership to same-node replacement r4 on node-1.
    await transferControlLeader(harness.r3, r4, [harness.r2, harness.r3, r4]);
    const releaseR4 = await harness.releaseOperatorOn(NODE_1, CONTROL_PARTITION);
    assert.equal(releaseR4.outcome, OUTCOME.CUT_OVER, JSON.stringify(releaseR4));
    assert.equal(releaseR4.census.length, 3);
    assert.ok(releaseR4.census.some((facts) => facts.generation.replicaId === r4.replicaId));
    assert.ok(releaseR4.census.every((facts) =>
      facts.generation.replicaId !== harness.r1.replicaId));

    harness.hintRef.nodeId = null;
    const sameNodeTraffic = recordControlReleaseTraffic(harness);
    raiseParticipantCutoverPause(harness.services);
    const viaSameNodeLeader = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(viaSameNodeLeader.outcome, OUTCOME.CUT_OVER, JSON.stringify(viaSameNodeLeader));
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);
    assert.equal(sameNodeTraffic.releases.every((r) =>
      r.address === `${NODE_1}/service/replica-handler`), true,
    `same-node replacement leader r4 must be selected directly without retired r1 stale hint: ${JSON.stringify(sameNodeTraffic.releases)}`);
    harness.setDeliverWrapper(null);

    // 6A-2: Transfer leadership back to node-3 so same-node replacement r4 is committed follower.
    await transferControlLeader(r4, harness.r3, [harness.r2, harness.r3, r4]);
    const releaseNode3 = await harness.releaseOperatorOn(NODE_3, CONTROL_PARTITION);
    assert.equal(releaseNode3.outcome, OUTCOME.CUT_OVER, JSON.stringify(releaseNode3));
    raiseParticipantCutoverPause(harness.services);
    const viaSameNodeFollower = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(viaSameNodeFollower.outcome, OUTCOME.CUT_OVER,
      JSON.stringify(viaSameNodeFollower));
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.OPEN);

    // 6B: Retired r1 is ABSENT while replacement r4 and cohort are genuinely leaderless -> refused!
    harness.setDropAllControlRaft(true);
    assert.equal(await waitForCondition(() =>
      [r4, harness.r2, harness.r3].every((s) =>
        s.raft.readStatus().role !== RAFT_ROLE.LEADER &&
        s.raft.readStatus().leaderAddress === null), BUDGET_MS, 25), true,
    'replacement cohort {r4, r2, r3} becomes genuinely leaderless');

    harness.hintRef.nodeId = NODE_3;
    raiseParticipantCutoverPause(harness.services);
    const leaderlessReplacement = await harness.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(leaderlessReplacement.outcome, OUTCOME.UNAVAILABLE,
      JSON.stringify(leaderlessReplacement));
    assert.equal(leaderlessReplacement.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
    assert.equal(participantReleaseAdmissionOf(harness.services).state, ADMISSION.CLOSED);
  });

// Real production-owner witnesses for the Restart #6 (33dcb794f) progress
// defects around retired-member fencing and 4-voter recovery:
// 1. Defect A: 4-voter group (targetReplicaCount = 3) retires a committed
//    excluded voter directly (4 -> 3) instead of deadlocking trying to promote
//    a 5th voter, retires any surplus learner first, handles 4-node-only direct
//    retirement truthfully without fake targets, and settles publication.
// 2. Defect B: Committed excluded source voter is never abandoned after target
//    supersession even when the source node restarts with live transport.
// 3. Defect C: createParticipantReleaseRecovery wakes unpaused leaders and
//    refused cutovers (STALE / HOSTED_REPLICA) whenever unfinished committed
//    membership recovery exists, and wakes sql_transactions-p1 on STALE or
//    HOSTED_REPLICA control refusal.
// 4. Defect D: applyPartitionMembershipRecoveryCommand triggers immediate local
//    fence teardown via afterCommit; receiveParticipantRelease returns
//    UNAVAILABLE (HOSTED_REPLICA / RETIRED_MEMBER_FENCED) instead of STALE;
//    requestTrackedPartitionLeaderHandoff returns NOT_APPLICABLE /
//    REPLICA_NOT_TRACKED (NOT_FOUND on STEP_DOWN_REPLICA) for fenced replicas.
// 5. Defect E: QueryExecutor quarantines RETIRED_MEMBER_FENCED addresses on
//    delivery reply (markTemporarilyUnroutableAddress + session clear + repair)
//    so subsequent writes and reads immediately skip the fenced replica.
import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';

import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {createLoopbackTransport, waitForCondition} from
  '../partition/partition-service-test-support.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  COLUMN, NODE_STATE, SERVICE_STATUS, SERVICE_TYPE, STATE, TABLES,
} from '../../src/constants/index.js';
import {
  INITIAL_PARTITION_IDS, NODE_ENDPOINTS_SCHEMA, SQL_TRANSACTIONS_SCHEMA,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {runtimeBuildProvenance} from '../../src/diagnostics/runtime-build-provenance.js';
import {ReplicaHandler} from '../../src/node/replica-handler-class.js';
import {
  REPLICA_HANDLER_LEADER_HANDOFF_BRANCH,
  REPLICA_HANDLER_LEADER_HANDOFF_STATE,
} from '../../src/node/replica-handler-leader-handoff-methods.js';
import {
  planAutonomousPermanentLossRecovery,
} from '../../src/node/replica-handler-membership-recovery-decision.js';
import {
  hasUnpublishedCompletedMembershipRecovery,
  reconcileCompletedMembershipRecoveryPublications,
} from '../../src/node/replica-handler-membership-recovery-publication.js';
import {receiveParticipantRelease} from
  '../../src/node/replica-handler-participant-release.js';
import {createParticipantReleaseRecovery} from
  '../../src/node/replica-handler-release-recovery.js';
import {
  CDCOperation, PartitionService,
} from '../../src/partition/partition-service.js';
import {
  applyPartitionMembershipRecoveryCommand,
  deriveCanonicalPeerIdString,
  isLocalReplicaExcludedFenced,
  isPeerExcludedInGroup,
  markLocalReplicaExcludedFence,
  reconcileLocalExcludedFenceAfterMembershipChange,
  recordPartitionMemberBinding,
  stagePartitionMembershipRecoveryIntent,
} from '../../src/partition/partition-membership-recovery.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR as RECOVERY_ERROR,
  PARTITION_MEMBERSHIP_RECOVERY_STAGE as RECOVERY_STAGE,
  PARTITION_MEMBERSHIP_RECOVERY_TYPE,
} from '../../src/partition/partition-membership-recovery-constants.js';
import {
  admitPartitionRaftLearner,
  readPartitionCommittedMembership,
} from '../../src/partition/partition-service-raft-membership-administration.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_ACTION as ACTION,
  PARTICIPANT_RELEASE_MISSING_FACT as MISSING_FACT,
  PARTICIPANT_RELEASE_TYPE,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {
  participantCutoverPauseOf,
  raiseParticipantCutoverPause,
} from '../../src/partition/partition-participant-transaction-pause.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
  COMMITTED_MEMBERSHIP_READ_PURPOSE,
} from '../../src/raft/raft-committed-membership-constants.js';
import {
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) {
  config.initialize();
}

const CONTROL_PARTITION = INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS];
const ENDPOINTS_PARTITION = INITIAL_PARTITION_IDS[TABLES.NODE_ENDPOINTS];
const BUDGET_MS = 12_000;
const NOW_MS = 1_700_000_000_000;

function createRecordingGateway(cache, operations = []) {
  const apply = (op, table, row) => {
    cache.applySystemTableChange(table, op, row);
  };
  return {
    async submitMutation(mutation) {
      operations.push({op: 'insert', table: mutation.tableName, id: mutation.row?.service_id});
      apply(CDCOperation.INSERT, mutation.tableName, mutation.row);
      return {success: true};
    },
    async updateSystemTableRow(tableName, key, changes) {
      operations.push({op: 'update', table: tableName, id: key?.service_id});
      const prev = cache.get(tableName, key?.service_id);
      if (prev) apply(CDCOperation.UPDATE, tableName, {...prev, ...changes});
      return {success: true};
    },
    async deleteSystemTableRow(tableName, key) {
      operations.push({op: 'delete', table: tableName, id: key?.service_id});
      const prev = cache.get(tableName, key?.service_id);
      if (prev) apply(CDCOperation.DELETE, tableName, prev);
      return {success: true};
    },
  };
}

function attachConnectionState(transport, connectedNodes) {
  const baseDeliver = transport.deliver.bind(transport);
  transport.getConnectionState = (nodeId) =>
    connectedNodes.has(nodeId) ? STATE.CONNECTED : STATE.DISCONNECTED;
  transport.deliver = async (address, payload, options) => {
    try {
      return await baseDeliver(address, payload, options);
    } catch (error) {
      if (String(error?.message || '').startsWith('No handler registered for ')) {
        return buildDeliveryEnvelope({acknowledged: false, noHandler: true});
      }
      throw error;
    }
  };
  return transport;
}

function seedNodeRow(cache, nodeId, {boot = 1, status = NODE_STATE.READY,
  connectionState = STATE.CONNECTED, leaseExpiresAt = NOW_MS + 60_000} = {}) {
  cache.applySystemTableChange(TABLES.NODES, CDCOperation.INSERT, {
    [COLUMN.NODE_ID]: nodeId,
    [COLUMN.STATUS]: status,
    [COLUMN.CONNECTION_STATE]: connectionState,
    [COLUMN.BOOT_INCARNATION]: boot,
    [COLUMN.READY_LEASE_EXPIRES_AT]: leaseExpiresAt,
  });
}

function seedServiceRow(cache, partitionId, replicaId, nodeId, createdAt = 1000) {
  cache.applySystemTableChange(TABLES.SERVICES, CDCOperation.INSERT, {
    service_id: replicaId,
    replica_id: replicaId,
    partition_id: partitionId,
    service_type: SERVICE_TYPE.PARTITION,
    node_id: nodeId,
    address: `${nodeId}/partition/${replicaId}`,
    status: SERVICE_STATUS.ACTIVE,
    raft_role: RAFT_ROLE.FOLLOWER,
    created_at: createdAt,
  });
}

function createHandlerForService(service, {transport, connectedNodes, dataDir,
  ownerIncarnation = 1, gateway = null} = {}) {
  const handler = new ReplicaHandler({
    nodeId: service.nodeId,
    ownerIncarnation,
    systemTableCache: service.systemTableCache,
    cdcIntegrationService: {},
    createPartitionService: (options) => new PartitionService(options),
    messageRouter: transport,
    controlPlaneSystemTableGateway: gateway,
    dataDir,
  });
  handler.timeSource = Object.freeze({
    now: () => NOW_MS,
    setTimeout: (cb, delay) => setTimeout(cb, delay),
    clearTimeout: (handle) => clearTimeout(handle),
  });
  handler.registerWithRouter(transport);
  if (connectedNodes) connectedNodes.add(service.nodeId);
  return handler;
}

function buildFourVoterRecoveryPayload(leader, membership, source, target, decisionId) {
  return {
    decisionId,
    entryId: decisionId,
    partitionId: leader.partitionId,
    configurationKey: membership.configurationKey,
    membershipGenerationIndex: Number(membership.membershipGenerationIndex),
    sourcePeerId: deriveCanonicalPeerIdString(source.replicaId),
    sourceReplicaId: source.replicaId,
    sourceReplicaCreatedAt: 1000,
    sourceNodeId: source.nodeId,
    sourceNodeBootIncarnation: 1,
    targetPeerId: deriveCanonicalPeerIdString(target.replicaId),
    targetReplicaId: target.replicaId,
    targetReplicaCreatedAt: 2000,
    targetNodeId: target.nodeId,
    targetNodeBootIncarnation: 1,
  };
}

function setPartitionDesiredRf(services, partitionId, replicaCount) {
  for (const service of services) {
    service.systemTableCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.UPDATE, {
      partition_id: partitionId,
      replica_count: replicaCount,
    });
  }
}

async function setupFourVoterControlGroup(t, prefix) {
  const members = [
    [`${prefix}-r1`, `${prefix}-n1`],
    [`${prefix}-r2`, `${prefix}-n2`],
    [`${prefix}-r3`, `${prefix}-n3`],
    [`${prefix}-r4`, `${prefix}-n4`],
  ];
  const connectedNodes = new Set(members.map(([, nodeId]) => nodeId));
  const transport = attachConnectionState(createLoopbackTransport(), connectedNodes);
  const group = await formAdmittedGroup({
    partitionId: CONTROL_PARTITION,
    members,
    tempPrefix: `${prefix}-`,
    budgetMs: BUDGET_MS,
    transport,
    serviceOptions: {
      tableId: TABLES.SQL_TRANSACTIONS,
      tableName: TABLES.SQL_TRANSACTIONS,
      schema: SQL_TRANSACTIONS_SCHEMA,
    },
  });
  setPartitionDesiredRf(group.services, CONTROL_PARTITION, 3);
  const [leader, source, peer3, peer4] = group.services;
  const gatewayOps = [];
  const gateway = createRecordingGateway(leader.systemTableCache, gatewayOps);
  const dataDir = path.dirname(group.dbFileOf(members[0]));
  const handlers = [];
  for (const service of group.services) {
    const handler = createHandlerForService(service, {
      transport, connectedNodes, dataDir, gateway,
    });
    await handler.participantReleaseRecovery.shutdown();
    handler.localServices.set(service.replicaId, service);
    handlers.push(handler);
  }
  t.after(async () => {
    for (const handler of handlers) {
      await handler.participantReleaseRecovery.shutdown();
      handler.unregisterFromRouter(transport);
    }
    await group.dispose();
  });
  for (const service of group.services) {
    recordPartitionMemberBinding(leader.db, {
      replicaId: service.replicaId,
      nodeId: service.nodeId,
      nodeBootIncarnation: 1,
      replicaCreatedAt: 1000,
    });
    seedNodeRow(leader.systemTableCache, service.nodeId, {boot: 1});
    seedServiceRow(leader.systemTableCache, CONTROL_PARTITION, service.replicaId, service.nodeId);
  }
  return {
    group, leader, source, peer3, peer4, handlers,
    leaderHandler: handlers[0], sourceHandler: handlers[1],
    transport, connectedNodes, gatewayOps, dataDir,
  };
}

test('Defect A (1a): 4-voter group (target RF=3) with committed recovery and surplus learner ' +
  'retires surplus learner and excluded source directly (4 -> 3) and settles publication',
async (t) => {
  const ctx = await setupFourVoterControlGroup(t, 'defect-a1');
  const {leader, source, peer3, peer4, leaderHandler, connectedNodes, gatewayOps} = ctx;
  const targetNodeId = 'defect-a1-n5';
  const targetReplicaId = 'defect-a1-r5-surplus';
  seedNodeRow(leader.systemTableCache, targetNodeId, {boot: 1});
  connectedNodes.add(targetNodeId);

  const membershipBefore = await readPartitionCommittedMembership(
    leader, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  assert.equal(membershipBefore.voters.length, 4, 'precondition: 4 voters');
  const decisionId = 'membership-recovery-defect-a1-direct';
  const staged = await stagePartitionMembershipRecoveryIntent(
    leader,
    buildFourVoterRecoveryPayload(
      leader, membershipBefore, source,
      {replicaId: targetReplicaId, nodeId: targetNodeId}, decisionId,
    ),
  );
  assert.equal(staged.success, true, 'exclusion intent commits in Raft log');

  // Admit the surplus 5th learner (simulating pre-fix interrupted 4-voter recovery).
  const admitted = admitPartitionRaftLearner(leader, {
    replicaIdentity: targetReplicaId, nodeId: targetNodeId, operationId: decisionId,
  });
  await admitted.settled;
  assert.equal(await waitForCondition(async () => {
    const m = await readPartitionCommittedMembership(leader);
    return (m?.learners || []).includes(deriveCanonicalPeerIdString(targetReplicaId));
  }, BUDGET_MS), true, 'precondition: surplus learner admitted');

  // Drive autonomous recovery: must retire surplus learner + source directly (4 -> 3)
  // without deadlocking on REPLACE_PROMOTE for a 5th voter.
  const recovered = await leaderHandler.tryAutonomousPermanentMemberLossRecovery(leader);
  assert.equal(recovered?.success, true,
    `4-voter direct retirement must succeed, got: ${JSON.stringify(recovered)}`);
  assert.equal(recovered?.stage, RECOVERY_STAGE.SOURCE_RETIRED);
  assert.deepEqual(
    [...recovered.voterReplicaIds].sort(),
    [leader.replicaId, peer3.replicaId, peer4.replicaId].sort(),
    'exactly 3 surviving voters remain after 4 -> 3 direct retirement',
  );

  const membershipAfter = await readPartitionCommittedMembership(
    leader, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  assert.equal(membershipAfter.voters.length, 3, 'confState.voters reduced to 3');
  assert.equal((membershipAfter.learners || []).length, 0, 'no orphan surplus learner remains');

  // Retired-member fence MUST remain intact.
  assert.ok(isPeerExcludedInGroup(leader, {replicaId: source.replicaId}) !== null,
    'retired-member fence remains intact after direct 4 -> 3 retirement');

  // Publication reconciliation must recognize direct 4 -> 3 completion, delete source row,
  // and settle hasUnpublishedCompletedMembershipRecovery to false.
  await leaderHandler.recoveryPublicationChains?.get(CONTROL_PARTITION);
  const pub = await reconcileCompletedMembershipRecoveryPublications(leaderHandler, leader);
  assert.equal(pub.pendingPublication, false,
    'direct 4 -> 3 recovery publication settles cleanly without infinite loop');
  assert.equal(hasUnpublishedCompletedMembershipRecovery(leaderHandler, leader), false,
    'hasUnpublishedCompletedMembershipRecovery clears after direct retirement settles');
  assert.equal(leader.systemTableCache.get(TABLES.SERVICES, source.replicaId), undefined,
    'excluded source SERVICES row deleted');
  assert.equal(leader.systemTableCache.get(TABLES.SERVICES, targetReplicaId), undefined,
    'unpromoted target SERVICES row never inserted');
  assert.ok(gatewayOps.some((op) => op.op === 'delete' && op.id === source.replicaId),
    'gateway deleted source SERVICES row');
});

test('Defect A (1b): 4-node-only cluster with 4 voters (target RF=3) retires permanently ' +
  'lost voter directly (4 -> 3) without requiring or fabricating a 5th node',
async (t) => {
  const ctx = await setupFourVoterControlGroup(t, 'defect-a2');
  const {leader, source, peer3, peer4, leaderHandler, connectedNodes} = ctx;

  // Mark 4th voter node permanently failed and disconnected; NO 5th node exists in TABLES.NODES.
  connectedNodes.delete(source.nodeId);
  leader.systemTableCache.applySystemTableChange(TABLES.NODES, CDCOperation.UPDATE, {
    [COLUMN.NODE_ID]: source.nodeId,
    [COLUMN.STATUS]: NODE_STATE.FAILED,
    [COLUMN.CONNECTION_STATE]: STATE.DISCONNECTED,
    [COLUMN.BOOT_INCARNATION]: 1,
    [COLUMN.READY_LEASE_EXPIRES_AT]: null,
  });

  const planned = await planAutonomousPermanentLossRecovery(leaderHandler, leader);
  assert.ok(planned.plan !== null,
    `4-node-only direct retirement must produce a truthful plan, got: ${JSON.stringify(planned)}`);
  assert.equal(planned.plan.sourceReplicaId, source.replicaId);

  const recovered = await leaderHandler.tryAutonomousPermanentMemberLossRecovery(leader);
  assert.equal(recovered?.success, true,
    `4-node-only direct 4 -> 3 recovery must succeed, got: ${JSON.stringify(recovered)}`);
  assert.deepEqual(
    [...recovered.voterReplicaIds].sort(),
    [leader.replicaId, peer3.replicaId, peer4.replicaId].sort(),
  );
  const membershipAfter = await readPartitionCommittedMembership(
    leader, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  assert.equal(membershipAfter.voters.length, 3);
  await leaderHandler.recoveryPublicationChains?.get(CONTROL_PARTITION);
  assert.equal(leader.systemTableCache.get(TABLES.SERVICES, source.replicaId), undefined,
    'deleted dead source SERVICES row');
});

test('Defect A (1b-retry): 4-node-only directSourceRetirement retries transient SERVICES ' +
  'delete failure on follow-up recovery wake and settles without infinite retry loop',
async (t) => {
  const ctx = await setupFourVoterControlGroup(t, 'defect-a2r');
  const {leader, source, peer3, peer4, leaderHandler, connectedNodes} = ctx;

  // Open control partition so leader is unpaused and reconciles publications on recovery wakes.
  const build = await runtimeBuildProvenance();
  assert.equal(build.state, 'measured');
  const lane = createParticipantReleaseRecovery(leaderHandler);
  t.after(() => lane.shutdown());
  const opened = await lane.releaseOperator({
    partitionId: CONTROL_PARTITION,
    targetBuildDigest: build.digest,
    deadlineAtMs: leaderHandler.timeSource.now() + BUDGET_MS,
  });
  assert.equal(opened.outcome, OUTCOME.CUT_OVER);
  await lane.shutdown();

  // Inject a single transient failure on the first SERVICES delete for the dead source.
  const baseGateway = leaderHandler.controlPlaneSystemTableGateway;
  let sourceDeleteAttempts = 0;
  leaderHandler.controlPlaneSystemTableGateway = {
    ...baseGateway,
    async deleteSystemTableRow(tableName, key) {
      if (tableName === TABLES.SERVICES && key?.service_id === source.replicaId) {
        sourceDeleteAttempts += 1;
        if (sourceDeleteAttempts === 1) {
          return {success: false, error: 'transient_gateway_unavailable'};
        }
      }
      return baseGateway.deleteSystemTableRow(tableName, key);
    },
  };

  // Mark 4th voter node permanently failed; NO 5th node exists.
  connectedNodes.delete(source.nodeId);
  leader.systemTableCache.applySystemTableChange(TABLES.NODES, CDCOperation.UPDATE, {
    [COLUMN.NODE_ID]: source.nodeId,
    [COLUMN.STATUS]: NODE_STATE.FAILED,
    [COLUMN.CONNECTION_STATE]: STATE.DISCONNECTED,
    [COLUMN.BOOT_INCARNATION]: 1,
    [COLUMN.READY_LEASE_EXPIRES_AT]: null,
  });

  const first = await leaderHandler.tryAutonomousPermanentMemberLossRecovery(leader);
  assert.equal(first?.success, true, 'direct 4 -> 3 Raft retirement succeeds');
  assert.deepEqual(
    [...first.voterReplicaIds].sort(),
    [leader.replicaId, peer3.replicaId, peer4.replicaId].sort(),
  );
  await leaderHandler.recoveryPublicationChains?.get(CONTROL_PARTITION);
  assert.equal(sourceDeleteAttempts, 1, 'initial publication attempted delete once');
  assert.equal(leader.lastCompletedMembershipRecoveryPersisted, false,
    'transient delete failure leaves directSourceRetirement unpersisted');
  assert.equal(hasUnpublishedCompletedMembershipRecovery(leaderHandler, leader), true,
    'unpersisted directSourceRetirement remains pending publication');
  assert.ok(leader.systemTableCache.get(TABLES.SERVICES, source.replicaId) !== undefined,
    'dead source SERVICES row is still present after transient failure');

  // Wait for surviving followers to apply the 4 -> 3 conf change and unpause leader
  // (ConfChange::RemoveNode raises a fresh cutover pause on the new 3-voter epoch).
  assert.equal(await waitForCondition(async () => {
    const [m3, m4] = await Promise.all([
      readPartitionCommittedMembership(peer3),
      readPartitionCommittedMembership(peer4),
    ]);
    return m3?.voters?.length === 3 && m4?.voters?.length === 3;
  }, BUDGET_MS), true, 'surviving voters apply 3-voter configuration');
  const lane2 = createParticipantReleaseRecovery(leaderHandler);
  t.after(() => lane2.shutdown());
  const reopened = await lane2.releaseOperator({
    partitionId: CONTROL_PARTITION,
    targetBuildDigest: build.digest,
    deadlineAtMs: leaderHandler.timeSource.now() + BUDGET_MS,
  });
  assert.equal(reopened.outcome, OUTCOME.CUT_OVER, 'leader cuts over at 3-voter epoch');
  await lane2.shutdown();
  assert.equal(participantCutoverPauseOf(leader), null, 'leader is unpaused');

  // Follow-up autonomous recovery wake must retry publication, delete the dead source row,
  // mark lastCompletedMembershipRecoveryPersisted === true, clear pending status, and return null.
  const followup = await leaderHandler.tryAutonomousPermanentMemberLossRecovery(leader);
  assert.equal(followup, null,
    `follow-up recovery must settle cleanly and return null (got ${JSON.stringify(followup)})`);
  assert.equal(sourceDeleteAttempts, 2, 'follow-up retried deleteSystemTableRow');
  assert.equal(leader.systemTableCache.get(TABLES.SERVICES, source.replicaId), undefined,
    'dead source SERVICES row deleted on retry');
  assert.equal(leader.lastCompletedMembershipRecoveryPersisted, true,
    'lastCompletedMembershipRecoveryPersisted marked true after retry succeeds');
  assert.equal(hasUnpublishedCompletedMembershipRecovery(leaderHandler, leader), false,
    'hasUnpublishedCompletedMembershipRecovery settles to false (zero infinite retry loop)');
});

test('Defect B: committed excluded source voter is pinned and replanned after target ' +
  'supersession even when the excluded source node restarted with live transport',
async (t) => {
  const members = [
    ['defect-b-r1', 'defect-b-n1'],
    ['defect-b-r2', 'defect-b-n2'],
    ['defect-b-r3', 'defect-b-n3'],
  ];
  const targetNodeId = 'defect-b-n4';
  const connectedNodes = new Set([...members.map(([, n]) => n), targetNodeId]);
  const transport = attachConnectionState(createLoopbackTransport(), connectedNodes);
  const group = await formAdmittedGroup({
    partitionId: CONTROL_PARTITION,
    members,
    tempPrefix: 'defect-b-',
    budgetMs: BUDGET_MS,
    transport,
    serviceOptions: {
      tableId: TABLES.SQL_TRANSACTIONS,
      tableName: TABLES.SQL_TRANSACTIONS,
      schema: SQL_TRANSACTIONS_SCHEMA,
    },
  });
  const [leader, source] = group.services;
  const dataDir = path.dirname(group.dbFileOf(members[0]));
  const leaderHandler = createHandlerForService(leader, {transport, connectedNodes, dataDir});
  await leaderHandler.participantReleaseRecovery.shutdown();
  leaderHandler.localServices.set(leader.replicaId, leader);
  t.after(async () => {
    await leaderHandler.participantReleaseRecovery.shutdown();
    leaderHandler.unregisterFromRouter(transport);
    await group.dispose();
  });

  for (const service of group.services) {
    recordPartitionMemberBinding(leader.db, {
      replicaId: service.replicaId,
      nodeId: service.nodeId,
      nodeBootIncarnation: 1,
      replicaCreatedAt: 1000,
    });
    seedNodeRow(leader.systemTableCache, service.nodeId, {boot: 1});
    seedServiceRow(leader.systemTableCache, CONTROL_PARTITION, service.replicaId, service.nodeId);
  }
  // Target n4 initially at boot=1 when recovery intent commits.
  seedNodeRow(leader.systemTableCache, targetNodeId, {boot: 1});
  const membership = await readPartitionCommittedMembership(
    leader, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  const initialDecisionId = 'membership-recovery-defect-b-initial';
  const staged = await stagePartitionMembershipRecoveryIntent(
    leader,
    buildFourVoterRecoveryPayload(
      leader, membership, source,
      {replicaId: 'defect-b-r4-old', nodeId: targetNodeId}, initialDecisionId,
    ),
  );
  assert.equal(staged.success, true, 'initial exclusion intent commits');

  // Target node n4 restarts at boot=2 (superseding initialDecisionId), AND
  // excluded source node n2 ALSO restarts with live transport and READY status!
  seedNodeRow(leader.systemTableCache, targetNodeId, {boot: 2});
  seedNodeRow(leader.systemTableCache, source.nodeId, {
    boot: 2, status: NODE_STATE.READY, connectionState: STATE.CONNECTED,
  });
  connectedNodes.add(source.nodeId);

  const replanned = await planAutonomousPermanentLossRecovery(leaderHandler, leader);
  assert.ok(replanned.plan !== null,
    'must NOT abandon committed excluded source voter when target boot is superseded ' +
    'and source node restarted with live transport');
  assert.equal(replanned.plan.sourceReplicaId, source.replicaId,
    'must pin committed excluded sourceReplicaId');
  assert.equal(replanned.plan.sourceNodeId, source.nodeId,
    'must pin committed excluded sourceNodeId');
  assert.equal(replanned.plan.sourceNodeBootIncarnation, 1,
    'must retain original durable sourceNodeBootIncarnation from committed binding');
  assert.equal(replanned.plan.targetNodeId, targetNodeId);
  assert.equal(replanned.plan.targetNodeBootIncarnation, 2);
  assert.notEqual(replanned.plan.decisionId, initialDecisionId,
    'must allocate a fresh superseding decisionId for target boot=2');
});

test('Defect C: participant release recovery wakes unpaused leaders with unfinished ' +
  'committed recovery and wakes sql_transactions-p1 on STALE / HOSTED_REPLICA control refusal',
async (t) => {
  const ctx = await setupFourVoterControlGroup(t, 'defect-c');
  const {leader, source, peer3, peer4, leaderHandler, connectedNodes, transport} = ctx;
  const targetNodeId = 'defect-c-n5';
  seedNodeRow(leader.systemTableCache, targetNodeId, {boot: 1});
  connectedNodes.add(targetNodeId);

  // Open sql_transactions-p1 via operator release first so leader is genuinely UNPAUSED.
  const build = await runtimeBuildProvenance();
  assert.equal(build.state, 'measured');
  const recoveryLane = createParticipantReleaseRecovery(leaderHandler);
  t.after(() => recoveryLane.shutdown());
  const openedControl = await recoveryLane.releaseOperator({
    partitionId: CONTROL_PARTITION,
    targetBuildDigest: build.digest,
    deadlineAtMs: leaderHandler.timeSource.now() + BUDGET_MS,
  });
  assert.equal(openedControl.outcome, OUTCOME.CUT_OVER,
    'precondition: control partition opens cleanly');
  assert.equal(participantCutoverPauseOf(leader), null, 'precondition: leader is unpaused');

  // All nodes appear healthy & connected (hasAnyUnreachableOrDeadClusterNode === false!),
  // leader is UNPAUSED (already open), yet has an unfinished committed exclusion for source.
  const membership = await readPartitionCommittedMembership(
    leader, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  const staged = await stagePartitionMembershipRecoveryIntent(
    leader,
    buildFourVoterRecoveryPayload(
      leader, membership, source,
      {replicaId: 'defect-c-r5', nodeId: targetNodeId}, 'membership-recovery-defect-c-unpaused',
    ),
  );
  assert.equal(staged.success, true);

  // Wake sql_transactions-p1 on the live participantReleaseRecovery lane.
  recoveryLane.wake(CONTROL_PARTITION, 0);

  const retired = await waitForCondition(async () => {
    const m = await readPartitionCommittedMembership(
      leader, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
    return m?.kind === COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED && m.voters.length === 3;
  }, BUDGET_MS);
  assert.equal(retired, true,
    'unpaused leader with unfinished committed recovery must NOT skip and must retire excluded voter');

  // Wait for surviving followers (peer3, peer4) to apply the 3-voter conf change
  // before Part 2 runs operator release on dependent node_endpoints-p1.
  const followersApplied = await waitForCondition(async () => {
    const [m3, m4] = await Promise.all([
      readPartitionCommittedMembership(peer3),
      readPartitionCommittedMembership(peer4),
    ]);
    return m3?.voters?.length === 3 && m4?.voters?.length === 3;
  }, BUDGET_MS);
  assert.equal(followersApplied, true, 'surviving control voters apply 3-voter configuration');

  // Part 2: host dependent node_endpoints-p1 on the same node's ReplicaHandler
  // (one ReplicaHandler per node, matching production). Open it via operator release
  // BEFORE installing the control refusal interceptor, then pause it.
  const endpointsGroup = await formAdmittedGroup({
    partitionId: ENDPOINTS_PARTITION,
    members: [['defect-c-ep-r1', leader.nodeId]],
    tempPrefix: 'defect-c-ep-',
    budgetMs: BUDGET_MS,
    transport,
    serviceOptions: {
      tableId: TABLES.NODE_ENDPOINTS,
      tableName: TABLES.NODE_ENDPOINTS,
      schema: NODE_ENDPOINTS_SCHEMA,
    },
  });
  t.after(() => endpointsGroup.dispose());
  const [epService] = endpointsGroup.services;
  leaderHandler.localServices.set(epService.replicaId, epService);
  const opRel = await recoveryLane.releaseOperator({
    partitionId: ENDPOINTS_PARTITION,
    targetBuildDigest: build.digest,
    deadlineAtMs: leaderHandler.timeSource.now() + BUDGET_MS,
  });
  assert.equal(opRel.outcome, OUTCOME.CUT_OVER,
    `operator release on node_endpoints-p1 must cut over, got: ${JSON.stringify(opRel)}`);

  // Now stage a committed exclusion on peer4 so sql_transactions-p1 has an unfinished
  // committed recovery, and intercept control ACTION.RELEASE with STALE + HOSTED_REPLICA.
  const m3 = await readPartitionCommittedMembership(
    leader, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  recordPartitionMemberBinding(leader.db, {
    replicaId: peer4.replicaId, nodeId: peer4.nodeId,
    nodeBootIncarnation: 1, replicaCreatedAt: 1000,
  });
  const staged2 = await stagePartitionMembershipRecoveryIntent(
    leader,
    buildFourVoterRecoveryPayload(
      leader, m3, peer4, {replicaId: 'defect-c-r6', nodeId: targetNodeId},
      'membership-recovery-defect-c-wake-check',
    ),
  );
  assert.equal(staged2.success, true);

  const controlWakes = [];
  leaderHandler.tryAutonomousPermanentMemberLossRecovery = async (svc) => {
    controlWakes.push(svc.partitionId);
    return null;
  };
  const origDeliver = transport.deliver.bind(transport);
  const controlRefusals = [OUTCOME.STALE, OUTCOME.UNAVAILABLE];
  let intercepted = 0;
  transport.deliver = async (address, payload, options) => {
    if (payload?.type === PARTICIPANT_RELEASE_TYPE &&
        payload?.partitionId === CONTROL_PARTITION &&
        payload?.action === ACTION.RELEASE &&
        intercepted < controlRefusals.length) {
      const nextOutcome = controlRefusals[intercepted];
      intercepted += 1;
      return buildDeliveryEnvelope({acknowledged: true}, nextOutcome === OUTCOME.STALE ?
        {outcome: OUTCOME.STALE, partitionId: CONTROL_PARTITION} :
        {outcome: OUTCOME.UNAVAILABLE, partitionId: CONTROL_PARTITION,
          missingFact: MISSING_FACT.HOSTED_REPLICA});
    }
    return origDeliver(address, payload, options);
  };
  t.after(() => {
    transport.deliver = origDeliver;
  });

  raiseParticipantCutoverPause(epService);
  recoveryLane.wake(ENDPOINTS_PARTITION, 0);

  const wokeControl = await waitForCondition(
    () => controlWakes.includes(CONTROL_PARTITION),
    BUDGET_MS,
  );
  assert.equal(wokeControl, true,
    'CURRENT_CONTROL_OWNER refusal with STALE / HOSTED_REPLICA must enqueue sql_transactions-p1');

  // Part 3: a PAUSED leader with an unfinished committed recovery whose own cutover
  // refuses with OUTCOME.STALE must still invoke tryAutonomousPermanentMemberLossRecovery.
  const pausedLeaderWakes = [];
  leaderHandler.tryAutonomousPermanentMemberLossRecovery = async (svc) => {
    pausedLeaderWakes.push(svc.partitionId);
    return null;
  };
  raiseParticipantCutoverPause(leader);
  // Make peer3 answer STALE on PAUSE so sql_transactions-p1's cutover refuses with STALE.
  const origDeliver2 = transport.deliver.bind(transport);
  let staled = false;
  transport.deliver = async (address, payload, options) => {
    if (!staled && payload?.type === PARTICIPANT_RELEASE_TYPE &&
        payload?.partitionId === CONTROL_PARTITION &&
        payload?.action === ACTION.PAUSE &&
        payload?.replicaId === peer3.replicaId) {
      staled = true;
      return buildDeliveryEnvelope({acknowledged: true}, {
        outcome: OUTCOME.STALE, partitionId: CONTROL_PARTITION,
      });
    }
    return origDeliver2(address, payload, options);
  };
  recoveryLane.wake(CONTROL_PARTITION, 0);
  const wokePausedLeader = await waitForCondition(
    () => pausedLeaderWakes.includes(CONTROL_PARTITION),
    BUDGET_MS,
  );
  assert.equal(wokePausedLeader, true,
    'paused leader with unfinished committed recovery must invoke autonomous recovery on STALE refusal');
  assert.equal(peer3.isShutdown, false);
});

test('Defect D: applyPartitionMembershipRecoveryCommand triggers immediate local fence ' +
  'teardown; fenced replica refuses release with HOSTED_REPLICA/RETIRED_MEMBER_FENCED and ' +
  'handoff with NOT_APPLICABLE/REPLICA_NOT_TRACKED',
async (t) => {
  const ctx = await setupFourVoterControlGroup(t, 'defect-d');
  const {leader, source, sourceHandler} = ctx;

  // D2 & D3 first while source is still registered in sourceHandler (simulating a
  // locally fenced replica before teardown completes).
  markLocalReplicaExcludedFence(source, {
    decisionId: 'defect-d-fence',
    partitionId: CONTROL_PARTITION,
    sourceReplicaId: source.replicaId,
    sourcePeerId: deriveCanonicalPeerIdString(source.replicaId),
    sourceNodeId: source.nodeId,
    sourceNodeBootIncarnation: 1,
    sourceReplicaCreatedAt: 1000,
    configurationKey: 'k',
    membershipGenerationIndex: 1,
  });
  assert.equal(isLocalReplicaExcludedFenced(source), true);

  const releaseAns = await receiveParticipantRelease(sourceHandler, {
    type: PARTICIPANT_RELEASE_TYPE,
    action: ACTION.INSPECT,
    partitionId: CONTROL_PARTITION,
    replicaId: source.replicaId,
    deadlineAtMs: NOW_MS + BUDGET_MS,
  });
  assert.equal(releaseAns.outcome, OUTCOME.UNAVAILABLE,
    `fenced replica must answer UNAVAILABLE, not STALE (got ${JSON.stringify(releaseAns)})`);
  assert.equal(releaseAns.missingFact, MISSING_FACT.HOSTED_REPLICA);
  assert.equal(releaseAns.reason, RECOVERY_ERROR.RETIRED_MEMBER_FENCED);

  const handoffAns = await sourceHandler.requestTrackedPartitionLeaderHandoff(
    source.replicaId, null);
  assert.equal(handoffAns.state, REPLICA_HANDLER_LEADER_HANDOFF_STATE.NOT_APPLICABLE,
    `fenced replica handoff must return NOT_APPLICABLE (got ${JSON.stringify(handoffAns)})`);
  assert.equal(handoffAns.branch, REPLICA_HANDLER_LEADER_HANDOFF_BRANCH.REPLICA_NOT_TRACKED);

  const stepDownAns = await sourceHandler.handleStepDownReplica({
    operationId: 'pl-sql_transactions-p1-1148-0',
    partitionId: CONTROL_PARTITION,
    replicaId: source.replicaId,
  });
  assert.equal(stepDownAns.status, ReplicaOperationResponseStatus.NOT_FOUND,
    'STEP_DOWN_REPLICA on fenced replica must answer NOT_FOUND');

  // D1: applyPartitionMembershipRecoveryCommand on the excluded source while it is
  // STILL in confState.voters MUST NOT prematurely self-fence; once RemoveNode commits
  // (removing targetForApply from confState.voters), local fence + teardown fire immediately.
  const targetForApply = ctx.peer4;
  const targetHandler = ctx.handlers[3];
  const membership = await readPartitionCommittedMembership(
    leader, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  const cmd = {
    type: PARTITION_MEMBERSHIP_RECOVERY_TYPE,
    ...buildFourVoterRecoveryPayload(
      targetForApply, membership, targetForApply,
      {replicaId: 'defect-d-apply-target', nodeId: 'defect-d-n5'},
      'membership-recovery-defect-d-apply',
    ),
    timestamp: '0000000001000-0000-node',
    proposedBy: leader.replicaId,
    proposedAt: NOW_MS,
  };
  const teardownCalls = [];
  const origHook = targetForApply.onExcludedMemberFenced;
  targetForApply.onExcludedMemberFenced = async (svc, rec) => {
    teardownCalls.push({replicaId: svc.replicaId, decisionId: rec.decisionId});
    return origHook?.(svc, rec);
  };
  const afterCommit = [];
  applyPartitionMembershipRecoveryCommand(targetForApply, {
    command: cmd,
    index: 999,
    term: 1,
    afterCommit: (cb) => afterCommit.push(cb),
    afterRollback: () => assert.fail('unexpected rollback'),
  });
  for (const cb of afterCommit) cb();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(teardownCalls.length, 0,
    'intent apply while still in confState.voters must NOT prematurely tear down voter');
  assert.equal(isLocalReplicaExcludedFenced(targetForApply), false,
    'source still in confState.voters must NOT be prematurely fenced on intent apply');
  assert.equal(targetForApply.isShutdown, false);

  const remainingVoters = membership.voters
    .map(String)
    .filter((id) => id !== deriveCanonicalPeerIdString(targetForApply.replicaId));
  reconcileLocalExcludedFenceAfterMembershipChange(targetForApply, {
    voters: remainingVoters,
    votersOutgoing: [],
  });
  await waitForCondition(() => teardownCalls.length > 0 && targetForApply.isShutdown, BUDGET_MS);
  assert.equal(teardownCalls.length, 1,
    'removing source from confState.voters must trigger onExcludedMemberFenced teardown');
  assert.equal(teardownCalls[0].replicaId, targetForApply.replicaId);
  assert.equal(targetHandler.localServices.has(targetForApply.replicaId), false,
    'fenced replica detached from localServices after RemoveNode commit');
  assert.equal(targetForApply.isShutdown, true, 'fenced replica shut down after RemoveNode commit');
});

test('Defect E: QueryExecutor quarantines RETIRED_MEMBER_FENCED addresses on delivery reply ' +
  'for both writes and reads, skipping the fenced replica on subsequent calls',
async () => {
  const fencedAddr = 'qe-n2/partition/sql_transactions-p1-fenced';
  const liveAddr = 'qe-n1/partition/sql_transactions-p1-live';
  const serviceRows = [
    {
      service_id: 'sql_transactions-p1-fenced',
      replica_id: 'sql_transactions-p1-fenced',
      partition_id: CONTROL_PARTITION,
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'qe-n2',
      address: fencedAddr,
      status: SERVICE_STATUS.ACTIVE,
      raft_role: RAFT_ROLE.LEADER,
      updated_at: 1000,
    },
    {
      service_id: 'sql_transactions-p1-live',
      replica_id: 'sql_transactions-p1-live',
      partition_id: CONTROL_PARTITION,
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'qe-n1',
      address: liveAddr,
      status: SERVICE_STATUS.ACTIVE,
      raft_role: RAFT_ROLE.FOLLOWER,
      updated_at: 1000,
    },
  ];
  const deliveries = [];
  const messageRouter = {
    deliver: async (address, payload) => {
      deliveries.push({address, type: payload?.type});
      if (address === fencedAddr) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: false,
          partitionId: CONTROL_PARTITION,
          failureCode: RECOVERY_ERROR.RETIRED_MEMBER_FENCED,
          error: RECOVERY_ERROR.RETIRED_MEMBER_FENCED,
        });
      }
      return buildDeliveryEnvelope({acknowledged: true}, {
        success: true,
        rows: [{ok: 1}],
        changes: 1,
      });
    },
    getConnectionState: () => STATE.CONNECTED,
  };
  const systemCache = new SystemTableCache();
  systemCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.INSERT, {
    partition_id: CONTROL_PARTITION,
    table_name: TABLES.SQL_TRANSACTIONS,
    replica_count: 3,
    leader_node_id: 'qe-n2',
  });
  for (const row of serviceRows) {
    systemCache.applySystemTableChange(TABLES.SERVICES, CDCOperation.INSERT, row);
  }
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    systemCache,
  });

  // Pin session affinity to the fenced address first.
  executor.setSessionPartitionAddress('sess-1', CONTROL_PARTITION, fencedAddr);

  const firstWrite = await executor.executeOnPartition(
    CONTROL_PARTITION,
    'INSERT INTO sql_transactions (id) VALUES (?)',
    ['tx-1'],
    false,
    true,
    false,
    {sessionId: 'sess-1', timeoutMs: 2_000},
  );
  assert.equal(firstWrite.success, true, 'first write widens past fenced address to live leader');
  assert.equal(
    deliveries.filter((d) => d.address === fencedAddr).length,
    1,
    'fenced address is hit at most once before quarantine',
  );
  assert.equal(
    executor.isTemporarilyUnroutableAddress(CONTROL_PARTITION, fencedAddr, serviceRows[0]),
    true,
    'RETIRED_MEMBER_FENCED must quarantine the address via markTemporarilyUnroutableAddress',
  );

  // Second write must completely skip the quarantined fenced address (0 deliveries).
  deliveries.length = 0;
  const secondWrite = await executor.executeOnPartition(
    CONTROL_PARTITION,
    'INSERT INTO sql_transactions (id) VALUES (?)',
    ['tx-2'],
    false,
    true,
    false,
    {sessionId: 'sess-1', timeoutMs: 2_000},
  );
  assert.equal(secondWrite.success, true);
  assert.equal(
    deliveries.filter((d) => d.address === fencedAddr).length,
    0,
    'second write must skip quarantined fenced address completely',
  );

  // Also verify read path quarantines RETIRED_MEMBER_FENCED.
  executor.clearTemporarilyUnroutableAddress(CONTROL_PARTITION, fencedAddr);
  deliveries.length = 0;
  const readResult = await executor.executeOnPartition(
    CONTROL_PARTITION,
    'SELECT 1 AS ok',
    [],
    true,
    true,
    false,
    {timeoutMs: 2_000},
  );
  assert.equal(readResult.success, true);
  assert.equal(
    executor.isTemporarilyUnroutableAddress(CONTROL_PARTITION, fencedAddr, serviceRows[0]),
    true,
    'read receiving RETIRED_MEMBER_FENCED must also quarantine the fenced address',
  );
  assert.equal(
    deliveries.filter((d) => d.address === fencedAddr).length,
    1,
    'read hits fenced address at most once',
  );
});

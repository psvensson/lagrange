// Real admitted three-member SQL_TRANSACTIONS control group + dependent services-p1.
// Verifies non-destructive read-only OPEN control verification (UNAVAILABLE and
// DRAIN_PENDING refusals never pause already-OPEN sql_transactions-p1), safety
// fallthrough on genuine defects or leader/state changes, and OBSERVE_APPLIED_POSITION
// / refresh PAUSE unavailability propagation without silent fallback to CENSUS_REFUSED.
import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';

import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {createLoopbackTransport, waitForCondition} from
  '../partition/partition-service-test-support.js';
import {TABLES} from '../../src/constants/index.js';
import {ReplicaHandler} from '../../src/node/replica-handler-class.js';
import {requestParticipantRelease} from '../../src/node/participant-release-client.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  participantCutoverPauseOf,
  participantReleaseAdmissionOf,
  raiseParticipantCutoverPause,
} from '../../src/partition/partition-participant-transaction-pause.js';
import {
  PARTICIPANT_CUTOVER_BOUND as BOUND,
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_ACTION as ACTION,
  PARTICIPANT_RELEASE_ADMISSION as ADMISSION,
  PARTICIPANT_RELEASE_MISSING_FACT as MISSING_FACT,
  PARTICIPANT_RELEASE_RESULT_FIELD as RESULT_FIELD,
  PARTICIPANT_RELEASE_TRIGGER as TRIGGER,
  PARTICIPANT_RELEASE_TYPE,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {PARTITION_ROWID_LIMIT} from
  '../../src/partition/partition-statement-admission-constants.js';
import {TOPOLOGY_TRANSITION_KIND} from
  '../../src/partition/partition-participant-transaction-topology-fence.js';
import {runtimeBuildProvenance} from '../../src/diagnostics/runtime-build-provenance.js';
import {SERVICES_SCHEMA} from '../../src/bootstrap/system-table-core-schema-definitions.js';
import {SQL_TRANSACTIONS_SCHEMA} from
  '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_LEADERSHIP_TRANSFER_SUCCESSOR} from
  '../../src/raft/raft-operation-port-constants.js';
import {
  RAFT_RS_MESSAGE_TYPE,
  RAFT_RS_TRANSPORT_PROTOCOL,
} from '../../src/raft/raft-rs-ingress-constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {
  buildDeliveryEnvelope,
  deliveryAnswerOf,
  TRANSPORT_DELIVERY_OUTCOME_STATE,
} from '../../src/transport/transport-semantic-outcome.js';
import {
  OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE,
  ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';

const CONTROL_PARTITION = INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS];
const SERVICES_PARTITION = INITIAL_PARTITION_IDS[TABLES.SERVICES];
const NODE_1 = 'ctrl-stable-node-1';
const NODE_2 = 'ctrl-stable-node-2';
const NODE_3 = 'ctrl-stable-node-3';
const BUDGET_MS = 20000;
const TEST_TIMEOUT_MS = 60000;

const TX_INSERT_SQL =
  'INSERT INTO sql_transactions (transaction_id, session_id, status, ' +
  'transaction_epoch, timeout_deadline, transaction_mode, ' +
  'participant_set_state, participant_set_text, commit_mode, ' +
  'frozen_participant_count, created_at, updated_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

function txInsertParams(txId) {
  return [
    txId,
    'sess-control-stability',
    'ACTIVE',
    1,
    999_999,
    'EXPLICIT',
    'OPEN',
    '[]',
    'NOT_SELECTED',
    0,
    1,
    1,
  ];
}

function addressOf([replicaId, nodeId]) {
  return `${nodeId}/partition/${replicaId}`;
}

function isCohortCaughtUpToLeader(leaderService, cohort) {
  const leader = leaderService.raft.readStatus();
  const leaderReady = leader.role === RAFT_ROLE.LEADER &&
    leader.appliedIndex === leader.lastIndex &&
    leader.commitIndex === leader.lastIndex;
  return leaderReady && cohort.every((member) => {
    const status = member.raft.readStatus();
    return status.leaderId === leaderService.replicaId &&
      status.term === leader.term &&
      status.appliedIndex === leader.appliedIndex &&
      status.commitIndex === status.lastIndex;
  });
}

async function transferControlLeader(fromService, toService, cohort) {
  const transfer = await turnChainValue(fromService.raft.transferLeadership({
    successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED,
    replicaIdentity: toService.replicaId,
  }));
  assert.ok(transfer, 'transferLeadership returned a turn answer');
  const settled = await waitForCondition(
    () => isCohortCaughtUpToLeader(toService, cohort),
    BUDGET_MS,
    20,
  );
  assert.equal(settled, true,
    `${toService.replicaId} must become leader and replicate its new-term no-op`);
}

function buildLeaderHintBridge(hintFn) {
  if (hintFn === null) {
    return {};
  }
  const bootstrapTopologySnapshotOwner = {
    resolveCanonicalPartitionLeaderNodeId: (partitionId) => hintFn(partitionId),
  };
  return {sqlQueryEngine: {queryExecutor: {bootstrapTopologySnapshotOwner}}};
}

function createNodeHandler({nodeId, systemTableCache, transport, dataDir, hintFn}) {
  const handler = new ReplicaHandler({
    nodeId,
    ownerIncarnation: 1,
    systemTableCache,
    cdcIntegrationService: buildLeaderHintBridge(hintFn),
    createPartitionService: (options) => new PartitionService(options),
    messageRouter: transport,
    dataDir,
  });
  handler.registerWithRouter(transport);
  return handler;
}

async function createControlStabilityHarness(t) {
  const transport = createLoopbackTransport();
  const baseDeliver = transport.deliver.bind(transport);
  let raftInterceptor = null;
  let releaseInterceptor = null;

  transport.deliver = function(address, payload, ...rest) {
    if (payload?.protocol === RAFT_RS_TRANSPORT_PROTOCOL &&
        payload.groupId === CONTROL_PARTITION &&
        raftInterceptor !== null) {
      return raftInterceptor(baseDeliver, address, payload, ...rest);
    }
    if (payload?.type === PARTICIPANT_RELEASE_TYPE &&
        releaseInterceptor !== null) {
      return releaseInterceptor(baseDeliver, address, payload, ...rest);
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
    tempPrefix: 'ctrl-stability-',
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
    tempPrefix: 'ctrl-stability-services-',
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
  const handlers = new Map();
  const dataDir = path.dirname(controlGroup.dbFileOf(controlMembers[0]));
  const hintRef = {nodeId: NODE_3};

  t.after(async () => {
    raftInterceptor = null;
    releaseInterceptor = null;
    for (const handler of handlers.values()) {
      await handler.participantReleaseRecovery.shutdown();
      handler.unregisterFromRouter(transport);
    }
    await servicesGroup.dispose();
    await controlGroup.dispose();
  });

  for (const [nodeId, sysCache, hintFn] of [
    [NODE_1, r1.systemTableCache, (pid) => (pid === CONTROL_PARTITION ? hintRef.nodeId : null)],
    [NODE_2, r2.systemTableCache, null],
    [NODE_3, r3.systemTableCache, null],
  ]) {
    const handler = createNodeHandler({
      nodeId, systemTableCache: sysCache, transport, dataDir, hintFn,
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

  const releaseOperatorOn = (nodeId, partitionId, targetBuildDigest = build.digest) =>
    handlers.get(nodeId).participantReleaseRecovery.releaseOperator({
      partitionId,
      targetBuildDigest,
      deadlineAtMs: handlers.get(nodeId).timeSource.now() + BUDGET_MS,
    });

  const releaseExistingOriginOn = (nodeId, partitionId, targetBuildDigest = build.digest) =>
    requestParticipantRelease(handlers.get(nodeId), {
      partitionId,
      nodeId,
      targetBuildDigest,
      trigger: TRIGGER.EXISTING_ORIGIN,
      deadlineAtMs: handlers.get(nodeId).timeSource.now() + BUDGET_MS,
    });

  assert.equal((await releaseOperatorOn(NODE_3, CONTROL_PARTITION)).outcome, OUTCOME.CUT_OVER);
  assert.equal((await releaseOperatorOn(NODE_1, SERVICES_PARTITION)).outcome, OUTCOME.CUT_OVER);

  return {
    r1, r2, r3, services, handlers, build, hintRef, controlMembers,
    r1Address: addressOf(controlMembers[0]),
    setRaftInterceptor(fn) {
      raftInterceptor = fn;
    },
    setReleaseInterceptor(fn) {
      releaseInterceptor = fn;
    },
    releaseOperatorOn,
    releaseExistingOriginOn,
  };
}

test('Witness 1 (A2a): OPEN sql_transactions-p1 read-only INSPECT tolerates 1/3 minority unavailability via live 2/3 quorum and fails closed without pause when quorum is lost',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createControlStabilityHarness(t);
    const controlActions = [];

    // Subcase 1-minority: 1/3 follower r1 INSPECT times out while live OPEN quorum {r2, r3}
    // responds cleanly -> read-only quorum authorizes CUT_OVER without pausing OPEN control.
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      if (payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.INSPECT &&
          payload.replicaId === h.r1.replicaId) {
        return buildDeliveryEnvelope({
          deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED,
          errorCode: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
          error: 'wait_bound_spent',
        });
      }
      return baseDeliver(address, payload, ...rest);
    });
    raiseParticipantCutoverPause(h.services);
    const minorityQuorum = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(minorityQuorum.outcome, OUTCOME.CUT_OVER, JSON.stringify(minorityQuorum));
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.OPEN);
    assert.equal(participantCutoverPauseOf(h.r3), null);
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false);

    // Subcase 1A (quorum lost): transport timeout (deliveryState=failed, wait_bound_spent)
    // on BOTH followers r1 and r2 INSPECT while sql_transactions-p1 leader r3 is OPEN ->
    // fails closed non-destructively without pausing OPEN control.
    controlActions.length = 0;
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      if (payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.INSPECT &&
          (payload.replicaId === h.r1.replicaId || payload.replicaId === h.r2.replicaId)) {
        return buildDeliveryEnvelope({
          deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED,
          errorCode: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
          error: 'wait_bound_spent',
        });
      }
      return baseDeliver(address, payload, ...rest);
    });

    const directControl = await h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
    assert.equal(participantCutoverPauseOf(h.r3), null,
      'OPEN sql_transactions-p1 leader must NEVER be paused on INSPECT unavailability');
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.OPEN);
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false,
      `zero PAUSE actions permitted on OPEN control: ${JSON.stringify(controlActions)}`);
    assert.equal(directControl.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(directControl));
    assert.equal(directControl.missingFact, MISSING_FACT.REPLICA_RELEASE_REPLY);
    assert.equal(directControl.blockedReplicaId, h.r1.replicaId);
    assert.equal(directControl.inspectNodeId, NODE_1);
    assert.equal(directControl.inspectReplicaId, h.r1.replicaId);
    assert.equal(directControl.deliveryState, TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED);
    assert.equal(directControl.phase, ACTION.INSPECT);

    // Dependent services-p1 probing OPEN control fails closed while control stays OPEN.
    controlActions.length = 0;
    raiseParticipantCutoverPause(h.services);
    const dependent = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(dependent.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(dependent));
    assert.equal(dependent.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
    assert.equal(dependent.controlOutcome, OUTCOME.UNAVAILABLE);
    assert.equal(dependent.controlMissingFact, MISSING_FACT.REPLICA_RELEASE_REPLY);
    assert.equal(dependent.controlPhase, ACTION.INSPECT);
    assert.equal(dependent.inspectNodeId, NODE_1);
    assert.equal(dependent.inspectReplicaId, h.r1.replicaId);
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.CLOSED,
      'dependent partition must stay fail-closed without control proof');
    assert.equal(participantCutoverPauseOf(h.r3), null,
      'dependent probe INSPECT failure must NEVER pause OPEN sql_transactions-p1');
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false);

    // Live SQL write on sql_transactions-p1 continues uninterrupted.
    const liveWrite = await h.r3.executeQuery(TX_INSERT_SQL, txInsertParams('1'.repeat(32)));
    assert.equal(liveWrite.success, true, JSON.stringify(liveWrite));
    assert.equal(await waitForCondition(() => {
      const r1Status = h.r1.raft.readStatus();
      const r3Status = h.r3.raft.readStatus();
      return r1Status.appliedIndex === r3Status.appliedIndex &&
        r1Status.commitIndex === r1Status.lastIndex;
    }, BUDGET_MS, 20), true, 'r1 applies the live write committed while OPEN');

    // Subcase 1B (quorum lost): delivered refusal carrying extra diagnostic fields (waitBoundSpent)
    // preserves EVERY field from unavailableCensus without pausing OPEN control.
    controlActions.length = 0;
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      if (payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.INSPECT &&
          (payload.replicaId === h.r1.replicaId || payload.replicaId === h.r2.replicaId)) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          [RESULT_FIELD]: {
            outcome: OUTCOME.UNAVAILABLE,
            missingFact: 'committed_membership_witness',
            reason: 'wait_bound_spent',
            waitBoundSpent: true,
          },
        });
      }
      return baseDeliver(address, payload, ...rest);
    });
    const deliveredUnavailable = await h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
    assert.equal(deliveredUnavailable.outcome, OUTCOME.UNAVAILABLE,
      JSON.stringify(deliveredUnavailable));
    assert.equal(deliveredUnavailable.missingFact, 'committed_membership_witness');
    assert.equal(deliveredUnavailable.blockedReplicaId, h.r1.replicaId);
    assert.equal(deliveredUnavailable.waitBoundSpent, true);
    assert.equal(deliveredUnavailable.retryAfterMs, BOUND.PAUSE_RETRY_AFTER_MS);
    assert.equal(participantCutoverPauseOf(h.r3), null);
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false);

    // Once fault clears, dependent cuts over read-only with zero PAUSE on control.
    controlActions.length = 0;
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      return baseDeliver(address, payload, ...rest);
    });
    const recovered = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(recovered.outcome, OUTCOME.CUT_OVER, JSON.stringify(recovered));
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.OPEN);
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false);
  });

test('Witness 2 (A2b): OPEN sql_transactions-p1 read-only INSPECT DRAIN_PENDING on unpaused lagging follower fails dependent closed without pausing OPEN control',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createControlStabilityHarness(t);

    // Allow the first entry-bearing APPEND to reach r1 (advancing r1.lastIndex), then
    // drop subsequent Raft messages to r1 so r1 stays OPEN & unpaused with real native
    // raft-rs lag (appliedIndex === commitIndex < lastIndex -> DRAIN_PENDING).
    let deliveredEntryAppendToR1 = false;
    let blockedAfterEntryAppend = false;
    const leaderPeer = String(h.r3.raft.readStatus().peerId);
    h.setRaftInterceptor((baseDeliver, address, payload, ...rest) => {
      if (address === h.r1Address && String(payload.from) === leaderPeer) {
        if (blockedAfterEntryAppend) return null;
        if (payload.message?.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
            payload.message.entries?.length > 0) {
          deliveredEntryAppendToR1 = true;
          blockedAfterEntryAppend = true;
          return baseDeliver(address, payload, ...rest);
        }
      }
      return baseDeliver(address, payload, ...rest);
    });

    const write = await h.r3.executeQuery(TX_INSERT_SQL, txInsertParams('2'.repeat(32)));
    assert.equal(write.success, true, JSON.stringify(write));
    assert.equal(deliveredEntryAppendToR1, true, 'entry-bearing APPEND reached r1');
    assert.equal(await waitForCondition(() => {
      const r1Status = h.r1.raft.readStatus();
      const r3Status = h.r3.raft.readStatus();
      return r1Status.lastIndex > r1Status.commitIndex &&
        r3Status.appliedIndex === r3Status.lastIndex &&
        r3Status.commitIndex === r3Status.lastIndex &&
        h.r3.proposalQueue.size === 0;
    }, BUDGET_MS, 20), true,
    'r1 must have real uncommitted log lag (lastIndex > commitIndex) while leader r3 is drained');
    assert.equal(participantCutoverPauseOf(h.r1), null, 'lagging follower r1 remains OPEN');
    assert.equal(participantCutoverPauseOf(h.r2), null);
    assert.equal(participantCutoverPauseOf(h.r3), null);

    const controlActions = [];
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      return baseDeliver(address, payload, ...rest);
    });

    const directDrain = await h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
    assert.equal(participantCutoverPauseOf(h.r3), null,
      'DRAIN_PENDING on unpaused lagging follower must NEVER pause OPEN control leader');
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false);
    assert.equal(directDrain.outcome, OUTCOME.DRAIN_PENDING, JSON.stringify(directDrain));
    assert.equal(directDrain.blockedReplicaId, h.r1.replicaId);
    assert.equal(directDrain.blockedDrain?.generation?.replicaId, h.r1.replicaId);
    assert.ok(directDrain.blockedDrain.work.lastIndex > directDrain.blockedDrain.work.commitIndex);
    assert.equal(directDrain.retryAfterMs, BOUND.PAUSE_RETRY_AFTER_MS);

    // Dependent services-p1 fails closed with controlOutcome=release_drain_pending.
    controlActions.length = 0;
    raiseParticipantCutoverPause(h.services);
    const dependentDrain = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(dependentDrain.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(dependentDrain));
    assert.equal(dependentDrain.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
    assert.equal(dependentDrain.controlOutcome, OUTCOME.DRAIN_PENDING);
    assert.equal(dependentDrain.controlBlockedDrain?.generation?.replicaId, h.r1.replicaId);
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.CLOSED);
    assert.equal(participantCutoverPauseOf(h.r3), null);
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false);

    // Restore Raft traffic; r1 drains naturally without control ever pausing, and dependent opens.
    h.setRaftInterceptor(null);
    assert.equal(await waitForCondition(() => {
      const r1Status = h.r1.raft.readStatus();
      const r3Status = h.r3.raft.readStatus();
      return r1Status.appliedIndex === r3Status.appliedIndex &&
        r1Status.commitIndex === r1Status.lastIndex;
    }, BUDGET_MS, 20), true, 'r1 catches up once Raft traffic resumes');

    controlActions.length = 0;
    const recovered = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(recovered.outcome, OUTCOME.CUT_OVER, JSON.stringify(recovered));
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.OPEN);
    assert.equal(participantCutoverPauseOf(h.r3), null);
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false);
  });

test('Witness 3 (safety controls): genuine defects (paused member, build mismatch, schema drift) on OPEN sql_transactions-p1 still fall through to PAUSE',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createControlStabilityHarness(t);
    const controlActions = [];
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      return baseDeliver(address, payload, ...rest);
    });

    // 3A: synced paused follower -> falls through to PAUSE+RESUME so follower reopens.
    raiseParticipantCutoverPause(h.r1);
    assert.equal(participantReleaseAdmissionOf(h.r1).state, ADMISSION.CLOSED);
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.OPEN);
    raiseParticipantCutoverPause(h.services);
    const reopenedFollower = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(reopenedFollower.outcome, OUTCOME.CUT_OVER, JSON.stringify(reopenedFollower));
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), true,
      'paused follower must engage authoritative PAUSE+RESUME');
    assert.equal(controlActions.some((entry) => entry.action === ACTION.RESUME), true);
    assert.equal(participantReleaseAdmissionOf(h.r1).state, ADMISSION.OPEN);
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.OPEN);

    // 3A-ii: r1 is OPEN with lag (DRAIN_PENDING checked first in sorted cohort) while r2 is
    // PAUSED -> allUnpaused is false, so cutover MUST still fall through to PAUSE (never
    // taking the non-destructive DRAIN_PENDING shortcut when any voter is paused).
    controlActions.length = 0;
    let deliveredAppendFor3Aii = false;
    let blockR1For3Aii = false;
    const leaderPeer = String(h.r3.raft.readStatus().peerId);
    h.setRaftInterceptor((baseDeliver, address, payload, ...rest) => {
      if (address === h.r1Address && String(payload.from) === leaderPeer) {
        if (blockR1For3Aii) return null;
        if (payload.message?.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
            payload.message.entries?.length > 0) {
          deliveredAppendFor3Aii = true;
          blockR1For3Aii = true;
          return baseDeliver(address, payload, ...rest);
        }
      }
      return baseDeliver(address, payload, ...rest);
    });
    const write3Aii = await h.r3.executeQuery(
      'DELETE FROM sql_transactions WHERE transaction_id = ?', ['3'.repeat(32)]);
    assert.equal(write3Aii.success, true, JSON.stringify(write3Aii));
    assert.equal(deliveredAppendFor3Aii, true);
    assert.equal(await waitForCondition(() =>
      h.r1.raft.readStatus().lastIndex > h.r1.raft.readStatus().commitIndex,
    BUDGET_MS, 20), true);
    raiseParticipantCutoverPause(h.r2);
    const pausedPlusLag = await h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
    assert.equal(pausedPlusLag.outcome, OUTCOME.DRAIN_PENDING, JSON.stringify(pausedPlusLag));
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), true,
      'DRAIN_PENDING with a paused voter must fall through to PAUSE');
    assert.notEqual(participantCutoverPauseOf(h.r3), null);
    h.setRaftInterceptor(null);
    assert.equal(await waitForCondition(() => {
      const leaderApplied = h.r3.raft.readStatus().appliedIndex;
      return [h.r1, h.r2, h.r3].every((member) => {
        const s = member.raft.readStatus();
        return s.appliedIndex === leaderApplied && s.commitIndex === s.lastIndex;
      });
    }, BUDGET_MS, 20), true);
    assert.equal((await h.releaseOperatorOn(NODE_3, CONTROL_PARTITION)).outcome, OUTCOME.CUT_OVER);

    // 3B: schema enforcer missing on OPEN control follower -> falls through to PAUSE & refuses closed.
    controlActions.length = 0;
    h.r1.db.exec('DROP TRIGGER sql_transactions_initial_lineage_v1');
    const schemaRefusal = await h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), true,
      `missing schema enforcer must enter PAUSE: ${JSON.stringify(schemaRefusal)}`);
    assert.equal(schemaRefusal.outcome, OUTCOME.CENSUS_REFUSED, JSON.stringify(schemaRefusal));
    assert.notEqual(participantCutoverPauseOf(h.r3), null,
      'single-follower schema drift must pause control admission fail-closed');
    // Drop on remaining voters too so authoritative ENABLE repairs all three voters via Raft.
    h.r2.db.exec('DROP TRIGGER sql_transactions_initial_lineage_v1');
    h.r3.db.exec('DROP TRIGGER sql_transactions_initial_lineage_v1');
    const firstRepair = await h.releaseOperatorOn(NODE_3, CONTROL_PARTITION);
    if (firstRepair.outcome === OUTCOME.DRAIN_PENDING) {
      assert.equal(await waitForCondition(() => {
        const leaderApplied = h.r3.raft.readStatus().appliedIndex;
        return [h.r1, h.r2, h.r3].every((member) => {
          const s = member.raft.readStatus();
          return s.appliedIndex === leaderApplied && s.commitIndex === s.lastIndex;
        });
      }, BUDGET_MS, 20), true, 'all three control voters apply the schema repair entry');
      const repaired = await h.releaseOperatorOn(NODE_3, CONTROL_PARTITION);
      assert.equal(repaired.outcome, OUTCOME.CUT_OVER, JSON.stringify(repaired));
    } else {
      assert.equal(firstRepair.outcome, OUTCOME.CUT_OVER, JSON.stringify(firstRepair));
    }
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.OPEN);

    // 3C: mismatched targetBuildDigest on OPEN control -> enters PAUSE & refuses BUILD_MISMATCH.
    controlActions.length = 0;
    const buildMismatch = await h.releaseExistingOriginOn(
      NODE_3, CONTROL_PARTITION, '0'.repeat(64));
    assert.equal(buildMismatch.outcome, OUTCOME.BUILD_MISMATCH, JSON.stringify(buildMismatch));
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), true,
      'build mismatch must enter PAUSE to close admission on mixed build');
    assert.notEqual(participantCutoverPauseOf(h.r3), null);
  });

test('Witness 4 (state/leader change safety): OPEN sql_transactions-p1 paused or stepping down mid-INSPECT never takes open-control shortcut',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createControlStabilityHarness(t);

    // 4A: r3 gets paused while r1 INSPECT is in flight and r1 INSPECT then fails UNAVAILABLE.
    const inspectHeld = Promise.withResolvers();
    const inspectContinue = Promise.withResolvers();
    const controlActions = [];
    let heldOnce = false;
    h.setReleaseInterceptor(async (baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      if (!heldOnce && payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.INSPECT && payload.replicaId === h.r1.replicaId) {
        heldOnce = true;
        inspectHeld.resolve();
        await inspectContinue.promise;
        return buildDeliveryEnvelope({
          deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED,
          errorCode: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
        });
      }
      return baseDeliver(address, payload, ...rest);
    });

    const probeWhilePaused = h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
    await inspectHeld.promise;
    raiseParticipantCutoverPause(h.r3);
    inspectContinue.resolve();
    const pausedResult = await probeWhilePaused;
    assert.equal(pausedResult.outcome, OUTCOME.CUT_OVER,
      `falling through to paused path after transient mid-INSPECT pause recovers: ${JSON.stringify(pausedResult)}`);
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), true,
      'once leader leaves OPEN mid-INSPECT, tryReadOnlyCurrentControlCutover must return null and enter PAUSE');

    // 4B: leadership transfers from r3 to r2 mid-INSPECT -> r3 must NOT take open shortcut.
    controlActions.length = 0;
    const transferHeld = Promise.withResolvers();
    const transferContinue = Promise.withResolvers();
    let heldTransfer = false;
    h.setReleaseInterceptor(async (baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      if (!heldTransfer && payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.INSPECT && payload.replicaId === h.r1.replicaId) {
        heldTransfer = true;
        transferHeld.resolve();
        await transferContinue.promise;
        return buildDeliveryEnvelope({
          deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED,
          errorCode: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
        });
      }
      return baseDeliver(address, payload, ...rest);
    });

    const probeDuringTransfer = h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
    await transferHeld.promise;
    await transferControlLeader(h.r3, h.r2, [h.r1, h.r2, h.r3]);
    transferContinue.resolve();
    const transferResult = await probeDuringTransfer;
    assert.notEqual(transferResult.outcome, OUTCOME.CUT_OVER,
      'former leader r3 must never answer CUT_OVER after stepping down mid-INSPECT');
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.CLOSED,
      'stepped-down r3 must remain CLOSED');
    assert.notEqual(transferResult.missingFact, MISSING_FACT.REPLICA_RELEASE_REPLY,
      `leadership loss mid-INSPECT must fall through instead of returning read-only open INSPECT refusal: ${JSON.stringify(transferResult)}`);
    assert.equal(transferResult.missingFact, 'committed_membership_witness',
      `post-step-down fallthrough re-reads RETIREMENT membership on former leader: ${JSON.stringify(transferResult)}`);
  });

test('Witness 5 (A3): paused sql_transactions-p1 refreshPausedControlCohort propagates OBSERVE_APPLIED_POSITION and refresh PAUSE unavailability instead of CENSUS_REFUSED',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createControlStabilityHarness(t);
    const leaderPeer = String(h.r3.raft.readStatus().peerId);

    // Isolate r1 from Raft replication, commit a real sql_transactions INSERT on quorum
    // {r3, r2} so r1 is locally drained (appliedIndex === commitIndex === lastIndex) but
    // its queryCensus.rowGenerationDigest lags behind leader r3.
    let dropRaftToR1 = true;
    h.setRaftInterceptor((baseDeliver, address, payload, ...rest) => {
      if (dropRaftToR1 && address === h.r1Address && String(payload.from) === leaderPeer) {
        return null;
      }
      return baseDeliver(address, payload, ...rest);
    });

    const committed = await h.r3.executeQuery(TX_INSERT_SQL, txInsertParams('5'.repeat(32)));
    assert.equal(committed.success, true, JSON.stringify(committed));
    assert.equal(await waitForCondition(() => {
      const r2Status = h.r2.raft.readStatus();
      const r3Status = h.r3.raft.readStatus();
      return r3Status.appliedIndex === r3Status.lastIndex &&
        r2Status.appliedIndex === r3Status.appliedIndex &&
        h.r1.raft.readStatus().appliedIndex < r3Status.appliedIndex &&
        h.r1.raft.readStatus().appliedIndex === h.r1.raft.readStatus().lastIndex;
    }, BUDGET_MS, 20), true, 'r1 must lag with locally drained work so refreshPausedControlCohort engages');

    // Subcase 5A: OBSERVE_APPLIED_POSITION to r1 fails with transport timeout (UNAVAILABLE).
    let observeIntercepted = 0;
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.OBSERVE_APPLIED_POSITION &&
          payload.replicaId === h.r1.replicaId) {
        observeIntercepted += 1;
        return buildDeliveryEnvelope({
          deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED,
          errorCode: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
        });
      }
      return baseDeliver(address, payload, ...rest);
    });

    raiseParticipantCutoverPause(h.r3);
    const observeRefusal = await h.releaseOperatorOn(NODE_3, CONTROL_PARTITION);
    assert.equal(observeIntercepted, 1, 'refreshPausedControlCohort must invoke OBSERVE_APPLIED_POSITION');
    assert.equal(observeRefusal.outcome, OUTCOME.UNAVAILABLE,
      `OBSERVE_APPLIED_POSITION unavailability must not be masked as release_census_refused: ${JSON.stringify(observeRefusal)}`);
    assert.equal(observeRefusal.missingFact, MISSING_FACT.REPLICA_RELEASE_REPLY);
    assert.equal(observeRefusal.blockedReplicaId, h.r1.replicaId);
    assert.equal(observeRefusal.deliveryState, TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED);
    assert.equal(observeRefusal.phase, ACTION.OBSERVE_APPLIED_POSITION);
    assert.equal(observeRefusal.retryAfterMs, BOUND.PAUSE_RETRY_AFTER_MS);
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.CLOSED);

    // Subcase 5A-ii: OBSERVE_APPLIED_POSITION returns terminal RELEASE_DEADLINE -> propagated
    // without retryAfterMs and never masked as CENSUS_REFUSED.
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.OBSERVE_APPLIED_POSITION &&
          payload.replicaId === h.r1.replicaId) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          [RESULT_FIELD]: {
            outcome: OUTCOME.UNAVAILABLE,
            releaseId: payload.release?.releaseId ?? null,
            partitionId: CONTROL_PARTITION,
            phase: ACTION.OBSERVE_APPLIED_POSITION,
            missingFact: MISSING_FACT.RELEASE_DEADLINE,
          },
        });
      }
      return baseDeliver(address, payload, ...rest);
    });
    const deadlineRefusal = await h.releaseOperatorOn(NODE_3, CONTROL_PARTITION);
    assert.equal(deadlineRefusal.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(deadlineRefusal));
    assert.equal(deadlineRefusal.missingFact, MISSING_FACT.RELEASE_DEADLINE);
    assert.equal(deadlineRefusal.blockedReplicaId, h.r1.replicaId);
    assert.equal(deadlineRefusal.phase, ACTION.OBSERVE_APPLIED_POSITION);
    assert.equal(Object.hasOwn(deadlineRefusal, 'retryAfterMs'), false,
      'terminal RELEASE_DEADLINE must never gain retryAfterMs');

    // Subcase 5B: OBSERVE_APPLIED_POSITION succeeds, then refresh PAUSE to r1 fails UNAVAILABLE.
    let r1PauseCount = 0;
    let refreshPauseFailed = 0;
    let keepAliveTimer = null;
    h.setReleaseInterceptor(async (baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION &&
          payload.replicaId === h.r1.replicaId) {
        if (payload.action === ACTION.OBSERVE_APPLIED_POSITION) {
          // Allow r1 to catch up so OBSERVE_APPLIED_POSITION completes cleanly;
          // drive a ref'd tick timer because raft-rs timers are unref'd.
          dropRaftToR1 = false;
          keepAliveTimer = setInterval(() => {
            void h.r3.raft.tick();
          }, 20);
        }
        if (payload.action === ACTION.PAUSE) {
          r1PauseCount += 1;
          if (r1PauseCount === 2) {
            refreshPauseFailed += 1;
            return buildDeliveryEnvelope({
              deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.DEFERRED,
              errorCode: OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE,
            });
          }
        }
      }
      return baseDeliver(address, payload, ...rest);
    });

    let refreshPauseRefusal;
    try {
      refreshPauseRefusal = await h.releaseOperatorOn(NODE_3, CONTROL_PARTITION);
    } finally {
      if (keepAliveTimer !== null) clearInterval(keepAliveTimer);
    }
    assert.equal(refreshPauseFailed, 1, 'refresh PAUSE on r1 must be intercepted');
    assert.equal(refreshPauseRefusal.outcome, OUTCOME.UNAVAILABLE,
      `refresh PAUSE unavailability must not be masked as release_census_refused: ${JSON.stringify(refreshPauseRefusal)}`);
    assert.equal(refreshPauseRefusal.missingFact, MISSING_FACT.REPLICA_RELEASE_REPLY);
    assert.equal(refreshPauseRefusal.blockedReplicaId, h.r1.replicaId);
    assert.equal(refreshPauseRefusal.deliveryState, TRANSPORT_DELIVERY_OUTCOME_STATE.DEFERRED);
    assert.equal(refreshPauseRefusal.phase, ACTION.PAUSE);
    assert.equal(refreshPauseRefusal.retryAfterMs, BOUND.PAUSE_RETRY_AFTER_MS);
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.CLOSED);

    // Subcase 5C: without faults, paused control recovers cleanly to CUT_OVER and reopens all voters.
    h.setReleaseInterceptor(null);
    const healed = await h.releaseOperatorOn(NODE_3, CONTROL_PARTITION);
    assert.equal(healed.outcome, OUTCOME.CUT_OVER, JSON.stringify(healed));
    assert.equal(participantReleaseAdmissionOf(h.r1).state, ADMISSION.OPEN);
    assert.equal(participantReleaseAdmissionOf(h.r2).state, ADMISSION.OPEN);
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.OPEN);
    const verifiedReply = deliveryAnswerOf(
      buildDeliveryEnvelope({acknowledged: true}, {[RESULT_FIELD]: healed}),
    );
    assert.equal(verifiedReply[RESULT_FIELD].outcome, OUTCOME.CUT_OVER);
  });

function timeoutDeliveryEnvelope() {
  return buildDeliveryEnvelope({
    deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED,
    errorCode: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
    error: 'wait_bound_spent',
  });
}

async function assertUnavailableWithDefectEntersPause(h, interceptR2Inspect, label) {
  const controlActions = [];
  h.setReleaseInterceptor(async (baseDeliver, address, payload, ...rest) => {
    if (payload.partitionId === CONTROL_PARTITION) {
      controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
    }
    if (payload.partitionId === CONTROL_PARTITION && payload.action === ACTION.INSPECT) {
      if (payload.replicaId === h.r1.replicaId) return timeoutDeliveryEnvelope();
      if (payload.replicaId === h.r2.replicaId && interceptR2Inspect !== null) {
        return interceptR2Inspect(baseDeliver, address, payload, ...rest);
      }
    }
    return baseDeliver(address, payload, ...rest);
  });
  const result = await h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
  assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), true,
    `${label}: must enter PAUSE instead of open shortcut: ${JSON.stringify(result)}`);
  assert.notEqual(participantCutoverPauseOf(h.r3), null, `${label}: leader r3 must pause`);
  assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.CLOSED);
  h.setReleaseInterceptor(null);
  const healed = await h.releaseExistingOriginOn(NODE_3, CONTROL_PARTITION);
  assert.equal(healed.outcome, OUTCOME.CUT_OVER, `${label} recovery: ${JSON.stringify(healed)}`);
  for (const member of [h.r1, h.r2, h.r3]) {
    assert.equal(participantReleaseAdmissionOf(member).state, ADMISSION.OPEN);
  }
  return result;
}

function mutateObservedInspectReply(mutator) {
  return async (baseDeliver, address, payload, ...rest) => {
    const delivered = await baseDeliver(address, payload, ...rest);
    const facts = deliveryAnswerOf(delivered)?.[RESULT_FIELD];
    assert.equal(facts?.outcome, OUTCOME.OBSERVED);
    return buildDeliveryEnvelope({acknowledged: true}, {[RESULT_FIELD]: mutator(facts)});
  };
}

test('Witness 6 (B1): OPEN sql_transactions-p1 with UNAVAILABLE follower never skips PAUSE when another voter is paused, INVALID, or has a non-transient defect',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createControlStabilityHarness(t);

    // 6A: synced paused follower r2 + UNAVAILABLE follower r1 while leader r3 is OPEN ->
    // must enter PAUSE (never leave paused follower r2 permanently unhealed) and heal on retry.
    raiseParticipantCutoverPause(h.r2);
    assert.equal(participantReleaseAdmissionOf(h.r2).state, ADMISSION.CLOSED);
    assert.equal(participantReleaseAdmissionOf(h.r3).state, ADMISSION.OPEN);
    const pausedPlusUnavailable = await assertUnavailableWithDefectEntersPause(
      h, null, 'synced paused follower + UNAVAILABLE follower',
    );
    assert.equal(pausedPlusUnavailable.outcome, OUTCOME.UNAVAILABLE);

    // 6B: UNAVAILABLE follower r1 + INVALID follower r2 while leader r3 is OPEN ->
    // must enter PAUSE (never mask r2 OUTCOME.INVALID behind r1 OUTCOME.UNAVAILABLE).
    await assertUnavailableWithDefectEntersPause(
      h,
      () => buildDeliveryEnvelope({acknowledged: true}, {
        [RESULT_FIELD]: {
          outcome: OUTCOME.INVALID,
          partitionId: CONTROL_PARTITION,
          phase: ACTION.INSPECT,
        },
      }),
      'UNAVAILABLE follower + INVALID follower',
    );

    // 6C: UNAVAILABLE follower r1 + unpaused OBSERVED follower r2 with non-transient defects
    // (blocking topology, rowid ceiling reached, unreplicated origin) -> must enter PAUSE.
    const nonTransientMutations = [
      [
        'blocking topology on OBSERVED follower',
        (facts) => ({
          ...facts,
          topology: {
            kind: TOPOLOGY_TRANSITION_KIND.UNAVAILABLE,
            state: null,
            reason: 'transition_read_unavailable',
          },
        }),
      ],
      [
        'rowid ceiling reached on OBSERVED follower',
        (facts) => ({
          ...facts,
          rowid: {
            kind: 'rowid',
            maximum: String(PARTITION_ROWID_LIMIT.CEILING),
            belowCeiling: false,
          },
        }),
      ],
      [
        'unreplicated origin (appliedIndex < originIndex) on OBSERVED follower',
        (facts) => ({
          ...facts,
          membership: {...facts.membership, appliedIndex: facts.origin.originIndex - 1},
        }),
      ],
    ];
    for (const [label, mutator] of nonTransientMutations) {
      await assertUnavailableWithDefectEntersPause(
        h, mutateObservedInspectReply(mutator), label,
      );
    }
  });

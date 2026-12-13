// Real admitted 3-voter sql_transactions-p1 + dependent services-p1 + real MessageRouter.
// Proves:
// 1. Live OPEN control quorum (2/3) authorizes dependent EXISTING_ORIGIN cutover without
//    waiting on a blackholed/restarting minority voter or pausing sql_transactions-p1,
//    while quorum loss, hard vetoes, single-node RF3 census, and mid-release control loss
//    remain strictly fail-closed.
// 2. Priority participant-release and membership-recovery RPCs carry canonical
//    deliverySource classified into target:priority-control-plane (CRITICAL_RESERVE_PROTECTED),
//    isolated from target:critical-fallback saturation, while ordinary partitions stay off
//    the priority reserve.
// 3. reconcileRefusedCutover never leaks sql_transactions-p1 inspectNodeId into dependent
//    tryAutonomousPermanentMemberLossRecovery, and releaseControlOwnerFirst threads trace hops.
import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';

import {formAdmittedGroup} from './partition-admitted-group-fixture.js';
import {createLoopbackTransport, waitForCondition} from './partition-service-test-support.js';
import {TABLES} from '../../src/constants/index.js';
import {ReplicaHandler} from '../../src/node/replica-handler-class.js';
import {
  askParticipantRelease,
  requestParticipantRelease,
} from '../../src/node/participant-release-client.js';
import {runParticipantCutover} from '../../src/node/replica-handler-participant-cutover.js';
import {createReleaseTrace} from '../../src/node/participant-release-diagnostic-observation.js';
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
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {MessageRouter} from '../../src/transport/message-router.js';
import {
  resolveDeliverySourceAdmissionKey,
  resolvePendingSourceLimit,
} from '../../src/transport/message-router-delivery-source-admission.js';
import {MESSAGE_ROUTER_LITERAL} from '../../src/transport/message-router-shared-vocabulary.js';
import {
  buildDeliveryEnvelope,
  deliveryAnswerOf,
  TRANSPORT_DELIVERY_OUTCOME_STATE,
} from '../../src/transport/transport-semantic-outcome.js';
import {ROUTER_MESSAGE_TIMEOUT_ERROR_CODE} from '../../src/transport/transport-error-codes.js';
import {
  ReplicaOperationMessageType,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  readCommittedMembershipStamp,
} from '../../src/rebalancer/committed-membership-bootstrap-read.js';
import {
  executePermanentMemberLossRecovery,
} from '../../src/node/replica-handler-membership-recovery.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

const CONTROL_PARTITION = INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS];
const SERVICES_PARTITION = INITIAL_PARTITION_IDS[TABLES.SERVICES];
const NODE_1 = 'quorum-ctrl-node-1';
const NODE_2 = 'quorum-ctrl-node-2';
const NODE_3 = 'quorum-ctrl-node-3';
const BUDGET_MS = 20000;
const TEST_TIMEOUT_MS = 60000;

function isCohortCaughtUp(leaderService, cohort) {
  const leader = leaderService.raft.readStatus();
  if (leader.role !== RAFT_ROLE.LEADER ||
      leader.appliedIndex !== leader.lastIndex ||
      leader.commitIndex !== leader.lastIndex) {
    return false;
  }
  return cohort.every((member) => {
    const status = member.raft.readStatus();
    return status.leaderId === leaderService.replicaId &&
      status.term === leader.term &&
      status.appliedIndex === leader.appliedIndex &&
      status.commitIndex === status.lastIndex;
  });
}

async function transferLeader(fromService, toService, cohort) {
  const transfer = await turnChainValue(fromService.raft.transferLeadership({
    successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED,
    replicaIdentity: toService.replicaId,
  }));
  assert.ok(transfer, 'transferLeadership returned a turn answer');
  assert.equal(
    await waitForCondition(() => isCohortCaughtUp(toService, cohort), BUDGET_MS, 20),
    true,
    `${toService.replicaId} must become leader and replicate new-term no-op`,
  );
}

function buildHintBridge(hintFn) {
  if (hintFn === null) return {};
  return {
    sqlQueryEngine: {
      queryExecutor: {
        bootstrapTopologySnapshotOwner: {
          resolveCanonicalPartitionLeaderNodeId: (partitionId) => hintFn(partitionId),
        },
      },
    },
  };
}

async function createQuorumHarness(t, {servicesMembers = [[`${SERVICES_PARTITION}-r1`, NODE_1]]} = {}) {
  const transport = createLoopbackTransport();
  const baseDeliver = transport.deliver.bind(transport);
  let releaseInterceptor = null;

  transport.deliver = function(address, payload, ...rest) {
    if (payload?.type === PARTICIPANT_RELEASE_TYPE && releaseInterceptor !== null) {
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
    tempPrefix: 'quorum-open-ctrl-',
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
    members: servicesMembers,
    tempPrefix: 'quorum-open-services-',
    budgetMs: BUDGET_MS,
    transport,
    serviceOptions: {
      tableId: TABLES.SERVICES,
      tableName: TABLES.SERVICES,
      schema: SERVICES_SCHEMA,
    },
  });

  const [r1, r2, r3] = controlGroup.services;
  const servicesList = servicesGroup.services;
  const [services] = servicesList;
  const handlers = new Map();
  const dataDir = path.dirname(controlGroup.dbFileOf(controlMembers[0]));
  const hintRef = {nodeId: NODE_3};

  t.after(async () => {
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
    const handler = new ReplicaHandler({
      nodeId,
      ownerIncarnation: 1,
      systemTableCache: sysCache,
      cdcIntegrationService: buildHintBridge(hintFn),
      createPartitionService: (options) => new PartitionService(options),
      messageRouter: transport,
      dataDir,
    });
    handler.registerWithRouter(transport);
    await handler.participantReleaseRecovery.shutdown();
    handlers.set(nodeId, handler);
  }
  handlers.get(NODE_1).localServices.set(r1.replicaId, r1);
  handlers.get(NODE_2).localServices.set(r2.replicaId, r2);
  handlers.get(NODE_3).localServices.set(r3.replicaId, r3);
  for (let i = 0; i < servicesList.length; i += 1) {
    const [, memberNodeId] = servicesMembers[i];
    handlers.get(memberNodeId).localServices.set(servicesList[i].replicaId, servicesList[i]);
  }

  await transferLeader(r1, r3, [r1, r2, r3]);

  const build = await runtimeBuildProvenance();
  assert.equal(build.state, 'measured', build.reason);

  const releaseOperatorOn = (nodeId, partitionId) =>
    handlers.get(nodeId).participantReleaseRecovery.releaseOperator({
      partitionId,
      targetBuildDigest: build.digest,
      deadlineAtMs: handlers.get(nodeId).timeSource.now() + BUDGET_MS,
    });

  const releaseExistingOriginOn = (nodeId, partitionId, deadlineDeltaMs = BUDGET_MS) =>
    requestParticipantRelease(handlers.get(nodeId), {
      partitionId,
      nodeId,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.EXISTING_ORIGIN,
      deadlineAtMs: handlers.get(nodeId).timeSource.now() + deadlineDeltaMs,
    });

  assert.equal((await releaseOperatorOn(NODE_3, CONTROL_PARTITION)).outcome, OUTCOME.CUT_OVER);
  assert.equal((await releaseOperatorOn(NODE_1, SERVICES_PARTITION)).outcome, OUTCOME.CUT_OVER);

  return {
    r1, r2, r3, services, servicesList, handlers, build, hintRef, transport,
    setReleaseInterceptor(fn) {
      releaseInterceptor = fn;
    },
    releaseOperatorOn,
    releaseExistingOriginOn,
  };
}

function timeoutEnvelope() {
  return buildDeliveryEnvelope({
    deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED,
    errorCode: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
    error: 'wait_bound_spent',
  });
}

function mutateInspectReply(mutator) {
  return async (baseDeliver, address, payload, ...rest) => {
    const delivered = await baseDeliver(address, payload, ...rest);
    const facts = deliveryAnswerOf(delivered)?.[RESULT_FIELD];
    assert.equal(facts?.outcome, OUTCOME.OBSERVED);
    return buildDeliveryEnvelope({acknowledged: true}, {[RESULT_FIELD]: mutator(facts)});
  };
}

test('RED 1: live 2/3 OPEN control quorum completes dependent EXISTING_ORIGIN quickly without pause, while quorum loss and hard vetoes stay fail-closed',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createQuorumHarness(t);

    // 1A: Blackhole 1/3 minority voter (r1) so its INSPECT hangs for the full
    // BOUND.REQUEST_TIMEOUT_MS (5000ms) leaf timeout (simulating a restarting/congested voter).
    // Live OPEN quorum {r2, r3} must authorize dependent services-p1 quickly (< 2000ms)
    // without waiting 5000ms or pausing sql_transactions-p1.
    const blackholeTimers = [];
    const releaseBlackhole = Promise.withResolvers();
    t.after(() => {
      releaseBlackhole.resolve();
      for (const timer of blackholeTimers) clearTimeout(timer);
    });
    const controlActions = [];
    const controlReleaseAnswers = [];
    h.setReleaseInterceptor(async (baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
        if (payload.action === ACTION.INSPECT && payload.replicaId === h.r1.replicaId) {
          await Promise.race([
            releaseBlackhole.promise,
            new Promise((resolve) => {
              blackholeTimers.push(setTimeout(resolve, BOUND.REQUEST_TIMEOUT_MS));
            }),
          ]);
          return timeoutEnvelope();
        }
      }
      const response = await baseDeliver(address, payload, ...rest);
      if (payload.partitionId === CONTROL_PARTITION && payload.action === ACTION.RELEASE) {
        controlReleaseAnswers.push(deliveryAnswerOf(response)?.[RESULT_FIELD]);
      }
      return response;
    });

    raiseParticipantCutoverPause(h.services);
    const startMs = Date.now();
    const quorumAnswer = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    const elapsedMs = Date.now() - startMs;
    releaseBlackhole.resolve();
    for (const timer of blackholeTimers) clearTimeout(timer);

    assert.equal(quorumAnswer.outcome, OUTCOME.CUT_OVER, JSON.stringify(quorumAnswer));
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.OPEN);
    assert.ok(elapsedMs < BOUND.REQUEST_TIMEOUT_MS / 2,
      `expected quorum settlement well below ${BOUND.REQUEST_TIMEOUT_MS}ms leaf timeout, got ${elapsedMs}ms`);
    assert.equal(participantCutoverPauseOf(h.r3), null,
      'OPEN control leader r3 must not be paused');
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), false,
      `zero PAUSE allowed on OPEN control: ${JSON.stringify(controlActions)}`);
    assert.ok(controlReleaseAnswers.length >= 2,
      'both pre-PAUSE and pre-RESUME control gates must still execute');
    assert.ok(controlReleaseAnswers.every((ans) =>
      ans?.outcome === OUTCOME.CUT_OVER && ans.census.length >= 2),
    `every control CUT_OVER census must carry >= quorum (2/3) voters: ${JSON.stringify(controlReleaseAnswers)}`);

    // 1B: Negative control — 2/3 control voters unreachable (quorum lost) -> strictly fail-closed.
    controlActions.length = 0;
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
        if (payload.action === ACTION.INSPECT &&
            (payload.replicaId === h.r1.replicaId || payload.replicaId === h.r2.replicaId)) {
          return timeoutEnvelope();
        }
      }
      return baseDeliver(address, payload, ...rest);
    });
    raiseParticipantCutoverPause(h.services);
    const lostQuorum = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(lostQuorum.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(lostQuorum));
    assert.equal(lostQuorum.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.CLOSED,
      'quorum loss must keep services-p1 CLOSED');
    assert.equal(participantCutoverPauseOf(h.r3), null,
      'quorum loss unavailability must not destructively pause OPEN control');

    // 1C: Negative controls — hard vetoes on live minority voter r1 even while {r2, r3} are OPEN.
    const hardVetoes = [
      ['BUILD_MISMATCH on r1', (facts) => ({...facts, buildDigest: '0'.repeat(64)})],
      ['mismatched origin on r1', (facts) => ({
        ...facts,
        origin: {originIndex: facts.origin.originIndex + 1, originTerm: facts.origin.originTerm},
      })],
      ['mismatched schema enforcer on r1', (facts) => ({
        ...facts,
        queryCensus: {
          ...facts.queryCensus,
          enforcement: {...facts.queryCensus.enforcement, enforcerDigest: 'f'.repeat(64)},
        },
      })],
      ['topologyBlocking on r1', (facts) => ({
        ...facts,
        topology: {kind: TOPOLOGY_TRANSITION_KIND.UNAVAILABLE, state: null, reason: 'blocked'},
      })],
      ['newer term/leader on r1', (facts) => ({
        ...facts,
        leaderReplicaId: h.r1.replicaId,
        membership: {...facts.membership, term: facts.membership.term + 1},
      })],
    ];
    for (const [label, mutator] of hardVetoes) {
      controlActions.length = 0;
      h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
        if (payload.partitionId === CONTROL_PARTITION) {
          controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
        }
        if (payload.partitionId === CONTROL_PARTITION &&
            (payload.action === ACTION.INSPECT || payload.action === ACTION.PAUSE) &&
            payload.replicaId === h.r1.replicaId) {
          return mutateInspectReply(mutator)(baseDeliver, address, payload, ...rest);
        }
        return baseDeliver(address, payload, ...rest);
      });
      raiseParticipantCutoverPause(h.services);
      const vetoed = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
      assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), true,
        `${label} must abort read-only quorum and enter PAUSE: ` +
        JSON.stringify(controlActions));
      assert.notEqual(vetoed.outcome, OUTCOME.CUT_OVER,
        `${label} must refuse fail-closed: ${JSON.stringify(vetoed)}`);
      assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.CLOSED,
        `${label} must keep services-p1 CLOSED`);
      // Heal control back to OPEN before next subcase.
      h.setReleaseInterceptor(null);
      const healed = await h.releaseOperatorOn(NODE_3, CONTROL_PARTITION);
      assert.equal(healed.outcome, OUTCOME.CUT_OVER);
    }

    // 1C-paused: synced paused follower r1 -> MUST fall through to authoritative PAUSE -> RESUME
    // and reopen r1 instead of being bypassed by {r2, r3} quorum.
    controlActions.length = 0;
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION) {
        controlActions.push({action: payload.action, replicaId: payload.replicaId ?? null});
      }
      return baseDeliver(address, payload, ...rest);
    });
    raiseParticipantCutoverPause(h.r1);
    raiseParticipantCutoverPause(h.services);
    const healedPaused = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(healedPaused.outcome, OUTCOME.CUT_OVER, JSON.stringify(healedPaused));
    assert.equal(controlActions.some((entry) => entry.action === ACTION.PAUSE), true,
      `synced paused follower must fall through to PAUSE->RESUME: ${JSON.stringify(controlActions)}`);
    assert.equal(participantReleaseAdmissionOf(h.r1).state, ADMISSION.OPEN);
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.OPEN);

    // 1D: controlReleaseAnswerValid rejects a single-voter (1/3) census on an RF3 control group.
    h.setReleaseInterceptor(async (baseDeliver, address, payload, ...rest) => {
      const response = await baseDeliver(address, payload, ...rest);
      if (payload.partitionId === CONTROL_PARTITION && payload.action === ACTION.RELEASE) {
        const answer = deliveryAnswerOf(response)?.[RESULT_FIELD];
        if (answer?.outcome === OUTCOME.CUT_OVER && Array.isArray(answer.census)) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            [RESULT_FIELD]: {...answer, census: [answer.census[0]]},
          });
        }
      }
      return response;
    });
    raiseParticipantCutoverPause(h.services);
    const singleVoterRefused = await h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    assert.equal(singleVoterRefused.outcome, OUTCOME.UNAVAILABLE,
      JSON.stringify(singleVoterRefused));
    assert.equal(singleVoterRefused.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.CLOSED,
      'single-voter census on RF3 group must never authorize dependent release');

    // 1E: Control leader closes/loses leadership mid-release (between pre-PAUSE and pre-RESUME).
    const pauseEntered = Promise.withResolvers();
    const pauseContinue = Promise.withResolvers();
    let heldPause = false;
    h.setReleaseInterceptor(async (baseDeliver, address, payload, ...rest) => {
      const response = await baseDeliver(address, payload, ...rest);
      if (!heldPause && payload.partitionId === SERVICES_PARTITION &&
          payload.action === ACTION.PAUSE) {
        heldPause = true;
        pauseEntered.resolve();
        await pauseContinue.promise;
      }
      return response;
    });
    raiseParticipantCutoverPause(h.services);
    const midReleasePromise = h.releaseExistingOriginOn(NODE_1, SERVICES_PARTITION);
    await pauseEntered.promise;
    // Shut down control leader r3 mid-release so pre-RESUME gate sees control loss.
    await h.r3.shutdown();
    pauseContinue.resolve();
    const midReleaseLost = await midReleasePromise;
    assert.equal(midReleaseLost.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(midReleaseLost));
    assert.equal(midReleaseLost.missingFact, MISSING_FACT.CURRENT_CONTROL_OWNER);
    assert.equal(participantReleaseAdmissionOf(h.services).state, ADMISSION.CLOSED,
      'control leader loss mid-release must refuse pre-RESUME fail-closed');
  });

test('RED 2: priority participant-release and membership-recovery RPCs use priority control-plane admission and survive critical-fallback saturation',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const captured = [];
    const owner = {
      nodeId: 'sender-node',
      timeSource: {now: () => 10_000},
      messageRouter: {
        async deliver(address, payload, options) {
          captured.push({address, payload, options});
          return buildDeliveryEnvelope({acknowledged: true}, {
            [RESULT_FIELD]: {outcome: OUTCOME.OBSERVED},
          });
        },
      },
    };

    const priorityPartitions = [
      INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS],
      INITIAL_PARTITION_IDS[TABLES.SERVICES],
      INITIAL_PARTITION_IDS[TABLES.NODES],
      INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS],
      INITIAL_PARTITION_IDS[TABLES.PARTITIONS],
      INITIAL_PARTITION_IDS[TABLES.TABLES],
      INITIAL_PARTITION_IDS[TABLES.SCHEMA_OPERATIONS],
      INITIAL_PARTITION_IDS[TABLES.CONTROL_PLANE_PUBLICATIONS],
    ];
    for (const partitionId of priorityPartitions) {
      captured.length = 0;
      await askParticipantRelease(owner, 'remote-node', {
        partitionId,
        action: ACTION.INSPECT,
        deadlineAtMs: 20_000,
      });
      assert.equal(captured.length, 1);
      const opts = captured[0].options;
      assert.equal(opts.deliveryPriority, 'critical');
      assert.equal(typeof opts.deliverySource, 'string',
        `${partitionId} must set canonical deliverySource`);
      assert.equal(
        resolveDeliverySourceAdmissionKey(opts.deliverySource, opts.deliveryPriority),
        MESSAGE_ROUTER_LITERAL.STRING_TARGET_PRIORITY_CONTROL_PLANE,
        `${partitionId} deliverySource=${opts.deliverySource} must classify as priority control plane`,
      );
      const limit = resolvePendingSourceLimit(
        {maxPending: 64, criticalReserve: 16},
        opts.deliveryPriority,
        opts.deliverySource,
      );
      assert.equal(limit, 48, `${partitionId} must receive CRITICAL_RESERVE_PROTECTED pending limit`);
    }

    // Ordinary non-priority partitions stay strictly OFF the priority reserve.
    for (const partitionId of ['user_orders-p1', 'service_instances-p1']) {
      captured.length = 0;
      await askParticipantRelease(owner, 'remote-node', {
        partitionId,
        action: ACTION.INSPECT,
        deadlineAtMs: 20_000,
      });
      const opts = captured[0].options;
      assert.equal(typeof opts.deliverySource, 'string',
        `${partitionId} must set canonical deliverySource`);
      assert.equal(
        resolveDeliverySourceAdmissionKey(opts.deliverySource, opts.deliveryPriority),
        MESSAGE_ROUTER_LITERAL.STRING_TARGET_CRITICAL_FALLBACK,
        `non-priority ${partitionId} must stay in target:critical-fallback (off priority reserve)`,
      );
      const limit = resolvePendingSourceLimit(
        {maxPending: 64, criticalReserve: 16},
        opts.deliveryPriority,
        opts.deliverySource,
      );
      assert.equal(limit, 8, `non-priority ${partitionId} must stay bounded by 1/8 fallback cap`);
    }

    // Real MessageRouter saturation proof: saturate target:critical-fallback (8/8),
    // verify ordinary participant-release rejects while priority participant-release admits.
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'local-node',
      nodeAddress: 'ws://local-node:7000',
      startServer: false,
      outboundQueueMaxConcurrent: 1,
      outboundQueueMaxPending: 64,
      outboundQueueCriticalReserve: 16,
    });
    await router.initialize();
    let releaseHead = null;
    const headDelivery = router.enqueueOutbound(
      'remote-node',
      () => new Promise((resolve) => {
        releaseHead = () => resolve({acknowledged: true});
      }),
      {deliveryPriority: 'critical'},
    );
    await Promise.resolve();

    const fallbackDeliveries = [];
    for (let i = 0; i < 8; i += 1) {
      fallbackDeliveries.push(router.enqueueOutbound(
        'remote-node',
        async () => ({acknowledged: true, i}),
        {
          deliveryPriority: 'critical',
          targetAddress: 'remote-node/partition/user_orders-p1-r4',
          message: {},
        },
      ));
      await Promise.resolve();
    }

    // Capture exact options produced by askParticipantRelease for ordinary vs priority partitions.
    const optionsOf = async (partitionId) => {
      captured.length = 0;
      await askParticipantRelease(owner, 'remote-node', {
        partitionId, action: ACTION.INSPECT, deadlineAtMs: 20_000,
      });
      return captured[0].options;
    };
    const ordinaryOpts = await optionsOf('user_orders-p1');
    const sqlTxOpts = await optionsOf(INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS]);
    const servicesOpts = await optionsOf(INITIAL_PARTITION_IDS[TABLES.SERVICES]);
    const nodesOpts = await optionsOf(INITIAL_PARTITION_IDS[TABLES.NODES]);

    await assert.rejects(
      router.enqueueOutbound(
        'remote-node',
        async () => ({acknowledged: true}),
        {
          deliveryPriority: ordinaryOpts.deliveryPriority,
          deliverySource: ordinaryOpts.deliverySource,
          targetAddress: 'remote-node/service/replica-handler',
          message: {type: PARTICIPANT_RELEASE_TYPE, partitionId: 'user_orders-p1'},
        },
      ),
      /queue/i,
      'ordinary participant-release must be rejected when target:critical-fallback is saturated',
    );

    const priorityEnqueued = [];
    for (const [partitionId, opts] of [
      [INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS], sqlTxOpts],
      [INITIAL_PARTITION_IDS[TABLES.SERVICES], servicesOpts],
      [INITIAL_PARTITION_IDS[TABLES.NODES], nodesOpts],
    ]) {
      priorityEnqueued.push(router.enqueueOutbound(
        'remote-node',
        async () => ({acknowledged: true, partitionId}),
        {
          deliveryPriority: opts.deliveryPriority,
          deliverySource: opts.deliverySource,
          targetAddress: 'remote-node/service/replica-handler',
          message: {type: PARTICIPANT_RELEASE_TYPE, partitionId},
        },
      ));
      await Promise.resolve();
    }

    releaseHead();
    await headDelivery;
    await Promise.all(fallbackDeliveries);
    await Promise.all(priorityEnqueued);
    await router.shutdown();

    // Same-class audit: replica-handler-membership-recovery.js sets canonical deliverySource too.
    const recoveryDeliveries = [];
    const makeRecoveryHandler = (partitionId) => {
      const leaderService = {
        partitionId,
        replicaId: `${partitionId}-r1`,
        isShutdown: false,
        db: {},
        raft: {
          readStatus: () => ({
            role: RAFT_ROLE.LEADER,
            term: 1,
            configurationKey: 'cfg-1',
            membershipGenerationIndex: 1,
            commitIndex: 5,
            appliedIndex: 5,
            confChangePending: false,
          }),
          readCommittedMembership: async () => ({
            kind: 'committed',
            voters: ['1', '2', '3'],
            votersOutgoing: [],
            learners: ['4'],
            learnersNext: [],
            identities: {
              '1': `${partitionId}-r1`,
              '2': `${partitionId}-r2`,
              '3': `${partitionId}-r3`,
              '4': `${partitionId}-r4`,
            },
            configurationKey: 'cfg-1',
            membershipGenerationIndex: 1,
            term: 1,
            appliedIndex: 5,
          }),
        },
        evaluatePartitionLearnerCatchUp: () => ({caughtUp: false}),
      };
      return {
        nodeId: 'leader-node',
        shuttingDown: false,
        timeSource: {now: () => 10_000},
        membershipRecoveryInFlight: new Map(),
        localServices: new Map([[leaderService.replicaId, leaderService]]),
        getTrackedService: (id) => (id === leaderService.replicaId ? leaderService : null),
        messageRouter: {
          async deliver(address, payload, options) {
            recoveryDeliveries.push({partitionId, address, payload, options});
            return buildDeliveryEnvelope({acknowledged: true}, {
              targetObservation: {
                appliedIndex: 1,
                configurationKey: 'cfg-1',
                membershipGenerationIndex: 1,
              },
            });
          },
        },
      };
    };

    for (const [partitionId, expectedKey] of [
      [INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS],
        MESSAGE_ROUTER_LITERAL.STRING_TARGET_PRIORITY_CONTROL_PLANE],
      ['user_orders-p1', MESSAGE_ROUTER_LITERAL.STRING_TARGET_CRITICAL_FALLBACK],
    ]) {
      recoveryDeliveries.length = 0;
      const recoveryHandler = makeRecoveryHandler(partitionId);
      const leader = recoveryHandler.getTrackedService(`${partitionId}-r1`);
      leader.raft.proposeConfChange = () => ({caughtUp: false});
      leader.db = {
        open: true,
        exec: () => {},
        prepare: () => ({
          get: () => ({
            decision_id: 'dec-1',
            entry_id: 'dec-1',
            partition_id: partitionId,
            source_replica_id: `${partitionId}-r2`,
            source_peer_id: '2',
            source_replica_created_at: 50,
            source_node_id: 'dead-node',
            source_node_boot_incarnation: 1,
            target_replica_id: `${partitionId}-r4`,
            target_peer_id: '4',
            target_node_id: 'target-node',
            target_node_boot_incarnation: 2,
            target_replica_created_at: 100,
            configuration_key: 'cfg-1',
            membership_generation_index: 1,
            intent_log_index: 5,
            intent_term: 1,
          }),
          all: () => [],
        }),
      };
      await executePermanentMemberLossRecovery(recoveryHandler, {
        partitionId,
        leaderReplicaId: leader.replicaId,
        decisionId: 'dec-1',
        reconstructOnly: true,
        allowTargetSupersession: false,
        failFastOnCatchUpBehind: true,
      });
      const obsCall = recoveryDeliveries.find((d) =>
        d.payload?.type === ReplicaOperationMessageType.OBSERVE_RECOVERY_LEARNER);
      assert.ok(obsCall, `expected OBSERVE_RECOVERY_LEARNER delivery for ${partitionId}`);
      assert.equal(typeof obsCall.options.deliverySource, 'string',
        `membership recovery for ${partitionId} must set canonical deliverySource`);
      assert.equal(
        resolveDeliverySourceAdmissionKey(
          obsCall.options.deliverySource,
          obsCall.options.deliveryPriority,
        ),
        expectedKey,
        `membership recovery for ${partitionId} must classify into ${expectedKey}`,
      );

      // Also verify committed-membership-bootstrap-read.js sets canonical deliverySource.
      const bootstrapDeliveries = [];
      await assert.rejects(
        readCommittedMembershipStamp({
          nodeId: 'leader-node',
          systemTableCache: {get: () => ({leader_node_id: 'remote-node'})},
          messageRouter: {
            async deliver(address, payload, options) {
              bootstrapDeliveries.push({address, payload, options});
              return buildDeliveryEnvelope({acknowledged: true}, {});
            },
          },
        }, partitionId),
      );
      assert.equal(bootstrapDeliveries.length, 1);
      assert.equal(
        resolveDeliverySourceAdmissionKey(
          bootstrapDeliveries[0].options.deliverySource,
          bootstrapDeliveries[0].options.deliveryPriority,
        ),
        expectedKey,
        `committed-membership read for ${partitionId} must classify into ${expectedKey}`,
      );
    }
  });

test('RED 3A: releaseControlOwnerFirst threads trace so control RELEASE hops are recorded',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createQuorumHarness(t, {
      servicesMembers: [
        [`${SERVICES_PARTITION}-r1`, NODE_1],
        [`${SERVICES_PARTITION}-r2`, NODE_2],
      ],
    });
    const servicesLeader = h.servicesList.find(
      (s) => s.raft.readStatus().role === RAFT_ROLE.LEADER,
    );
    const servicesLeaderNode = servicesLeader.replicaId.endsWith('-r1') ? NODE_1 : NODE_2;
    const leaderHandler = h.handlers.get(servicesLeaderNode);
    leaderHandler.cdcIntegrationService = buildHintBridge(
      (pid) => (pid === CONTROL_PARTITION ? NODE_3 : null),
    );

    raiseParticipantCutoverPause(servicesLeader);
    const trace = createReleaseTrace('trace-msg-1');
    const tracedAnswer = await runParticipantCutover(leaderHandler, {
      partitionId: SERVICES_PARTITION,
      targetBuildDigest: h.build.digest,
      trigger: TRIGGER.EXISTING_ORIGIN,
      deadlineAtMs: leaderHandler.timeSource.now() + BUDGET_MS,
    }, trace);
    assert.equal(tracedAnswer.outcome, OUTCOME.CUT_OVER, JSON.stringify(tracedAnswer));
    assert.ok(
      trace.hops[ACTION.RELEASE]?.count >= 2,
      `releaseControlOwnerFirst must record control RELEASE hops in trace, got hops=${JSON.stringify(trace.hops)}`,
    );
    assert.equal(trace.hops[ACTION.RELEASE].last?.nodeId, NODE_3,
      `expected NODE_3 last control hop: ${JSON.stringify(trace.hops[ACTION.RELEASE])}`);
    assert.equal(trace.hops[ACTION.RELEASE].last?.outcome, OUTCOME.CUT_OVER,
      `expected CUT_OVER last control hop: ${JSON.stringify(trace.hops[ACTION.RELEASE])}`);
  });

test('RED 3B: reconcileRefusedCutover isolates cross-partition inspectNodeId from dependent autonomous recovery',
  {timeout: TEST_TIMEOUT_MS}, async (t) => {
    const h = await createQuorumHarness(t, {
      servicesMembers: [
        [`${SERVICES_PARTITION}-r1`, NODE_1],
        [`${SERVICES_PARTITION}-r2`, NODE_2],
      ],
    });
    const servicesLeader = h.servicesList.find(
      (s) => s.raft.readStatus().role === RAFT_ROLE.LEADER,
    );
    const servicesFollower = h.servicesList.find((s) => s !== servicesLeader);
    const servicesLeaderNode = servicesLeader.replicaId.endsWith('-r1') ? NODE_1 : NODE_2;
    const servicesFollowerNode = servicesLeaderNode === NODE_1 ? NODE_2 : NODE_1;
    const leaderHandler = h.handlers.get(servicesLeaderNode);
    leaderHandler.cdcIntegrationService = buildHintBridge(
      (pid) => (pid === CONTROL_PARTITION ? NODE_3 : null),
    );

    // Re-create active recovery lane on leaderHandler with recording recovery callback.
    const {createParticipantReleaseRecovery} =
      await import('../../src/node/replica-handler-release-recovery.js');
    const recoveryCalls = [];
    leaderHandler.tryAutonomousPermanentMemberLossRecovery = async (
      service, nodeHint, replicaHint,
    ) => {
      recoveryCalls.push({partitionId: service.partitionId, nodeHint, replicaHint});
      return null;
    };
    const recovery = createParticipantReleaseRecovery(leaderHandler);
    leaderHandler.participantReleaseRecovery = recovery;

    // Case 1: Control quorum lost (both r1 on NODE_1 and r2 on NODE_2 fail INSPECT) ->
    // services-p1 receives missingFact=CURRENT_CONTROL_OWNER + controlMissingFact=REPLICA_RELEASE_REPLY
    // with inspectNodeId belonging to sql_transactions-p1 (NODE_1 or NODE_2).
    // services-p1 MUST NOT pass sql_transactions-p1's inspectNodeId into tryAutonomousPermanentMemberLossRecovery!
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === CONTROL_PARTITION &&
          payload.action === ACTION.INSPECT &&
          (payload.replicaId === h.r1.replicaId || payload.replicaId === h.r2.replicaId)) {
        return timeoutEnvelope();
      }
      return baseDeliver(address, payload, ...rest);
    });
    raiseParticipantCutoverPause(servicesLeader);
    recoveryCalls.length = 0;
    recovery.wake(SERVICES_PARTITION, 0);
    assert.equal(
      await waitForCondition(() => recoveryCalls.length >= 1, 10_000, 20),
      true,
      'recovery lane should run reconcileRefusedCutover for services-p1',
    );
    assert.equal(recoveryCalls[0].partitionId, SERVICES_PARTITION);
    assert.equal(recoveryCalls[0].nodeHint, null,
      `cross-partition sql_transactions-p1 inspectNodeId must NEVER leak into services-p1 recovery: ${JSON.stringify(recoveryCalls[0])}`);
    assert.equal(recoveryCalls[0].replicaHint, null);

    // Case 2: Direct missingFact=REPLICA_RELEASE_REPLY on services-p1 follower ->
    // services-p1 MUST pass services-p1's own inspectNodeId and inspectReplicaId!
    h.setReleaseInterceptor((baseDeliver, address, payload, ...rest) => {
      if (payload.partitionId === SERVICES_PARTITION &&
          payload.action === ACTION.INSPECT &&
          payload.replicaId === servicesFollower.replicaId) {
        return timeoutEnvelope();
      }
      return baseDeliver(address, payload, ...rest);
    });
    raiseParticipantCutoverPause(servicesLeader);
    recoveryCalls.length = 0;
    recovery.wake(SERVICES_PARTITION, 0);
    assert.equal(
      await waitForCondition(() => recoveryCalls.length >= 1, 10_000, 20),
      true,
      'recovery lane should run reconcileRefusedCutover for direct services-p1 reply miss',
    );
    assert.equal(recoveryCalls[0].partitionId, SERVICES_PARTITION);
    assert.equal(recoveryCalls[0].nodeHint, servicesFollowerNode,
      `direct services-p1 reply miss must pass services follower nodeId: ${JSON.stringify(recoveryCalls[0])}`);
    assert.equal(recoveryCalls[0].replicaHint, servicesFollower.replicaId,
      `direct services-p1 reply miss must pass services follower replicaId: ${JSON.stringify(recoveryCalls[0])}`);
  });

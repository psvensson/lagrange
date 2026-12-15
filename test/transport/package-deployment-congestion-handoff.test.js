// Deterministic local reproduction of the qual-8896276db-scenario-b-v3-r001
// package-deployment congestion incident:
//   1. Large (~1.89 MB) artifact_payload_chunks Raft CONSENSUS_ENVELOPE frames
//      on a rate-limited primary WebSocket must stay strictly bounded below
//      SERVICE_RESPONSE_MAX_SOCKET_BUFFERED_BYTES (6 MiB) so CRITICAL
//      PARTICIPANT_RELEASE RPCs (SERVICE_MESSAGE & SERVICE_RESPONSE) and small
//      Raft heartbeats never starve or hit ROUTER_OUTBOUND_QUEUE_BACKPRESSURED.
//   2. Elective leader-spread handoff of service_packages-p1 on a surplus host
//      ({N1:15, N2:10, N3:14}) must defer cleanly while any active voter link
//      carries outbound socket-buffer/queue pressure or active bulk transfer,
//      and resume cleanly once congestion clears.
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import WebSocket from 'ws';

import {INITIAL_PARTITION_IDS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {classifySystemPartition} from '../../src/bootstrap/system-partition-classification.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CONSENSUS_SEND_REFUSAL,
  ROUTER_MESSAGE_TYPE,
  TRANSPORT_DEFAULT,
  TRANSPORT_EVENT,
} from '../../src/constants/transport.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {PARTICIPANT_RELEASE_PRIORITY} from
  '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  RAFT_LEADERSHIP_TRANSFER_REASON,
  RAFT_OPERATION_OUTCOME,
} from '../../src/raft/raft-operation-port-constants.js';
import {RAFT_RS_MESSAGE_TYPE as RAFT} from '../../src/raft/raft-rs-ingress-constants.js';
import {settledTurn} from '../../src/raft/raft-rs-turn-answer.js';
import {reconcileCoordinatorPartitionLeaderPlacementCure} from
  '../../src/rebalancer/rebalance-coordinator-recovery-helper.js';
import {
  USER_TABLE_LEADER_PLACEMENT_CURE_STATE,
  applyUserTableLeaderPlacementCure,
} from '../../src/rebalancer/user-table-leader-placement-cure.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  ConnectionState,
  MessageRouter,
} from '../../src/transport/message-router.js';
import {OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE} from
  '../../src/transport/transport-error-codes.js';
import {
  deliveryTransportOf,
  isDeliveredTransportDeliveryOutcome,
} from '../../src/transport/transport-semantic-outcome.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

const NODE_1 = 'node-1';
const NODE_2 = 'node-2';
const NODE_3 = 'node-3';
const NODES = [NODE_1, NODE_2, NODE_3];
const ONE_MIB = 1024 * 1024;
// 256 KiB raw WASM chunk -> ~350 KiB JSON proposal -> ~467 KiB double-base64
// CONSENSUS_ENVELOPE wire frame (measured via encodeProposal + raft-rs-wasm).
const PRODUCTION_ARTIFACT_CHUNK_ENVELOPE_BYTES = 467_062;
// Worst-case raft-rs multi-entry catch-up MsgAppend at DEFAULT_MAX_SIZE_PER_MSG
// (1 MiB raw proposal bytes -> ~1.34 MiB double-base64 wire frame).
const CATCHUP_MAX_MSG_APPEND_WIRE_BYTES = 1_405_000;
// Legacy 1 MiB raw WASM chunk -> ~1.89 MB serialized JSON AppendEntries payload
// (used to verify oversized single-frame forward progress on idle sockets).
const OVERSIZED_ARTIFACT_CHUNK_ENVELOPE_BYTES = 1_890_000;
const LINK_RATE_BYTES_PER_SEC = 2 * ONE_MIB; // ~2 MiB/s constrained peer link
const NOW_MS = 6_000_000;

function configureRouterProcess(nodeId) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: nodeId},
    logging: {level: 'fatal'},
  });
  LoggingService.getInstance().initialize({level: 'fatal'});
}

function resetRouterProcess() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

function buildArtifactChunkAppendEntries(
  chunkIndex,
  payloadBytes = PRODUCTION_ARTIFACT_CHUNK_ENVELOPE_BYTES,
) {
  return {
    protocol: 'raft-rs',
    groupId: 'artifact_payload_chunks-p1',
    from: '3',
    to: '2',
    message: {
      msgType: RAFT.APPEND,
      from: '3',
      to: '2',
      term: '7',
      logTerm: '7',
      index: String(100 + chunkIndex),
      commit: String(99 + chunkIndex),
      entries: [
        {
          entryType: 0,
          term: '7',
          index: String(100 + chunkIndex),
          data: 'A'.repeat(payloadBytes),
        },
      ],
    },
  };
}

function buildSmallHeartbeat(groupId, seq) {
  return {
    protocol: 'raft-rs',
    groupId,
    from: '3',
    to: '2',
    message: {
      msgType: RAFT.HEARTBEAT,
      from: '3',
      to: '2',
      term: '7',
      logTerm: '7',
      index: String(seq),
      commit: '1',
      entries: [],
    },
  };
}

function buildParticipantReleaseResponse(messageId) {
  return {
    type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
    messageId,
    sourceAddress: `${NODE_3}/router`,
    result: {
      releaseResult: {
        outcome: 'observed',
        partitionId: 'service_packages-p1',
      },
    },
  };
}

// Rate-limited FIFO peer socket faithfully accounting wire frame bytes,
// ws.bufferedAmount, peak occupancy, and link drain over virtual time.
class RateLimitedPeerSocket extends EventEmitter {
  constructor(clock, bytesPerSecond, {onDelivered = null} = {}) {
    super();
    this.clock = clock;
    this.bytesPerSecond = bytesPerSecond;
    this.onDelivered = onDelivered;
    this.readyState = WebSocket.OPEN;
    this.bufferedAmount = 0;
    this.peakBufferedAmount = 0;
    this.queue = [];
    this.sentFrames = [];
    this.deliveredFrames = [];
    this.terminated = false;
  }

  send(data, optionsOrCb, maybeCb) {
    const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
    const raw = String(data);
    const wireBytes = Buffer.byteLength(raw, 'utf8') +
      TRANSPORT_DEFAULT.WS_MAX_FRAME_HEADER_BYTES;
    const parsed = JSON.parse(raw);
    this.bufferedAmount += wireBytes;
    if (this.bufferedAmount > this.peakBufferedAmount) {
      this.peakBufferedAmount = this.bufferedAmount;
    }
    const sentAtMs = this.clock.now();
    this.sentFrames.push({parsed, sentAtMs, wireBytes});
    this.queue.push({parsed, remainingBytes: wireBytes, sentAtMs, wireBytes});
    if (typeof cb === 'function') cb(null);
  }

  drain(deltaMs) {
    let budget = Math.floor((this.bytesPerSecond * deltaMs) / 1000);
    while (budget > 0 && this.queue.length > 0) {
      const head = this.queue[0];
      const consumed = Math.min(budget, head.remainingBytes);
      head.remainingBytes -= consumed;
      this.bufferedAmount = Math.max(0, this.bufferedAmount - consumed);
      budget -= consumed;
      if (head.remainingBytes === 0) {
        this.queue.shift();
        const delivered = {
          deliveredAtMs: this.clock.now(),
          parsed: head.parsed,
          sentAtMs: head.sentAtMs,
          wireBytes: head.wireBytes,
        };
        this.deliveredFrames.push(delivered);
        if (this.onDelivered) this.onDelivered(delivered);
      }
    }
  }

  terminate() {
    if (this.terminated) return;
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
    this.emit(TRANSPORT_EVENT.CLOSE);
  }
}

function attachPeer(router, peerNodeId, ws) {
  const record = {
    connectionId: `conn-${peerNodeId}-1`,
    nodeId: peerNodeId,
    address: `ws://${peerNodeId}:9001`,
    configuredAddress: `ws://${peerNodeId}:9001`,
    observedAddress: null,
    state: ConnectionState.CONNECTED,
    ws,
    isIncoming: false,
    isSelfConnection: false,
    bootIncarnation: TEST_BOOT_INCARNATION,
    reconnectAttempts: 0,
    reconnectTimeout: null,
    reconnectDueAt: null,
    pingInterval: null,
    missedPings: 0,
    ackTimeoutStreak: 0,
    lastAckAt: null,
    lastAckTimeoutAt: null,
  };
  router.nodeConnections.set(peerNodeId, record);
  return record;
}

function sortedNonPrioritySystemPartitionIds() {
  return Object.values(INITIAL_PARTITION_IDS)
    .filter((id) => {
      if (id === '_meta-p1') return false;
      const cls = classifySystemPartition({partitionId: id});
      return !cls.priorityControlPlane && !cls.formationLivenessDependency;
    })
    .sort();
}

function buildSystemClusterState(leaderByPartitionId) {
  const entries = Object.entries(INITIAL_PARTITION_IDS)
    .sort(([, leftId], [, rightId]) => leftId.localeCompare(rightId));
  return {
    nodeRows: NODES.map((nodeId) => ({
      event_loop_delay_ms: 3,
      event_loop_utilization_percent: 25,
      main_thread_cpu_percent: 30,
      node_id: nodeId,
      status: 'active',
      telemetry_sampled_at: NOW_MS,
    })),
    operationRows: [],
    partitionRows: entries.map(([tableId, partitionId]) => ({
      leader_node_id: leaderByPartitionId.get(partitionId) || NODE_1,
      partition_id: partitionId,
      replica_count: 3,
      state: 'normal',
      table_id: tableId,
    })),
    serviceRows: entries.flatMap(([, partitionId]) => {
      const leaderNodeId = leaderByPartitionId.get(partitionId) || NODE_1;
      return NODES.map((nodeId, idx) => ({
        node_id: nodeId,
        partition_id: partitionId,
        raft_role: nodeId === leaderNodeId ? RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER,
        service_id: `${partitionId}-r${idx + 1}`,
        service_type: 'partition',
        status: 'active',
      }));
    }),
  };
}

function buildCoordinatorStub(state, nodeId, {messageRouter, onTransferAccepted = null}) {
  const emitter = new EventEmitter();
  const replicaIdx = NODES.indexOf(nodeId) + 1;
  const servicesMap = new Map();
  const transfers = [];
  let nowMs = NOW_MS;

  for (const row of state.partitionRows) {
    const partitionId = row.partition_id;
    const replicaId = `${partitionId}-r${replicaIdx}`;
    const isLeader = row.leader_node_id === nodeId;
    const service = {
      isLeader,
      isMetadataPublicationReady: () => true,
      isShutdown: false,
      partitionId,
      raft: {
        readStatus: () => ({
          configurationKey: 'voters-1-2-3',
          groupId: partitionId,
          lifecycleIncarnation: `${replicaId}-boot-1`,
          membershipGenerationIndex: 1,
          replicaIdentity: replicaId,
          role: service.role,
          runtimeGeneration: 1,
          term: 7,
        }),
      },
      rebalancer: null,
      replicaId,
      requestLeadershipTransfer(request, admitExecution) {
        if (!admitExecution()) {
          return settledTurn({outcome: RAFT_OPERATION_OUTCOME.CORE_REFUSED});
        }
        const targetNodeId = NODES[Number(request.replicaIdentity.slice(-1)) - 1];
        transfers.push({from: nodeId, partitionId, to: targetNodeId});
        if (onTransferAccepted) onTransferAccepted({from: nodeId, partitionId, to: targetNodeId});
        return settledTurn({
          outcome: RAFT_OPERATION_OUTCOME.CORE_OK,
          reason: RAFT_LEADERSHIP_TRANSFER_REASON.TRANSFER_REQUESTED,
        });
      },
      role: isLeader ? RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER,
    };
    servicesMap.set(replicaId, service);
  }

  return Object.assign(emitter, {
    advanceNowBy(deltaMs) {
      nowMs += deltaMs;
    },
    cdcIntegrationService: {partitionServicesProvider: () => servicesMap},
    controlPlaneReadinessService: null,
    isLeader: true,
    isShuttingDown: false,
    logger: {debug: () => {}, error: () => {}, info: () => {}, warn: () => {}},
    messageRouter,
    nodeId,
    nowFn: () => {
      nowMs += 1;
      return nowMs;
    },
    servicesMap,
    systemTableCache: {
      filter: (tableName, predicate) => {
        const rows = tableName === 'partitions' ?
          state.partitionRows :
          tableName === 'services' ?
            state.serviceRows :
            tableName === 'replica_operations' ? state.operationRows : [];
        return rows.filter(predicate);
      },
      get: (tableName, key) => {
        if (tableName === 'partitions') {
          return state.partitionRows.find((row) => row.partition_id === key) || null;
        }
        if (tableName === 'nodes') {
          return state.nodeRows.find((row) => row.node_id === key) || null;
        }
        return null;
      },
      servicesForPartition: (partitionId) =>
        state.serviceRows.filter((row) => row.partition_id === partitionId),
    },
    transfers,
  });
}

async function driveChunkDrainAndCaptureDelivery(router, ws, clock, totalChunks, responseId) {
  let nextChunkToSend = 1;
  let criticalRespDeliveredAtMs = null;
  for (let step = 0; step < 80; step += 1) {
    clock.advance(50);
    ws.drain(50);
    if (criticalRespDeliveredAtMs === null) {
      const found = ws.deliveredFrames.find((f) => f.parsed.messageId === responseId);
      if (found) criticalRespDeliveredAtMs = found.deliveredAtMs;
    }
    if (nextChunkToSend < totalChunks) {
      const retryOutcome = await router.deliver(
        `${NODE_2}/partition/artifact_payload_chunks-p1-r2`,
        buildArtifactChunkAppendEntries(nextChunkToSend),
      );
      if (isDeliveredTransportDeliveryOutcome(deliveryTransportOf(retryOutcome))) {
        nextChunkToSend += 1;
      }
    }
    if (nextChunkToSend === totalChunks && ws.bufferedAmount === 0) break;
  }
  return {nextChunkToSend, criticalRespDeliveredAtMs};
}

async function verifyCatchupMsgAppendLeavesBackgroundUnblocked(router, conn, ws, clock) {
  assert.equal(ws.bufferedAmount, 0, 'socket drained cleanly before catch-up check');
  const catchupOut1 = await router.deliver(
    `${NODE_2}/partition/artifact_payload_chunks-p1-r2`,
    buildArtifactChunkAppendEntries(20, CATCHUP_MAX_MSG_APPEND_WIRE_BYTES),
  );
  const catchupOut2 = await router.deliver(
    `${NODE_2}/partition/artifact_payload_chunks-p1-r2`,
    buildArtifactChunkAppendEntries(21, CATCHUP_MAX_MSG_APPEND_WIRE_BYTES),
  );
  assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(catchupOut1)), true,
    'single worst-case ~1.34 MiB catch-up MsgAppend admitted on idle socket');
  assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(catchupOut2)), false,
    'second catch-up MsgAppend refused while first drains');
  assert.equal(deliveryTransportOf(catchupOut2).reasonCode,
    CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED);
  assert.ok(
    ws.bufferedAmount < TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES,
    `worst-case catch-up MsgAppend (${ws.bufferedAmount}) stays strictly below 1.75 MiB BACKGROUND high-water`,
  );
  const bgDuringCatchup = router.sendMessage(
    conn,
    `${NODE_2}/partition/service_revisions-p1-r2`,
    'bg-service-revision-during-catchup',
    {type: 'REMOTE_QUERY', partitionId: 'service_revisions-p1'},
    NODE_2,
    'corr-bg-catchup',
    5000,
    {deliveryPriority: 'background'},
  );
  for (let step = 0; step < 30 && ws.bufferedAmount > 0; step += 1) {
    clock.advance(50);
    ws.drain(50);
  }
  const bgCatchupAck = await bgDuringCatchup;
  assert.equal(bgCatchupAck.acknowledged, true,
    'BACKGROUND service_revisions write succeeds unimpeded during worst-case 1.34 MiB catch-up MsgAppend');
}

test('large artifact_payload_chunks consensus frames stay below BACKGROUND & CRITICAL headroom ' +
  'while service_revisions writes, PARTICIPANT_RELEASE RPCs, and Raft heartbeats succeed cleanly',
async () => {
  configureRouterProcess(NODE_3);
  const clock = new VirtualTimeSource({startMs: NOW_MS});
  const router = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: NODE_3,
    timeSource: clock,
    serviceResponseBackpressurePollMs: 50,
  });
  try {
    const ackedMessageIds = [];
    const wsN3ToN2 = new RateLimitedPeerSocket(clock, LINK_RATE_BYTES_PER_SEC, {
      onDelivered: ({parsed}) => {
        if (parsed.type === ROUTER_MESSAGE_TYPE.SERVICE_MESSAGE) {
          ackedMessageIds.push(parsed.messageId);
          const pending = router.pendingMessages.get(parsed.messageId);
          if (pending) pending.resolve({acknowledged: true, messageId: parsed.messageId});
        }
      },
    });
    const conn = attachPeer(router, NODE_2, wsN3ToN2);

    // 1. Replicate a burst of 6x ~467 KiB production 256-KiB-chunk artifact_payload_chunks
    //    AppendEntries frames toward slower N2.
    const burstOutcomes = [];
    for (let chunkIndex = 0; chunkIndex < 6; chunkIndex += 1) {
      const outcome = await router.deliver(
        `${NODE_2}/partition/artifact_payload_chunks-p1-r2`,
        buildArtifactChunkAppendEntries(chunkIndex),
      );
      burstOutcomes.push(outcome);
    }

    const admittedInBurst = burstOutcomes.filter((o) =>
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(o)));
    const refusedInBurst = burstOutcomes.filter((o) =>
      !isDeliveredTransportDeliveryOutcome(deliveryTransportOf(o)));

    // Only 1 large ~467 KiB frame occupies the primary socket at a time (> 256 KiB high-water,
    // strictly < 1.75 MiB SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES)!
    assert.equal(admittedInBurst.length, 1,
      `at most 1 large ~467 KiB consensus frame admitted at once (actual=${admittedInBurst.length})`);
    assert.equal(refusedInBurst.length, 5,
      'excess large consensus frames refused cleanly for Raft retry');
    for (const refused of refusedInBurst) {
      const facts = deliveryTransportOf(refused);
      assert.equal(facts.reasonCode, CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED);
      assert.equal(facts.errorCode, OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE);
    }
    assert.ok(
      wsN3ToN2.peakBufferedAmount < TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES,
      `peak ws.bufferedAmount (${wsN3ToN2.peakBufferedAmount}) must stay strictly below 1.75 MiB ` +
      `BACKGROUND high-water (${TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES})`,
    );

    // 2. While chunk 0 (~467 KiB) is still draining on N3 -> N2:
    //    (a) BACKGROUND SERVICE_MESSAGE (e.g. service_revisions-p1 catalog write during
    //        service installation) MUST NOT hit ROUTER_OUTBOUND_QUEUE_BACKPRESSURED!
    const backgroundMsgPromise = router.sendMessage(
      conn,
      `${NODE_2}/partition/service_revisions-p1-r2`,
      'bg-service-revision-write-1',
      {type: 'REMOTE_QUERY', partitionId: 'service_revisions-p1'},
      NODE_2,
      'corr-bg-1',
      5000,
      {deliveryPriority: 'background'},
    );

    //    (b) BACKGROUND SERVICE_RESPONSE MUST write immediately without queueing behind 1.75 MiB.
    router.sendRaw(
      wsN3ToN2,
      buildParticipantReleaseResponse('bg-service-revision-resp-1'),
      {deliveryPriority: 'background'},
    );
    assert.equal(
      router.serviceResponseWriter.getQueueDepth(wsN3ToN2),
      0,
      'BACKGROUND service_revisions SERVICE_RESPONSE wrote immediately (bufferedAmount < 1.75 MiB)',
    );
    assert.equal(
      wsN3ToN2.sentFrames.some(
        (f) => f.parsed.type === ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE &&
          f.parsed.messageId === 'bg-service-revision-resp-1',
      ),
      true,
      'BACKGROUND service_revisions SERVICE_RESPONSE present on wire immediately',
    );
    // Let the post-write immediate monitor fire and return writer to IDLE (0ms elapsed, no drain).
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    //    (c) CRITICAL SERVICE_MESSAGE (e.g. PARTICIPANT_RELEASE / control-plane write)
    //        MUST NOT fail with ROUTER_OUTBOUND_QUEUE_BACKPRESSURED.
    const criticalMsgPromise = router.sendMessage(
      conn,
      `${NODE_2}/service/replica-handler`,
      'crit-release-msg-1',
      {type: 'PARTICIPANT_RELEASE', partitionId: 'service_packages-p1'},
      NODE_2,
      'corr-crit-1',
      5000,
      {deliveryPriority: PARTICIPANT_RELEASE_PRIORITY},
    );

    //    (d) CRITICAL SERVICE_RESPONSE (N3 replying to N2 PARTICIPANT_RELEASE)
    //        MUST write immediately without queueing behind 6 MiB backpressure.
    router.sendRaw(
      wsN3ToN2,
      buildParticipantReleaseResponse('crit-release-resp-1'),
      {deliveryPriority: PARTICIPANT_RELEASE_PRIORITY},
    );
    assert.equal(
      router.serviceResponseWriter.getQueueDepth(wsN3ToN2),
      0,
      'CRITICAL PARTICIPANT_RELEASE SERVICE_RESPONSE wrote immediately (not blocked by >6 MiB)',
    );
    assert.equal(
      wsN3ToN2.sentFrames.some(
        (f) => f.parsed.type === ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE &&
          f.parsed.messageId === 'crit-release-resp-1',
      ),
      true,
      'CRITICAL PARTICIPANT_RELEASE SERVICE_RESPONSE present on wire immediately',
    );

    //    (e) Small Raft heartbeat for service_packages-p1 MUST still succeed cleanly.
    const smallHbOutcome = await router.deliver(
      `${NODE_2}/partition/service_packages-p1-r2`,
      buildSmallHeartbeat('service_packages-p1', 1),
    );
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(smallHbOutcome)),
      true,
      'small Raft heartbeat succeeds unimpeded alongside a large consensus frame',
    );

    // 3. Drive link drain over virtual time (2 MiB/s) and retry remaining 5 chunks.
    let backgroundMsgSettledAtMs = null;
    let criticalMsgSettledAtMs = null;
    const backgroundMsgDone = backgroundMsgPromise.then((res) => {
      backgroundMsgSettledAtMs = clock.now();
      return res;
    });
    const criticalMsgDone = criticalMsgPromise.then((res) => {
      criticalMsgSettledAtMs = clock.now();
      return res;
    });

    const {nextChunkToSend, criticalRespDeliveredAtMs} =
      await driveChunkDrainAndCaptureDelivery(router, wsN3ToN2, clock, 6, 'crit-release-resp-1');

    const [bgAckResult, ackResult] = await Promise.all([backgroundMsgDone, criticalMsgDone]);
    assert.equal(bgAckResult.acknowledged, true, 'BACKGROUND SERVICE_MESSAGE acknowledged');
    assert.equal(ackResult.acknowledged, true, 'CRITICAL SERVICE_MESSAGE acknowledged');
    assert.deepEqual(ackedMessageIds, ['bg-service-revision-write-1', 'crit-release-msg-1']);
    assert.equal(nextChunkToSend, 6, 'all 6 artifact chunks replicated after pacing');
    assert.ok(
      backgroundMsgSettledAtMs !== null && (backgroundMsgSettledAtMs - NOW_MS) < 1000,
      `BACKGROUND service_revisions write completed promptly (${backgroundMsgSettledAtMs - NOW_MS}ms < 1000ms)`,
    );
    assert.ok(
      criticalMsgSettledAtMs !== null && (criticalMsgSettledAtMs - NOW_MS) < 1000,
      `CRITICAL SERVICE_MESSAGE completed promptly (${criticalMsgSettledAtMs - NOW_MS}ms < 1000ms)`,
    );
    assert.ok(
      criticalRespDeliveredAtMs !== null && (criticalRespDeliveredAtMs - NOW_MS) < 1000,
      `CRITICAL PARTICIPANT_RELEASE response delivered promptly (${criticalRespDeliveredAtMs - NOW_MS}ms < 1000ms)`,
    );
    const largeMax = TRANSPORT_DEFAULT.CONSENSUS_LARGE_ENVELOPE_MAX_PEER_BUFFERED_BYTES;
    assert.ok(
      wsN3ToN2.peakBufferedAmount <= largeMax,
      `peak ws.bufferedAmount (${wsN3ToN2.peakBufferedAmount}) never exceeded 1.5 MiB large-envelope cap (${largeMax})`,
    );
    assert.equal(router.getStats().serviceResponseWriter.socketResets, 0,
      'zero slow-peer socket resets during paced artifact upload');

    // 4. Worst-case raft-rs multi-entry follower catch-up MsgAppend at DEFAULT_MAX_SIZE_PER_MSG
    //    (1 MiB raw proposal bytes -> ~1.34 MiB double-base64 wire frame) MUST ALSO stay strictly
    //    below SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES (1.75 MiB) and leave BACKGROUND writes unblocked!
    await verifyCatchupMsgAppendLeavesBackgroundUnblocked(router, conn, wsN3ToN2, clock);
  } finally {
    await router.shutdown();
    resetRouterProcess();
  }
});

test('elective leader-spread handoff of service_packages-p1 defers during voter-link ' +
  'buffer/bulk congestion and resumes once congestion clears', async () => {
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const servicePackagesIdx = nonPriorityIds.indexOf('service_packages-p1');
  assert.ok(servicePackagesIdx >= 0, 'service_packages-p1 is in non-priority system cohort');

  // Replicate exact {N1:15, N2:10, N3:14} distribution with service_packages-p1 on N1.
  const leaderMap = new Map();
  let n1Count = 0;
  let n2Count = 0;
  leaderMap.set('service_packages-p1', NODE_1);
  n1Count += 1;
  for (const id of nonPriorityIds) {
    if (id === 'service_packages-p1') continue;
    if (n1Count < 15) {
      leaderMap.set(id, NODE_1);
      n1Count += 1;
    } else if (n2Count < 10) {
      leaderMap.set(id, NODE_2);
      n2Count += 1;
    } else {
      leaderMap.set(id, NODE_3);
    }
  }

  const state = buildSystemClusterState(leaderMap);
  const wsToN2 = {bufferedAmount: 0, readyState: WebSocket.OPEN};
  const wsToN3 = {
    bufferedAmount: TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES + 100_000,
    readyState: WebSocket.OPEN,
  };
  const bulkStats = {inFlightBytes: 0, pendingRequests: 0};
  const messageRouter = {
    bulkChannelRegistry: {getStats: () => bulkStats},
    nodeConnections: new Map([
      [NODE_2, {ackTimeoutStreak: 0, missedPings: 0, state: 'connected', ws: wsToN2}],
      [NODE_3, {ackTimeoutStreak: 0, missedPings: 0, state: 'connected', ws: wsToN3}],
    ]),
  };

  const coordN1 = buildCoordinatorStub(state, NODE_1, {
    messageRouter,
    onTransferAccepted: ({partitionId, to}) => {
      const row = state.partitionRows.find((r) => r.partition_id === partitionId);
      if (row) row.leader_node_id = to;
      const svc = coordN1.servicesMap.get(`${partitionId}-r1`);
      if (svc) {
        svc.isLeader = false;
        svc.role = RAFT_ROLE.FOLLOWER;
      }
    },
  });

  // Pass 1 establishes census fingerprint; pass 2 would dispatch under v0.4.5 despite
  // N1 -> N3 carrying 1.9 MB buffered artifact upload traffic!
  const pass1 = await reconcileCoordinatorPartitionLeaderPlacementCure(coordN1);
  const pass2 = await reconcileCoordinatorPartitionLeaderPlacementCure(coordN1);
  assert.equal(pass1.dispatchedCount, 0, 'pass 1 dispatches zero handoffs while N1->N3 buffered');
  assert.equal(pass2.dispatchedCount, 0, 'pass 2 defers elective handoff while voter link congested');
  assert.equal(coordN1.transfers.length, 0, 'service_packages-p1 stays on N1 during congestion');

  // Verify explicit TRANSPORT_CONGESTED disposition on direct evaluation too.
  const directStub = {
    cdcIntegrationService: coordN1.cdcIntegrationService,
    entityId: 'service_packages-p1',
    entityType: 'partition',
    getCurrentReplicas: () =>
      state.serviceRows.filter((r) => r.partition_id === 'service_packages-p1'),
    isLeader: true,
    isShuttingDown: false,
    isStabilized: () => true,
    logger: coordN1.logger,
    messageRouter,
    nodeId: NODE_1,
    replicaId: 'service_packages-p1-r1',
    systemTableCache: coordN1.systemTableCache,
  };
  const congestedDecision = await applyUserTableLeaderPlacementCure(
    directStub,
    {nowMs: NOW_MS + 100},
  );
  assert.equal(
    congestedDecision.state,
    USER_TABLE_LEADER_PLACEMENT_CURE_STATE.TRANSPORT_CONGESTED,
    'direct elective cure reports explicit TRANSPORT_CONGESTED state',
  );

  // Also verify active bulkChannelRegistry transfer defers elective handoff even when
  // primary sockets are empty.
  wsToN3.bufferedAmount = 0;
  bulkStats.inFlightBytes = ONE_MIB;
  const bulkDecision = await applyUserTableLeaderPlacementCure(directStub, {nowMs: NOW_MS + 200});
  assert.equal(
    bulkDecision.state,
    USER_TABLE_LEADER_PLACEMENT_CURE_STATE.TRANSPORT_CONGESTED,
    'active bulk channel transfer defers elective spread handoff',
  );

  // Clear all congestion: elective spread resumes cleanly and balances N1 -> N2!
  bulkStats.inFlightBytes = 0;
  coordN1.advanceNowBy(1_000);
  const resumedPass = await reconcileCoordinatorPartitionLeaderPlacementCure(coordN1);
  assert.ok(
    resumedPass.dispatchedCount > 0 && coordN1.transfers.length > 0,
    'elective leader-spread handoff resumes cleanly once congestion clears',
  );
  assert.ok(
    coordN1.transfers.every((tx) => tx.to === NODE_2),
    'resumed elective handoffs balance toward under-target N2',
  );
});

test('large consensus bounds enforce single large frame per batch, cross-peer total cap, ' +
  'and pre-flush check while preserving full 8 MiB headroom for small Raft frames', async () => {
  configureRouterProcess(NODE_3);
  const clock = new VirtualTimeSource({startMs: NOW_MS});
  const router = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: NODE_3,
    timeSource: clock,
  });
  try {
    const wsPeerA = new RateLimitedPeerSocket(clock, LINK_RATE_BYTES_PER_SEC);
    const wsPeerB = new RateLimitedPeerSocket(clock, LINK_RATE_BYTES_PER_SEC);
    attachPeer(router, 'peer-a', wsPeerA);
    attachPeer(router, 'peer-b', wsPeerB);

    // 1. Same-turn coalescing admits at most 1 large (~467 KiB) frame per batch.
    const sameTurn1 = router.deliver(
      'peer-a/partition/artifact_payload_chunks-p1-r2',
      buildArtifactChunkAppendEntries(1),
    );
    const sameTurn2 = router.deliver(
      'peer-a/partition/artifact_payload_chunks-p1-r2',
      buildArtifactChunkAppendEntries(2),
    );
    const [out1, out2] = await Promise.all([sameTurn1, sameTurn2]);
    assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(out1)), true);
    assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(out2)), false);
    assert.equal(deliveryTransportOf(out2).reasonCode, CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED);

    // 2. Small Raft heartbeats bypass the 1.5 MiB large-envelope cap and still use the
    //    full 8 MiB CONSENSUS_MAX_PEER_BUFFERED_BYTES headroom.
    wsPeerA.bufferedAmount = 6 * ONE_MIB + 512 * 1024; // 6.5 MiB > 1.5 MiB large cap, < 8 MiB full cap
    const largeAt65Mib = await router.deliver(
      'peer-a/partition/artifact_payload_chunks-p1-r2',
      buildArtifactChunkAppendEntries(3),
    );
    assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(largeAt65Mib)), false);
    assert.equal(
      deliveryTransportOf(largeAt65Mib).reasonCode,
      CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED,
    );
    const smallAt65Mib = await router.deliver(
      'peer-a/partition/service_packages-p1-r2',
      buildSmallHeartbeat('service_packages-p1', 9),
    );
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(smallAt65Mib)),
      true,
      'small Raft heartbeat retains dedicated 6 MiB -> 8 MiB consensus headroom',
    );

    // 3. Cross-peer large-envelope total cap (8 MiB) refuses a large frame with
    //    TOTAL_BUFFER_EXCEEDED while small frames keep their 32 MiB total headroom.
    wsPeerA.bufferedAmount = 4 * ONE_MIB;
    const wsPeerC = new RateLimitedPeerSocket(clock, LINK_RATE_BYTES_PER_SEC);
    wsPeerC.bufferedAmount = 4 * ONE_MIB;
    attachPeer(router, 'peer-c', wsPeerC);
    // Total across peers is 8 MiB; peer-b has 0 buffered, adding ~380 KiB -> > 8 MiB.
    const largeTotalExceeded = await router.deliver(
      'peer-b/partition/artifact_payload_chunks-p1-r3',
      buildArtifactChunkAppendEntries(4),
    );
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(largeTotalExceeded)),
      false,
    );
    assert.equal(
      deliveryTransportOf(largeTotalExceeded).reasonCode,
      CONSENSUS_SEND_REFUSAL.TOTAL_BUFFER_EXCEEDED,
    );
    const smallAt8MibTotal = await router.deliver(
      'peer-b/partition/service_packages-p1-r3',
      buildSmallHeartbeat('service_packages-p1', 10),
    );
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(smallAt8MibTotal)),
      true,
      'small Raft heartbeat still succeeds under 8 MiB large-envelope total cap',
    );

    // 4. Finding #1a: 3.5 MiB large + 4x 220 KiB small in the same turn on an idle socket.
    //    Large writes in its own dedicated frame; small frames stay isolated in their own batch
    //    and ALL 5 envelopes succeed in FIFO order without aborting each other.
    wsPeerA.bufferedAmount = 0;
    wsPeerB.bufferedAmount = 0;
    wsPeerC.bufferedAmount = 0;
    wsPeerB.sentFrames.length = 0;
    const large35Mib = {
      ...buildArtifactChunkAppendEntries(5),
      message: {
        ...buildArtifactChunkAppendEntries(5).message,
        entries: [{entryType: 0, term: '7', index: '105', data: 'L'.repeat(3_500_000)}],
      },
    };
    const buildSmall220Kib = (seq) => ({
      ...buildArtifactChunkAppendEntries(seq),
      groupId: 'service_packages-p1',
      message: {
        ...buildArtifactChunkAppendEntries(seq).message,
        index: String(200 + seq),
        entries: [{entryType: 0, term: '7', index: String(200 + seq), data: 'S'.repeat(220_000)}],
      },
    });
    const mixDeliveries = [
      router.deliver('peer-b/partition/artifact_payload_chunks-p1-r3', large35Mib),
      router.deliver('peer-b/partition/service_packages-p1-r3', buildSmall220Kib(1)),
      router.deliver('peer-b/partition/service_packages-p1-r3', buildSmall220Kib(2)),
      router.deliver('peer-b/partition/service_packages-p1-r3', buildSmall220Kib(3)),
      router.deliver('peer-b/partition/service_packages-p1-r3', buildSmall220Kib(4)),
    ];
    const mixOutcomes = await Promise.all(mixDeliveries);
    assert.equal(
      mixOutcomes.every((o) => isDeliveredTransportDeliveryOutcome(deliveryTransportOf(o))),
      true,
      '3.5 MiB large + 4x 220 KiB small in same turn all succeed without mutual abort',
    );
    assert.equal(wsPeerB.sentFrames.length, 2, 'large frame and small batch travel separately');
    assert.equal(wsPeerB.sentFrames[0].parsed.envelopes.length, 1, 'dedicated large frame first');
    assert.equal(wsPeerB.sentFrames[1].parsed.envelopes.length, 4, '4 small envelopes coalesced');

    // 5. Finding #1b: small heartbeat + large chunk in the same turn when socket fills
    //    to CONSENSUS_LARGE_ENVELOPE_HIGH_WATER_BYTES (256 KiB) — small heartbeat flushes
    //    FIRST in FIFO order and is NEVER aborted by the large-envelope guard!
    wsPeerB.bufferedAmount = TRANSPORT_DEFAULT.CONSENSUS_LARGE_ENVELOPE_HIGH_WATER_BYTES;
    wsPeerB.sentFrames.length = 0;
    const hbBeforeLarge = router.deliver(
      'peer-b/partition/service_packages-p1-r3',
      buildSmallHeartbeat('service_packages-p1', 11),
    );
    const largeAfterHb = router.deliver(
      'peer-b/partition/artifact_payload_chunks-p1-r3',
      buildArtifactChunkAppendEntries(6),
    );
    const [hbOutcome, largeAfterHbOutcome] = await Promise.all([hbBeforeLarge, largeAfterHb]);
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(hbOutcome)),
      true,
      'small heartbeat queued before large envelope flushes cleanly and is never dropped',
    );
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(largeAfterHbOutcome)),
      false,
      'large envelope refused cleanly at >= highWater without touching small heartbeat',
    );
    assert.equal(
      deliveryTransportOf(largeAfterHbOutcome).reasonCode,
      CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED,
    );
    assert.equal(wsPeerB.sentFrames.length, 1, 'only the flushed small heartbeat was written');

    // 6. Finding #2: single oversized 1.89 MiB and 4.5 MiB envelopes above the 1.5 MiB
    //    large-envelope cap still succeed on an empty peer socket (no permanent wedge in
    //    (1.5 MiB, 8 MiB]), while a 2nd large envelope is refused once buffered.
    wsPeerA.bufferedAmount = 0;
    wsPeerB.bufferedAmount = 0;
    wsPeerC.bufferedAmount = 0;
    const single189Mib = await router.deliver(
      'peer-b/partition/artifact_payload_chunks-p1-r3',
      buildArtifactChunkAppendEntries(70, OVERSIZED_ARTIFACT_CHUNK_ENVELOPE_BYTES),
    );
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(single189Mib)),
      true,
      'single 1.89 MiB legacy-sized envelope on empty socket succeeds without wedging',
    );
    wsPeerB.bufferedAmount = 0;
    const single45Mib = {
      ...buildArtifactChunkAppendEntries(7),
      message: {
        ...buildArtifactChunkAppendEntries(7).message,
        entries: [{entryType: 0, term: '7', index: '107', data: 'M'.repeat(4_500_000)}],
      },
    };
    const out45Mib = await router.deliver(
      'peer-b/partition/artifact_payload_chunks-p1-r3',
      single45Mib,
    );
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(out45Mib)),
      true,
      'single 4.5 MiB envelope on empty socket succeeds (no permanent wedge in (1 MiB, 8 MiB])',
    );
    const secondAfter45Mib = await router.deliver(
      'peer-b/partition/artifact_payload_chunks-p1-r3',
      buildArtifactChunkAppendEntries(8),
    );
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(secondAfter45Mib)),
      false,
      'second large envelope refused while 4.5 MiB frame is buffered',
    );
    assert.equal(
      deliveryTransportOf(secondAfter45Mib).reasonCode,
      CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED,
    );

    // 7. Cleanup #3: pre-flush total cross-peer buffer bound catches drift before flush on
    //    small batches too.
    wsPeerB.bufferedAmount = 0;
    const preFlushSmall = router.deliver(
      'peer-b/partition/service_packages-p1-r3',
      buildSmallHeartbeat('service_packages-p1', 12),
    );
    wsPeerA.bufferedAmount = TRANSPORT_DEFAULT.CONSENSUS_MAX_TOTAL_BUFFERED_BYTES;
    const preFlushSmallOut = await preFlushSmall;
    assert.equal(
      isDeliveredTransportDeliveryOutcome(deliveryTransportOf(preFlushSmallOut)),
      false,
      'pre-flush total buffer check aborts small batch when cross-peer total overflows',
    );
    assert.equal(
      deliveryTransportOf(preFlushSmallOut).reasonCode,
      CONSENSUS_SEND_REFUSAL.TOTAL_BUFFER_EXCEEDED,
    );

    // 8. Custom small consensusMaxPeerBufferedBytes keeps thresholdBytes <= maxPeerBufferedBytes.
    const smallCapRouter = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'small-cap',
      consensusMaxPeerBufferedBytes: 400 * 1024,
    });
    try {
      assert.ok(
        smallCapRouter.consensusLargeEnvelopeThresholdBytes <=
          smallCapRouter.consensusLargeEnvelopeMaxPeerBufferedBytes,
        'thresholdBytes stays coherent (<= maxPeerBufferedBytes) on custom small peer buffer cap',
      );
    } finally {
      await smallCapRouter.shutdown();
    }
  } finally {
    await router.shutdown();
    resetRouterProcess();
  }
});

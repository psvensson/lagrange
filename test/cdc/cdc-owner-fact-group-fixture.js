// A three-replica ledger group read through the production strict-read path
// of each hosting node (S0 of the fallback-read closure).
//
// Real: three PartitionService replicas of `replica_operations-p1` on real
// raft-rs (formAdmittedGroup), so every read-authority witness comes from
// PartitionService.handleRemoteQuery; per node a MessageRouter, QueryExecutor,
// CDCIntegrationService, ReplicaHandler (the owner of the replicas the node
// hosts, as bootstrap and join attach them) and ControlPlaneSystemTableGateway;
// a real leadership transfer; raft writes through the leader.
// Substituted: query channel transit between routers (recorded with each
// hop's remaining delivery lifetime, able to make a node unreachable and, for
// one named case, to replace two receivers' answers by redirects); the
// routing projection, which the test writes as rows of a SystemTableCache
// (that projection is the subject: a published leader that is right, stale
// or absent); and, where a case names it, raft traffic held back on the
// group's loopback transport (dropped, or left pending until released).
// Ceiling: one process; rows are seeded straight into a replica's database
// (`workflow_step` names the replica, so an answer shows whose data it
// carries) unless a case writes through raft; a raft write first opens the
// group's write path the way the participant release owner does (origin
// committed, one release resumed over every member's census), with each
// member's release facts read through a one-service handler; no node,
// bootstrap or CDC propagation runs; the ReplicaHandler is constructed,
// never initialized.
import assert from 'node:assert/strict';

import {INITIAL_PARTITION_IDS, SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDCIntegrationService} from '../../src/cdc/cdc-integration-service.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {CDC_OPERATION, SERVICE_STATUS, SERVICE_TYPE, TABLES} from
  '../../src/constants/index.js';
import {ControlPlaneSystemTableGateway} from
  '../../src/control-plane/control-plane-system-table-gateway.js';
import {CONTROL_PLANE_READ_LEADER_MODE} from
  '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {CONTROL_PLANE_READINESS_DIMENSION} from
  '../../src/control-plane/control-plane-readiness-constants.js';
import {OWNER_FACT_UNAVAILABLE_REASON} from
  '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {QUERY_RESPONSE_TYPE} from '../../src/query/query-constants.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {createDefaultPartitionRequestBuilder} from
  '../../src/query/query-executor-partition-request-builders.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../src/raft/raft-rs-ingress-constants.js';
import {RealTimeSource} from '../../src/time/time-source.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {MessageRouter} from '../../src/transport/message-router.js';
import {buildDeliveryEnvelope, deliveryAnswerOf} from
  '../../src/transport/transport-semantic-outcome.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {
  awaitKnownLeader,
  createHeldRaftNetwork,
  freshLeaderBehindCommit,
  isolateFromConsensus,
  openGroupWriteAdmission,
  peerOf,
  requestGroupLeadershipTransfer,
  settleGroupLeader,
  transferGroupLeadership,
  writeThroughLeader,
} from '../partition/partition-group-raft-controls.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

// The table a group hosts: its name, schema, the statement a raft write or a
// seeded row uses (rowParams maps (operationId, replicaId) to its parameters)
// and the statement the owner-fact draft reads. The default is the ledger.
const LEDGER_TABLE = Object.freeze({
  tableName: SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
  schema: Object.freeze({columns: [
    {name: 'operation_id', type: 'TEXT', primaryKey: true},
    {name: 'workflow_step', type: 'TEXT'},
  ]}),
  insertSql: 'INSERT INTO replica_operations (operation_id, workflow_step) VALUES (?, ?)',
  readSql: 'SELECT operation_id, workflow_step FROM replica_operations ' +
    'WHERE operation_id = ?',
  rowParams: (operationId, replicaId) => [operationId, replicaId],
});
const TABLE = LEDGER_TABLE.tableName;
const PARTITION = INITIAL_PARTITION_IDS[TABLE];
const READ_SQL = LEDGER_TABLE.readSql;
const NODES = Object.freeze(['owner-fact-node-a', 'owner-fact-node-b', 'owner-fact-node-c']);
const RAFT_TIMING = Object.freeze({
  heartbeatIntervalMs: 20,
  electionTimeoutMinMs: 150,
  electionTimeoutMaxMs: 300,
});
const FORMATION_BUDGET_MS = 10000;
const READ_TIMEOUT_MS = 2000;
const TRANSIT_MESSAGE_ID = 'owner-fact-group-transit';
// How the node's replicas reach its CDC service: bootstrap and join attach
// them to the CDC provider map and to the replica handler's registry; a
// replica the handler creates later is in the handler's registry only.
const HOSTED_BY = Object.freeze({
  BOOTSTRAP_AND_HANDLER: 'bootstrap-and-handler',
  HANDLER_ONLY: 'handler-only',
});
const REFUSES_CREATION = () => {
  throw new Error('the read fixture creates no replica');
};
const SLICE_FILLER_BYTES = 270 * 1024;
const SLICE_YIELD_ADVANCE_MS = 20;

// Real system clock that can hold the cooperative multi-slice apply yield
// (`yieldTimeSourceTurn` -> `setTimeout(fn, 0)`) on a named replica while its
// commit index is ahead of its applied index.
function createSliceYieldHoldTimeSource() {
  const base = new RealTimeSource();
  let offsetMs = 0;
  let hold = null;
  const isBehindTarget = (state) => {
    const auth = state.service.raft.observeCurrentAuthority();
    return Number(auth.commitIndex) >= state.targetIndex &&
      Number(auth.appliedIndex) < state.targetIndex;
  };
  const releaseHold = () => {
    const active = hold;
    hold = null;
    if (!active) return;
    for (const entry of active.callbacks.splice(0)) {
      if (!entry.cancelled) entry.run();
    }
  };
  return {
    now() {
      if (hold && isBehindTarget(hold)) offsetMs += SLICE_YIELD_ADVANCE_MS;
      return base.now() + offsetMs;
    },
    setTimeout(fn, delayMs, ...args) {
      if (hold && delayMs === 0 && isBehindTarget(hold)) {
        const entry = {cancelled: false, run: () => fn(...args)};
        hold.callbacks.push(entry);
        hold.resolveEntered();
        return entry;
      }
      return base.setTimeout(fn, delayMs, ...args);
    },
    clearTimeout(handle) {
      if (handle && typeof handle === 'object' && 'cancelled' in handle) {
        handle.cancelled = true;
        return;
      }
      base.clearTimeout(handle);
    },
    setInterval: (fn, delayMs, ...args) => base.setInterval(fn, delayMs, ...args),
    clearInterval: (handle) => base.clearInterval(handle),
    arm(service, targetIndex) {
      releaseHold();
      const entered = Promise.withResolvers();
      hold = {service, targetIndex, resolveEntered: entered.resolve, callbacks: []};
      return Object.freeze({entered: entered.promise, release: releaseHold});
    },
    releaseHold,
  };
}

/**
 * The owner-fact request the read arms send a replica, built by the query
 * owner's request builder.
 * @param {Object} service - The receiving replica.
 * @param {Array} params - READ_SQL parameters.
 * @param {Object} [ownerFactFloor] - The read point floor it carries.
 * @return {Object} The QUERY request.
 */
function ownerFactRequestTo(service, params,
  ownerFactFloor = {partitionId: PARTITION, index: 0, term: 0}) {
  return createDefaultPartitionRequestBuilder({
    executionOptions: {
      readAuthority: Object.freeze({leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED}),
      ownerFactFloor: Object.freeze({...ownerFactFloor}),
    },
    forRead: true, params, partitionId: service.partitionId, sql: READ_SQL,
  })();
}

/**
 * The final readOwnerFact request of this group's ledger table: a floor typed
 * by this partition, an explicit deadline and routing class.
 * @param {Array} params - READ_SQL parameters.
 * @param {Object} [overrides] - Fields replaced for a named case.
 * @return {Object} The request draft.
 */
function ownerFactDraft(params, overrides = {}) {
  return {tableName: TABLE, sql: READ_SQL, params,
    floor: {partitionId: PARTITION, index: 0, term: 0},
    deadline: {timeoutMs: READ_TIMEOUT_MS},
    routingReadinessDimension: CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
    ...overrides};
}
/**
 * Open the three-node ledger surface; everything is torn down with `t`.
 * @param {Object} t - The tap test.
 * @param {string} testFileUrl - The test file (port allocation identity).
 * @return {Promise<Object>} The group surface (see the returned members).
 */
async function openLedgerGroupSurface(t, testFileUrl, ledger = LEDGER_TABLE) {
  const table = ledger.tableName;
  const partition = INITIAL_PARTITION_IDS[table];
  const members = Object.freeze(NODES.map((nodeId, index) =>
    Object.freeze([`${partition}-r${index + 1}`, nodeId])));
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: NODES[0]}, raft: RAFT_TIMING});
  LoggingService.getInstance().initialize({level: 'fatal'});
  const ports = createPortAllocator(testFileUrl);
  const routers = new Map();
  const unreachable = new Set();
  const redirects = new Map();
  const transit = [];
  const raft = createHeldRaftNetwork();
  const sliceClock = createSliceYieldHoldTimeSource();
  let group = null;
  t.teardown(async () => {
    sliceClock.releaseHold();
    raft.releasePending();
    try {
      await Promise.all([...routers.values()].map((router) => router.shutdown()));
    } finally {
      try {
        await group?.dispose();
      } finally {
        ConfigurationManager.resetInstance();
        LoggingService.resetInstance();
      }
    }
  });
  group = await formAdmittedGroup({
    partitionId: partition, members, tempPrefix: 'owner-fact-group-',
    serviceOptions: {tableId: table, tableName: table, schema: ledger.schema,
      timeSource: sliceClock},
    budgetMs: FORMATION_BUDGET_MS, transport: raft.network,
  });
  const {services} = group;
  const serviceOfNode = (nodeId) => services[NODES.indexOf(nodeId)];
  const nodeOfAddress = (address) =>
    services.find((service) => service.unifiedAddress === address)?.nodeId ?? null;
  for (const service of services) {
    const router = new MessageRouter({
      nodeId: service.nodeId, wsPort: ports.getPort(), inProcess: true,
      bootIncarnation: TEST_BOOT_INCARNATION,
    });
    await router.initialize({startServer: true});
    // Query traffic reaches the actual partition handler through its node's
    // router; only the group's Raft and admission traffic uses the loopback.
    router.register(service.unifiedAddress, service.transportHandler);
    routers.set(service.nodeId, router);
  }
  const connected = new Set();
  // A reading node holds a live node connection to each peer, so a recovery
  // read treats every remote replica as a connected candidate.
  async function connectReader(nodeId) {
    if (connected.has(nodeId)) return;
    connected.add(nodeId);
    const router = routers.get(nodeId);
    for (const [peerId, peer] of routers) {
      if (peerId === nodeId) continue;
      await router.connectToNode(peerId, peer.advertisedAddress);
      assert.equal(router.getConnectionState(peerId), 'connected',
        `setup: ${nodeId} holds a live connection to ${peerId}`);
    }
  }

  // The answer a receiver's place in a redirect loop gives (named case only).
  function redirectAnswerOf(targetNodeId) {
    const next = redirects.get(targetNodeId);
    return {success: false, error: OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
      failureCode: OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER, partitionId: partition,
      redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT, leaderAddress: next.unifiedAddress};
  }

  async function transitDelivery(targetNodeId, address, message, lifetime) {
    if (unreachable.has(targetNodeId)) {
      return buildDeliveryEnvelope({acknowledged: false, noHandler: true});
    }
    if (redirects.has(targetNodeId)) {
      return buildDeliveryEnvelope({acknowledged: true}, redirectAnswerOf(targetNodeId));
    }
    const {deliveryLifetime, signal} = lifetime;
    const {result, answer} = await routers.get(targetNodeId).deliverLocal(address,
      TRANSIT_MESSAGE_ID, message, null, {timeoutMs: deliveryLifetime.remainingMs(), signal});
    return buildDeliveryEnvelope(result, answer);
  }

  // Only channel transit is substituted: the target node's router delivers to
  // the registered native handler, whose answer is recorded as it was sent.
  // As on the wire, only the remaining duration and the caller's abort cross
  // to the target router; that router's delivery lifetime is its own.
  function installTransit(callerNodeId) {
    routers.get(callerNodeId).setQueryMessageGroupServiceResolver(() => ({
      async sendMessage(address, message, options) {
        const targetNodeId = nodeOfAddress(address);
        const lifetime = options.transportDeliveryOptions;
        const sentAtMs = Date.now();
        const remainingMs = lifetime.deliveryLifetime.remainingMs();
        const delivery = await transitDelivery(targetNodeId, address, message, lifetime);
        transit.push({callerNodeId, targetNodeId, address, sentAtMs, remainingMs,
          leaderRead: message?.leaderRead ?? null,
          reached: !unreachable.has(targetNodeId), answer: deliveryAnswerOf(delivery) ?? null});
        return {delivery};
      },
    }));
  }

  /**
   * The strict-read surface of one hosting node over its own routing
   * projection.
   * @param {string} nodeId - The node issuing reads.
   * @param {Object} projection - {leaderNodeId, hostedBy}: the published
   *   canonical leader in this node's projection (null for none), and how
   *   the node's replica reaches its CDC service (HOSTED_BY).
   * @return {Promise<Object>} {gateway, handler, publishLeader, readLeaderRequired}.
   */
  async function surfaceOf(nodeId, {leaderNodeId, hostedBy = HOSTED_BY.BOOTSTRAP_AND_HANDLER}) {
    await connectReader(nodeId);
    const router = routers.get(nodeId);
    const local = serviceOfNode(nodeId);
    const cache = new SystemTableCache();
    cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT, {
      partition_id: partition, table_id: table,
      ...(leaderNodeId === null ? {} : {leader_node_id: leaderNodeId}),
    });
    for (const service of services) {
      cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT, {
        service_id: service.replicaId, replica_id: service.replicaId,
        service_type: SERVICE_TYPE.PARTITION, partition_id: partition,
        node_id: service.nodeId, address: service.unifiedAddress,
        status: SERVICE_STATUS.ACTIVE,
      });
    }
    const sqlQueryEngine = {queryExecutor: new QueryExecutor({
      nodeId,
      messageRouter: router,
      systemCache: cache,
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    })};
    const attached = hostedBy === HOSTED_BY.BOOTSTRAP_AND_HANDLER;
    const cdc = new CDCIntegrationService({
      nodeId,
      messageRouter: router,
      sqlQueryEngine,
      systemTableCache: cache,
      partitionServicesProvider: () =>
        new Map(attached ? [[local.replicaId, local]] : []),
    });
    cdc.initialize();
    const handler = new ReplicaHandler({nodeId, systemTableCache: cache,
      cdcIntegrationService: cdc, createPartitionService: REFUSES_CREATION});
    if (attached) handler.localServices.set(local.replicaId, local);
    const gateway = new ControlPlaneSystemTableGateway({
      nodeId,
      cdcIntegrationService: cdc,
      systemTableCache: cache,
      sqlQueryEngine,
    });
    installTransit(nodeId);
    return {
      gateway,
      handler,
      queryExecutor: sqlQueryEngine.queryExecutor,
      publishLeader(publishedNodeId) {
        cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPDATE, {
          partition_id: partition, table_id: table, leader_node_id: publishedNodeId,
        });
      },
      // The gateway's leader-qualified read, as every strict consumer asks it.
      readLeaderRequired(tableName, sql, params, readOptions) {
        return gateway.readAuthoritativeRows(tableName, sql, params, {
          timeoutMs: READ_TIMEOUT_MS,
          deliveryPriority: 'critical',
          workClass: 'critical',
          ...readOptions,
        });
      },
    };
  }

  const requestLeadershipTransfer = (from, to) => requestGroupLeadershipTransfer(from, to);
  const transferLeadership = (from, to) => transferGroupLeadership(group, from, to);
  const openWriteAdmission = (leader) => openGroupWriteAdmission(group, leader);

  // A raft write through the leader; answers the applied index it reached.
  const writeRow = (leader, operationId) => writeThroughLeader(group, leader, {
    sql: ledger.insertSql, params: ledger.rowParams(operationId, leader.replicaId),
    entryId: `owner-fact-write-${operationId}`});

  return {
    services,
    nodes: NODES,
    serviceOfNode,
    surfaceOf,
    transit,
    requestLeadershipTransfer,
    transferLeadership,
    writeRow,
    waitFor: (predicate) => group.waitFor(predicate),
    deliveredTo: (service, predicate) => raft.deliveredTo(peerOf(service), predicate),
    // The log index the leader's next write takes, its write path open.
    async nextWriteIndex(leader) {
      await openWriteAdmission(leader);
      return Number(leader.raft.readStatus().lastIndex) + 1;
    },
    // A raft write through the leader, not awaited: its pending answer.
    issueWrite(leader, operationId) {
      return leader.executeQuery(ledger.insertSql, ledger.rowParams(operationId, leader.replicaId),
        {entryId: `owner-fact-write-${operationId}`});
    },
    // Commit a byte-capped filler entry alongside `operationId` in one Ready
    // and hold the leader at the cooperative multi-slice apply yield before
    // `operationId` applies: `commitIndex >= index` while `appliedIndex < index`
    // mid-turn until `release()` lets slice 2 apply `operationId`.
    async holdCommitAdvanceOf(service, operationId) {
      await openWriteAdmission(service);
      const peer = peerOf(service);
      const fillerIndex = Number(service.raft.readStatus().lastIndex) + 1;
      const targetIndex = fillerIndex + 1;
      raft.hold((_address, packet) => String(packet?.to) === peer &&
        packet?.message?.msgType === RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE &&
        Number(packet?.message?.index) < targetIndex);
      const respHold = raft.holdPending((_address, packet) => String(packet?.to) === peer &&
        packet?.message?.msgType === RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE &&
        Number(packet?.message?.index) >= targetIndex);
      const filler = service.executeQuery(ledger.insertSql,
        ledger.rowParams(`${operationId}-slice-filler`, 'x'.repeat(SLICE_FILLER_BYTES)),
        {entryId: `owner-fact-slice-filler-${operationId}`});
      const written = service.executeQuery(ledger.insertSql,
        ledger.rowParams(operationId, service.replicaId),
        {entryId: `owner-fact-write-${operationId}`});
      await respHold.entered;
      const sliceHold = sliceClock.arm(service, targetIndex);
      raft.release();
      return Object.freeze({
        index: targetIndex,
        written,
        entered: sliceHold.entered,
        release() {
          raft.release();
          sliceHold.release();
          filler.catch(() => undefined);
        },
      });
    },
    // Hold, pending, every raft message `service` sends that `predicate`
    // accepts ({msgType, term, commit, ...}).
    holdPendingSendsOf(service, predicate) {
      const peer = peerOf(service);
      return raft.holdPending((_address, packet) =>
        String(packet?.from) === peer && predicate(packet?.message ?? {}));
    },
    // The row as one replica holds it: `workflow_step` names that replica.
    seedRow(service, operationId) {
      service.db.prepare(ledger.insertSql).run(...ledger.rowParams(operationId, service.replicaId));
    },
    setReachable(nodeId, reachable) {
      if (reachable) unreachable.delete(nodeId);
      else unreachable.add(nodeId);
    },
    // Named case only: each listed node's receiver answer becomes a redirect
    // to the replica it maps to.
    redirectInTransit(loop) {
      for (const [nodeId, next] of loop) redirects.set(nodeId, next);
    },
    // One request over the query transport from a node to a replica.
    async deliverOverTransport(viaNodeId, service, request) {
      await connectReader(viaNodeId);
      installTransit(viaNodeId);
      const delivery = await routers.get(viaNodeId).deliver(service.unifiedAddress, request,
        {timeoutMs: READ_TIMEOUT_MS, deliveryPriority: 'critical'});
      return deliveryAnswerOf(delivery);
    },
    awaitKnownLeader: (service, leader) => awaitKnownLeader(group, service, leader),
    settleLeader: (service) => settleGroupLeader(group, service),
    // A leader holding, unapplied, the row `from` committed (shared control).
    freshLeaderBehindCommit: (from, to, operationId) => freshLeaderBehindCommit(group, raft,
      {from, to, write: () => writeRow(from, operationId)}),
    // Cut a replica off from all consensus traffic until it names no leader.
    isolateFromConsensus: (service) => isolateFromConsensus(group, raft, service),
  };
}

export {PARTITION, READ_SQL, READ_TIMEOUT_MS, TABLE, openLedgerGroupSurface,
  ownerFactDraft, ownerFactRequestTo};

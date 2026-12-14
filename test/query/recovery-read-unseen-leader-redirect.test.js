import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CDC_OPERATION,
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {QUERY_RESPONSE_TYPE} from '../../src/query/query-constants.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READINESS_DIMENSION,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway-shared.js';
import {SERVE_ELIGIBILITY_STATE} from '../../src/control-plane/serve-eligibility-owner.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_OPERATION_OUTCOME} from '../../src/raft/raft-operation-port-constants.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {
  READ_ROUTE_SUPERSEDED_CODE,
} from '../../src/query/query-executor-recovery-read-delivery.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../../src/control-plane/control-plane-owner-fact-read.js';

const PARTITION = 'node_endpoints-p1';
const TABLE = 'node_endpoints';
const FOLLOWER_NODE = 'node-f1';
const FOLLOWER_REPLICA = 'node_endpoints-p1-r1';
const FOLLOWER_ADDR = `${FOLLOWER_NODE}/partition/${FOLLOWER_REPLICA}`;
const NEW_LEADER_NODE = 'node-new-leader';
const NEW_LEADER_REPLICA = 'replace-replica-871c51a4';
const NEW_LEADER_ADDR = `${NEW_LEADER_NODE}/partition/${NEW_LEADER_REPLICA}`;
const READ_SQL = 'SELECT * FROM node_endpoints WHERE endpoint_id = ?';

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return {promise, resolve};
}

function buildLeaderWitness({nodeId, replicaId, term = 3, leaderRead = null}) {
  return Object.freeze({
    currentTermApplied: true,
    leaderRead: leaderRead || Object.freeze({
      readIndex: 12,
      term,
    }),
    nodeId,
    partitionId: PARTITION,
    replicaId,
    role: RAFT_ROLE.LEADER,
    state: 'observed',
    term,
  });
}

function createEligibilityOwner(readyNodes = [FOLLOWER_NODE, NEW_LEADER_NODE]) {
  return {
    getCurrentState: () => ({state: SERVE_ELIGIBILITY_STATE.READY}),
    getNodeReadiness: (nodeId) => ({
      dimensions: {
        [CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE]:
          readyNodes.includes(nodeId),
      },
      nodeId,
      ready: readyNodes.includes(nodeId),
      state: SERVE_ELIGIBILITY_STATE.READY,
    }),
    isNodeEligibleForRouting: (nodeId) => readyNodes.includes(nodeId),
    readServeEligibility: async () => ({state: SERVE_ELIGIBILITY_STATE.READY}),
  };
}

function buildExecutorHarness({
  cacheServices = null,
  deliverImpl,
  leaderNodeId = FOLLOWER_NODE,
  localReplicas = [],
  nodeConnections = null,
  partitionTerm = 2,
  readyNodes = [FOLLOWER_NODE, NEW_LEADER_NODE],
  readRetryAttempts = 1,
}) {
  const clock = new VirtualTimeSource({startMs: 100_000});
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT, {
    leader_claim_raft_term: partitionTerm,
    leader_node_id: leaderNodeId,
    partition_id: PARTITION,
    table_id: TABLE,
  });
  const services = cacheServices || [{
    address: FOLLOWER_ADDR,
    node_id: FOLLOWER_NODE,
    partition_id: PARTITION,
    replica_id: FOLLOWER_REPLICA,
    service_id: FOLLOWER_REPLICA,
    service_type: SERVICE_TYPE.PARTITION,
    status: SERVICE_STATUS.ACTIVE,
  }];
  for (const row of services) {
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT, row);
  }

  const conns = nodeConnections || new Map([
    [FOLLOWER_NODE, {
      authenticated: true,
      bootIncarnation: 'boot-f1-1',
      connectionId: 'conn-f1-1',
      generation: 1,
      socket: {id: 'sock-f1-1'},
      state: 'connected',
    }],
    [NEW_LEADER_NODE, {
      authenticated: true,
      bootIncarnation: 'boot-nl-1',
      connectionId: 'conn-nl-1',
      generation: 1,
      socket: {id: 'sock-nl-1'},
      state: 'connected',
    }],
  ]);

  const deliveries = [];
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createEligibilityOwner(readyNodes),
    getLocalPartitionReplicas: () => localReplicas,
    messageRouter: {
      deliver: async (address, request, options) => {
        deliveries.push({address, options, request});
        return deliverImpl(address, request, options);
      },
      getCurrentPrimaryConnectionBootIncarnation: (nodeId) => {
        const conn = conns.get(nodeId);
        return conn ? {
          bootIncarnation: conn.bootIncarnation,
          connectionId: conn.connectionId,
          generation: conn.generation,
          nodeId,
          socket: conn.socket,
        } : null;
      },
      nodeConnections: conns,
      nodeId: 'node-join',
      timeSource: clock,
    },
    nodeId: 'node-join',
    nowFn: () => clock.now(),
    sleepFn: async (ms) => clock.advance(ms),
    systemCache: cache,
  });
  executor.readRetryAttempts = readRetryAttempts;
  return {cache, clock, conns, deliveries, executor};
}

const RECOVERY_READ_OPTIONS = Object.freeze({
  readAuthority: Object.freeze({
    authoritativeReadMode: CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
    leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
  }),
  routingReadinessDimension: CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
  timeoutMs: 2000,
});

test('Positive: pre-CDC recovery read follows follower redirect to unseen newly created leader replica and accepts witnessed answer', async () => {
  const {deliveries, executor} = buildExecutorHarness({
    deliverImpl: async (address, request) => {
      if (address === FOLLOWER_ADDR) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          error: 'Not leader',
          leaderAddress: NEW_LEADER_ADDR,
          redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT,
          success: false,
        });
      }
      if (address === NEW_LEADER_ADDR) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          readAuthorityWitness: buildLeaderWitness({
            leaderRead: request.leaderRead,
            nodeId: NEW_LEADER_NODE,
            replicaId: NEW_LEADER_REPLICA,
            term: 3,
          }),
          rowSetComplete: true,
          rows: [{endpoint_id: 'ep-1', node_id: 'node-join'}],
          success: true,
        });
      }
      throw new Error(`Unexpected address: ${address}`);
    },
  });

  const result = await executor.executeOnPartition(
    PARTITION, READ_SQL, ['ep-1'], true, true, false, RECOVERY_READ_OPTIONS,
  );
  assert.equal(result.success, true);
  assert.deepEqual(result.rows, [{endpoint_id: 'ep-1', node_id: 'node-join'}]);
  assert.deepEqual(
    deliveries.map((d) => d.address),
    [FOLLOWER_ADDR, NEW_LEADER_ADDR],
  );
});

test('Negative 1: explicit strictRouteCurrency: true refuses unseen redirect target absent from routableServices', async () => {
  const {deliveries, executor} = buildExecutorHarness({
    deliverImpl: async (address) => {
      if (address === FOLLOWER_ADDR) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          error: 'Not leader',
          leaderAddress: NEW_LEADER_ADDR,
          redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT,
          success: false,
        });
      }
      throw new Error(`Must not deliver to unseen target under explicit strictRouteCurrency: ${address}`);
    },
  });

  const result = await executor.executeOnPartition(
    PARTITION, READ_SQL, ['ep-1'], true, true, false,
    {...RECOVERY_READ_OPTIONS, strictRouteCurrency: true},
  );
  assert.equal(result.success, false);
  assert.equal(result.failureCode, READ_ROUTE_SUPERSEDED_CODE);
  assert.deepEqual(deliveries.map((d) => d.address), [FOLLOWER_ADDR]);
});

test('Negative 2 & 3 & 4: quarantined, known non-routable (removing), malformed, and self-loop redirect targets fail closed', async () => {
  // (2) Quarantined unseen address
  {
    const {deliveries, executor} = buildExecutorHarness({
      deliverImpl: async (address) => {
        if (address === FOLLOWER_ADDR) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            leaderAddress: NEW_LEADER_ADDR,
            redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT,
            success: false,
          });
        }
        throw new Error(`Must not deliver to quarantined address: ${address}`);
      },
    });
    executor.markTemporarilyUnroutableAddress(PARTITION, NEW_LEADER_ADDR);
    const res = await executor.executeOnPartition(
      PARTITION, READ_SQL, ['ep-1'], true, true, false, RECOVERY_READ_OPTIONS,
    );
    assert.equal(res.success, false);
    assert.equal(res.failureCode, READ_ROUTE_SUPERSEDED_CODE);
    assert.deepEqual(deliveries.map((d) => d.address), [FOLLOWER_ADDR]);
  }

  // (3) Known non-routable row in SERVICES (status: 'removing')
  {
    const {deliveries, executor} = buildExecutorHarness({
      cacheServices: [
        {
          address: FOLLOWER_ADDR,
          node_id: FOLLOWER_NODE,
          partition_id: PARTITION,
          replica_id: FOLLOWER_REPLICA,
          service_id: FOLLOWER_REPLICA,
          service_type: SERVICE_TYPE.PARTITION,
          status: SERVICE_STATUS.ACTIVE,
        },
        {
          address: NEW_LEADER_ADDR,
          node_id: NEW_LEADER_NODE,
          partition_id: PARTITION,
          replica_id: NEW_LEADER_REPLICA,
          service_id: NEW_LEADER_REPLICA,
          service_type: SERVICE_TYPE.PARTITION,
          status: SERVICE_STATUS.REMOVING,
        },
      ],
      deliverImpl: async (address) => {
        if (address === FOLLOWER_ADDR) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            leaderAddress: NEW_LEADER_ADDR,
            redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT,
            success: false,
          });
        }
        throw new Error(`Must not deliver to known removing service: ${address}`);
      },
    });
    const res = await executor.executeOnPartition(
      PARTITION, READ_SQL, ['ep-1'], true, true, false, RECOVERY_READ_OPTIONS,
    );
    assert.equal(res.success, false);
    assert.equal(res.failureCode, READ_ROUTE_SUPERSEDED_CODE);
    assert.deepEqual(deliveries.map((d) => d.address), [FOLLOWER_ADDR]);
  }

  // (4) Malformed address and self-loop redirect
  for (const badLeaderAddr of ['malformed-no-slashes', `${NEW_LEADER_NODE}/other/svc`, FOLLOWER_ADDR]) {
    const {deliveries, executor} = buildExecutorHarness({
      deliverImpl: async (address) => {
        if (address === FOLLOWER_ADDR) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            leaderAddress: badLeaderAddr,
            redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT,
            success: false,
          });
        }
        throw new Error(`Must not deliver to invalid redirect address: ${address}`);
      },
    });
    const res = await executor.executeOnPartition(
      PARTITION, READ_SQL, ['ep-1'], true, true, false, RECOVERY_READ_OPTIONS,
    );
    assert.equal(res.success, false);
    assert.equal(res.failureCode, READ_ROUTE_SUPERSEDED_CODE);
    assert.deepEqual(deliveries.map((d) => d.address), [FOLLOWER_ADDR]);
  }
});

test('Negative 5, 6, 7: peer socket swap mid-flight, stale term below floor, and origin removed mid-flight all fail closed', async () => {
  // (5) Peer socket replaced mid-flight on redirected unseen target
  {
    const entered = createDeferred();
    const release = createDeferred();
    const {conns, executor} = buildExecutorHarness({
      deliverImpl: async (address, request) => {
        if (address === FOLLOWER_ADDR) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            leaderAddress: NEW_LEADER_ADDR,
            redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT,
            success: false,
          });
        }
        entered.resolve();
        await release.promise;
        return buildDeliveryEnvelope({acknowledged: true}, {
          readAuthorityWitness: buildLeaderWitness({
            leaderRead: request.leaderRead,
            nodeId: NEW_LEADER_NODE,
            replicaId: NEW_LEADER_REPLICA,
            term: 3,
          }),
          rowSetComplete: true,
          rows: [{endpoint_id: 'ep-1'}],
          success: true,
        });
      },
    });
    const readPromise = executor.executeOnPartition(
      PARTITION, READ_SQL, ['ep-1'], true, true, false, RECOVERY_READ_OPTIONS,
    );
    await entered.promise;
    conns.set(NEW_LEADER_NODE, {
      authenticated: true,
      bootIncarnation: 'boot-nl-2',
      connectionId: 'conn-nl-2',
      generation: 2,
      socket: {id: 'sock-nl-2'},
      state: 'connected',
    });
    release.resolve();
    const res = await readPromise;
    assert.equal(res.success, false);
    assert.equal(res.failureCode, READ_ROUTE_SUPERSEDED_CODE);
  }

  // (6) Redirected unseen leader answers below self-leader term floor (term 3 < floor 5)
  {
    const localAddr = 'node-join/partition/node_endpoints-p1-local';
    const {executor} = buildExecutorHarness({
      cacheServices: [
        {
          address: localAddr,
          node_id: 'node-join',
          partition_id: PARTITION,
          replica_id: 'node_endpoints-p1-local',
          service_id: 'node_endpoints-p1-local',
          service_type: SERVICE_TYPE.PARTITION,
          status: SERVICE_STATUS.ACTIVE,
        },
        {
          address: FOLLOWER_ADDR,
          node_id: FOLLOWER_NODE,
          partition_id: PARTITION,
          replica_id: FOLLOWER_REPLICA,
          service_id: FOLLOWER_REPLICA,
          service_type: SERVICE_TYPE.PARTITION,
          status: SERVICE_STATUS.ACTIVE,
        },
      ],
      leaderNodeId: 'node-join',
      localReplicas: [{
        partitionId: PARTITION,
        raft: {
          observeCurrentAuthority: () => ({
            groupId: PARTITION,
            outcome: RAFT_OPERATION_OUTCOME.CORE_OK,
            replicaIdentity: 'node_endpoints-p1-local',
            role: RAFT_ROLE.FOLLOWER,
            term: 5,
          }),
        },
        replicaId: 'node_endpoints-p1-local',
      }],
      partitionTerm: 5,
      readyNodes: ['node-join', FOLLOWER_NODE, NEW_LEADER_NODE],
      deliverImpl: async (address, request) => {
        if (address === localAddr || address === FOLLOWER_ADDR) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            leaderAddress: NEW_LEADER_ADDR,
            redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT,
            success: false,
          });
        }
        return buildDeliveryEnvelope({acknowledged: true}, {
          readAuthorityWitness: buildLeaderWitness({
            leaderRead: request.leaderRead,
            nodeId: NEW_LEADER_NODE,
            replicaId: NEW_LEADER_REPLICA,
            term: 3,
          }),
          rowSetComplete: true,
          rows: [{endpoint_id: 'ep-stale'}],
          success: true,
        });
      },
    });
    const res = await executor.executeOnPartition(
      PARTITION, READ_SQL, ['ep-1'], true, true, false, RECOVERY_READ_OPTIONS,
    );
    assert.equal(res.success, false);
    assert.equal(res.failureCode, OWNER_FACT_UNAVAILABLE_REASON.BELOW_TERM_FLOOR);
  }

  // (7) Origin follower removed from cache while unseen redirect is in flight
  {
    const entered = createDeferred();
    const release = createDeferred();
    const {cache, executor} = buildExecutorHarness({
      deliverImpl: async (address, request) => {
        if (address === FOLLOWER_ADDR) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            leaderAddress: NEW_LEADER_ADDR,
            redirect: QUERY_RESPONSE_TYPE.LEADER_REDIRECT,
            success: false,
          });
        }
        entered.resolve();
        await release.promise;
        return buildDeliveryEnvelope({acknowledged: true}, {
          readAuthorityWitness: buildLeaderWitness({
            leaderRead: request.leaderRead,
            nodeId: NEW_LEADER_NODE,
            replicaId: NEW_LEADER_REPLICA,
            term: 3,
          }),
          rowSetComplete: true,
          rows: [{endpoint_id: 'ep-1'}],
          success: true,
        });
      },
    });
    const readPromise = executor.executeOnPartition(
      PARTITION, READ_SQL, ['ep-1'], true, true, false, RECOVERY_READ_OPTIONS,
    );
    await entered.promise;
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
      service_id: FOLLOWER_REPLICA,
    });
    release.resolve();
    const res = await readPromise;
    assert.equal(res.success, false);
    assert.deepEqual(res.rows, []);
    assert.equal(res.failureCode, OWNER_FACT_UNAVAILABLE_REASON.PUBLISHED_LEADER_UNUSABLE);
  }
});

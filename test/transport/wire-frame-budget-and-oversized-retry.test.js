import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {
  TRANSPORT_DEFAULT,
  WIRE_SAFE_RESULT_MAX_BYTES,
} from '../../src/constants/transport.js';
import {
  INITIAL_PARTITION_IDS,
  getSchemaByTableName,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_OPERATION_OUTCOME} from '../../src/raft/raft-operation-port-constants.js';
import {
  ConnectionState,
  MessageRouter,
} from '../../src/transport/message-router.js';
import {
  ROUTER_HANDLER_FAILED_ERROR_CODE,
  ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';
import {
  TRANSPORT_DELIVERY_OUTCOME_REASON_CODE,
  TRANSPORT_DELIVERY_OUTCOME_STATE,
  buildDeliveryEnvelope,
  buildResponseFrameOversizedError,
  deliveryTransportOf,
} from '../../src/transport/transport-semantic-outcome.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {QUERY_RESULT_BUDGET_ERROR_CODE} from '../../src/query/query-result-budget.js';
import {QUERY_ERROR_CODE, QUERY_ERROR_MSG} from '../../src/query/query-constants.js';
import {
  isRetryableControlPlaneError,
  isTerminalTypedDistributedFailure,
} from '../../src/control-plane/control-plane-error-classification.js';
import {RESULT_MAX_BYTES} from '../../src/wasm-service/query-budget-constants.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';
import {
  createCommittedServeEligibilityOwner,
  serveEligibilityAnswer,
} from '../control-plane/serve-eligibility-test-support.js';

const HOST = '127.0.0.1';
const FOUR_MIB = 4 * 1024 * 1024;
const THREE_MIB = 3 * 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await sleep(5);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function configureProcess(nodeId) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: nodeId},
    logging: {level: 'fatal'},
  });
  LoggingService.getInstance().initialize({level: 'fatal'});
}

function resetProcess() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

function bindDirectWebSocketQueryTransport(router) {
  let seq = 0;
  router.setQueryMessageGroupServiceResolver(() => ({
    sendMessage: async (targetAddress, message, sendOptions = {}) => {
      seq += 1;
      const targetNodeId = targetAddress.split('/')[0];
      const outcome = await router.deliverRemote(
        targetAddress,
        `s3-ov-qmsg-${seq}`,
        message,
        targetNodeId,
        sendOptions.correlationId ?? null,
        sendOptions,
      );
      return {
        delivery: buildDeliveryEnvelope(outcome.result, outcome.answer),
      };
    },
  }));
}

function createAllEligibleReadinessService() {
  return createCommittedServeEligibilityOwner({
    defaultAnswer: serveEligibilityAnswer(true),
  });
}

function createThreeReplicaSystemCache(partitionId, addresses) {
  const services = addresses.map((address, idx) => ({
    service_id: `${partitionId}-r${idx + 1}`,
    service_type: SERVICE_TYPE.PARTITION,
    partition_id: partitionId,
    node_id: address.split('/')[0],
    raft_role: idx === 0 ? RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER,
    status: SERVICE_STATUS.ACTIVE,
    address,
  }));
  const partitionRow = {
    partition_id: partitionId,
    leader_node_id: services[0].node_id,
  };
  return {
    get: (table, key) => (
      table === TABLES.PARTITIONS && key === partitionId ? partitionRow : null
    ),
    filter: (table, predicate) => {
      if (table === TABLES.SERVICES) {
        return services.filter(predicate);
      }
      if (table === TABLES.PARTITIONS) {
        return [partitionRow].filter(predicate);
      }
      return [];
    },
    getAll: (table) => (table === TABLES.SERVICES ? services : []),
  };
}

function createReplicaOperationsHost(nodeId, rowCount, payloadBytesPerRow) {
  const partitionId = INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS];
  const replicaId = `${partitionId}-r1`;
  const service = new PartitionService(withFoundingStamp({
    partitionId,
    tableId: TABLES.REPLICA_OPERATIONS,
    tableName: TABLES.REPLICA_OPERATIONS,
    schema: getSchemaByTableName(TABLES.REPLICA_OPERATIONS),
    replicaId,
    replicaIds: [replicaId],
    nodeId,
    dbPath: ':memory:',
  }));
  service.db = new Database(':memory:');
  service.createTable();
  service.initialized = true;
  service.isRunning = true;
  service.raft = {
    observeCurrentAuthority: () => ({
      outcome: RAFT_OPERATION_OUTCOME.CORE_OK,
      groupId: partitionId,
      replicaIdentity: replicaId,
      role: RAFT_ROLE.LEADER,
      term: 1,
      appliedIndex: 42,
      commitIndex: 42,
      currentTermApplied: true,
    }),
  };
  const insert = service.db.prepare(
    'INSERT INTO replica_operations (' +
      'operation_id, type, partition_id, entity_type, entity_id, ' +
      'source_node_id, target_node_id, status, workflow_step, ' +
      'created_at, updated_at, steps_history' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const filler = 'R'.repeat(payloadBytesPerRow);
  const txn = service.db.transaction(() => {
    for (let i = 0; i < rowCount; i += 1) {
      insert.run(
        `op-${String(i).padStart(4, '0')}`,
        'ADD',
        'p1',
        'partition',
        'p1',
        'n1',
        'n2',
        'completed',
        'COMPLETED',
        1000 + i,
        1001 + i,
        filler,
      );
    }
  });
  txn();
  return service;
}

test('transport frame ceiling stays at 4 MiB and WIRE_SAFE_RESULT_MAX_BYTES is 3 MiB', (t) => {
  t.equal(
    TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_FRAME_BYTES,
    FOUR_MIB,
    'SERVICE_RESPONSE_MAX_FRAME_BYTES remains strictly 4 MiB for Raft headroom',
  );
  t.equal(
    WIRE_SAFE_RESULT_MAX_BYTES,
    THREE_MIB,
    'WIRE_SAFE_RESULT_MAX_BYTES is strictly derived at 3 MiB (< 4 MiB frame ceiling)',
  );
  t.ok(
    WIRE_SAFE_RESULT_MAX_BYTES < TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_FRAME_BYTES,
    'wire-safe result ceiling leaves headroom below the 4 MiB frame cap',
  );
  t.end();
});

test('oversized response frame returns typed ROUTER_RESPONSE_FRAME_OVERSIZED ' +
  '(not ROUTER_HANDLER_FAILED) and QueryExecutor aborts in 1 attempt across ' +
  '3 replicas × 3 retries', {timeout: 20000}, async (t) => {
  configureProcess('s3-ov-resp');
  const ports = createPortAllocator();
  const respPort = ports.getPort();
  const reqPort = ports.getPort();
  const responder = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 's3-ov-resp',
    wsHost: HOST,
    wsPort: respPort,
  });
  const requester = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 's3-ov-req',
    wsHost: HOST,
    wsPort: reqPort,
  });

  try {
    await responder.initialize({startServer: true});
    await requester.initialize({startServer: true});
    bindDirectWebSocketQueryTransport(requester);

    const partitionId = 'oversized-p1';
    const addresses = [
      `s3-ov-resp/partition/${partitionId}-r1`,
      `s3-ov-resp/partition/${partitionId}-r2`,
      `s3-ov-resp/partition/${partitionId}-r3`,
    ];
    const oversizedPayload = {success: true, rows: [{blob: 'Z'.repeat(FOUR_MIB + 65536)}]};
    for (const addr of addresses) {
      responder.register(addr, () => oversizedPayload);
    }

    await requester.connectToNode('s3-ov-resp', `ws://${HOST}:${respPort}`);
    await waitUntil(
      () => responder.nodeConnections.get('s3-ov-req')?.state === ConnectionState.CONNECTED,
      'responder adopted requester connection',
    );

    // Direct router delivery verifies exact wire error code & reason code.
    const directDelivery = await requester.deliver(addresses[0], {type: 'QUERY'});
    const directFacts = deliveryTransportOf(directDelivery);
    t.equal(directFacts.deliveryState, TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED);
    t.equal(
      directFacts.errorCode,
      ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
      'wire refusal preserves typed ROUTER_RESPONSE_FRAME_OVERSIZED error code',
    );
    t.not(
      directFacts.errorCode,
      ROUTER_HANDLER_FAILED_ERROR_CODE,
      'never collapsed into generic ROUTER_HANDLER_FAILED',
    );
    t.equal(
      directFacts.reasonCode,
      TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.RESPONSE_FRAME_OVERSIZED,
    );

    // QueryExecutor across 3 replicas × 3 attempts must abort in 1 attempt (NOT 9×).
    const deliverCalls = [];
    const spyingRouter = Object.create(requester);
    spyingRouter.deliver = async (address, payload, opts) => {
      deliverCalls.push(address);
      return requester.deliver(address, payload, opts);
    };
    const executor = new QueryExecutor({
      messageRouter: spyingRouter,
      systemCache: createThreeReplicaSystemCache(partitionId, addresses),
      controlPlaneReadinessService: createAllEligibleReadinessService(),
    });

    const queryResult = await executor.executeOnPartition(
      partitionId,
      'SELECT * FROM oversized_table',
      [],
      true,
      true,
      false,
      {maxAttempts: 3},
    );
    t.equal(queryResult.success, false, 'oversized query fails cleanly');
    t.equal(
      queryResult.errorCode,
      ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
      'QueryExecutor surfaces ROUTER_RESPONSE_FRAME_OVERSIZED',
    );
    t.equal(
      deliverCalls.length,
      1,
      'aborts after exactly 1 attempt across 3 replicas × 3 retries (zero 9× storm)',
    );
    t.equal(
      responder.getStats().serviceResponseWriter.oversizedFrames,
      2,
      'exactly 1 direct + 1 QueryExecutor oversized frame (not 1 + 9)',
    );
  } finally {
    await requester.shutdown();
    await responder.shutdown();
    resetProcess();
  }
});

test('QueryExecutor treats thrown ROUTER_RESPONSE_FRAME_OVERSIZED and ' +
  'BYTES_EXHAUSTED (including after leader redirect) as non-retryable in 1 attempt',
async (t) => {
  configureProcess('s3-nonretry-unit');
  const partitionId = 'nonretry-p1';
  const addresses = [
    'node-1/partition/nonretry-p1-r1',
    'node-2/partition/nonretry-p1-r2',
    'node-3/partition/nonretry-p1-r3',
  ];

  try {
    // Case 1: Thrown ROUTER_RESPONSE_FRAME_OVERSIZED error.
    const thrownCalls = [];
    const throwingExecutor = new QueryExecutor({
      messageRouter: {
        deliver: async (address) => {
          thrownCalls.push(address);
          throw buildResponseFrameOversizedError(
            'Serialized SERVICE_RESPONSE exceeds max limit 4194304 bytes',
          );
        },
        getConnectionState: () => ConnectionState.CONNECTED,
      },
      systemCache: createThreeReplicaSystemCache(partitionId, addresses),
      controlPlaneReadinessService: createAllEligibleReadinessService(),
    });
    const thrownResult = await throwingExecutor.executeOnPartition(
      partitionId, 'SELECT * FROM replica_operations', [], true, true, false,
      {maxAttempts: 3},
    );
    t.equal(thrownResult.success, false);
    t.equal(thrownResult.errorCode, ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE);
    t.equal(thrownCalls.length, 1, 'thrown oversized error aborts in 1 attempt');

    // Case 2: BYTES_EXHAUSTED response from partition replica.
    const budgetCalls = [];
    const budgetExecutor = new QueryExecutor({
      messageRouter: {
        deliver: async (address) => {
          budgetCalls.push(address);
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            error: 'Query result exceeded byte budget (3145728 bytes)',
            errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
            partitionId,
          });
        },
        getConnectionState: () => ConnectionState.CONNECTED,
      },
      systemCache: createThreeReplicaSystemCache(partitionId, addresses),
      controlPlaneReadinessService: createAllEligibleReadinessService(),
    });
    const budgetResult = await budgetExecutor.executeOnPartition(
      partitionId, 'SELECT * FROM replica_operations', [], true, true, false,
      {maxAttempts: 3},
    );
    t.equal(budgetResult.success, false);
    t.equal(budgetResult.errorCode, QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED);
    t.equal(budgetCalls.length, 1, 'BYTES_EXHAUSTED aborts in 1 attempt (not 9×)');

    // Case 3: Leader redirect lands on BYTES_EXHAUSTED -> no fallback to replica 2/3.
    const redirectCalls = [];
    const redirectExecutor = new QueryExecutor({
      messageRouter: {
        deliver: async (address) => {
          redirectCalls.push(address);
          if (address === addresses[0]) {
            return buildDeliveryEnvelope({acknowledged: true}, {
              success: false,
              redirect: 'LEADER_REDIRECT',
              leaderAddress: addresses[1],
              partitionId,
            });
          }
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            error: 'Query result exceeded byte budget (3145728 bytes)',
            errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
            partitionId,
          });
        },
        getConnectionState: () => ConnectionState.CONNECTED,
      },
      systemCache: createThreeReplicaSystemCache(partitionId, addresses),
      controlPlaneReadinessService: createAllEligibleReadinessService(),
    });
    const redirectResult = await redirectExecutor.executeOnPartition(
      partitionId, 'SELECT * FROM replica_operations', [], true, true, false,
      {maxAttempts: 3},
    );
    t.equal(redirectResult.success, false);
    t.equal(redirectResult.errorCode, QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED);
    t.same(
      redirectCalls,
      [addresses[0], addresses[1]],
      'redirect to leader aborts immediately on BYTES_EXHAUSTED without trying replica 3',
    );
  } finally {
    resetProcess();
  }
});

test('executeRemoteQuery (wireRead: true) enforces WIRE_SAFE_RESULT_MAX_BYTES ' +
  'before 5 MiB serialization while local non-wire reads retain 8 MiB budget',
{timeout: 20000}, async (t) => {
  configureProcess('s3-wire-budget-leader');
  const ports = createPortAllocator();
  const leaderPort = ports.getPort();
  const followerPort = ports.getPort();
  const leaderRouter = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 's3-wire-budget-leader',
    wsHost: HOST,
    wsPort: leaderPort,
  });
  const followerRouter = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 's3-wire-budget-follower',
    wsHost: HOST,
    wsPort: followerPort,
  });

  // 360 rows × 10 KiB ~= 3.6 MiB: > WIRE_SAFE_RESULT_MAX_BYTES (3 MiB),
  // < RESULT_MAX_BYTES (8 MiB).
  const host = createReplicaOperationsHost('s3-wire-budget-leader', 360, 10_000);
  const partitionId = host.partitionId;
  const addresses = [
    `s3-wire-budget-leader/partition/${partitionId}-r1`,
    `s3-wire-budget-leader/partition/${partitionId}-r2`,
    `s3-wire-budget-leader/partition/${partitionId}-r3`,
  ];

  try {
    // 1. Local non-wire read still succeeds at 8 MiB ceiling.
    const localResult = await host.executeQuery(
      'SELECT * FROM replica_operations',
      [],
      {
        wireRead: false,
        resultMaxBytes: RESULT_MAX_BYTES,
      },
    );
    t.equal(
      localResult.success,
      true,
      'local non-wire read of 3.6 MiB succeeds under 8 MiB local budget',
    );
    t.equal(localResult.rows.length, 360);

    // 2. Wire read with undefined resultMaxBytes clamps to WIRE_SAFE_RESULT_MAX_BYTES.
    const undefinedBudgetWire = await host.handleRemoteQuery({
      type: 'QUERY',
      sql: 'SELECT * FROM replica_operations',
      params: [],
    });
    t.equal(undefinedBudgetWire.success, false, 'unbounded wire read fails fast');
    t.equal(
      undefinedBudgetWire.errorCode,
      QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
    );

    // 3. Wire read requesting 8 MiB is ALSO clamped to WIRE_SAFE_RESULT_MAX_BYTES.
    const oversizedBudgetWire = await host.handleRemoteQuery({
      type: 'QUERY',
      sql: 'SELECT * FROM replica_operations',
      params: [],
      resultMaxBytes: RESULT_MAX_BYTES,
    });
    t.equal(oversizedBudgetWire.success, false, '8 MiB wire request clamped to 3 MiB');
    t.equal(
      oversizedBudgetWire.errorCode,
      QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
    );

    // 4. End-to-end over real WebSocket + QueryExecutor (3 replicas × 3 retries):
    //    fails fast in 1 attempt with BYTES_EXHAUSTED and ZERO oversized frames.
    await leaderRouter.initialize({startServer: true});
    await followerRouter.initialize({startServer: true});
    bindDirectWebSocketQueryTransport(followerRouter);
    for (const addr of addresses) {
      leaderRouter.register(addr, (envelope) =>
        host.handleRemoteQuery(envelope.payload));
    }
    await followerRouter.connectToNode(
      's3-wire-budget-leader',
      `ws://${HOST}:${leaderPort}`,
    );
    await waitUntil(
      () => leaderRouter.nodeConnections.get('s3-wire-budget-follower')?.state ===
        ConnectionState.CONNECTED,
      'leader adopted follower connection',
    );

    const deliverCalls = [];
    const spyingRouter = Object.create(followerRouter);
    spyingRouter.deliver = async (address, payload, opts) => {
      deliverCalls.push(address);
      return followerRouter.deliver(address, payload, opts);
    };
    const executor = new QueryExecutor({
      messageRouter: spyingRouter,
      systemCache: createThreeReplicaSystemCache(partitionId, addresses),
      controlPlaneReadinessService: createAllEligibleReadinessService(),
    });
    const endToEnd = await executor.executeOnPartition(
      partitionId,
      'SELECT * FROM replica_operations',
      [],
      true,
      true,
      false,
      {maxAttempts: 3},
    );
    t.equal(endToEnd.success, false);
    t.equal(endToEnd.errorCode, QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED);
    t.equal(
      deliverCalls.length,
      1,
      'QueryExecutor aborts in 1 attempt on wire BYTES_EXHAUSTED (not 9×)',
    );
    t.equal(
      leaderRouter.getStats().serviceResponseWriter.oversizedFrames,
      0,
      'ServiceResponseWriter never had to serialize and drop a >4 MiB frame',
    );
  } finally {
    host.db.close();
    await followerRouter.shutdown();
    await leaderRouter.shutdown();
    resetProcess();
  }
});

test('NB-5: control-plane error classification treats deterministic oversized ' +
  'DISTRIBUTED_PARTICIPANT_FAILURE as terminal (non-retryable) while keeping ' +
  'mixed transient failures retryable', (t) => {
  const bytesExhaustedWrapped = {
    success: false,
    errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
    error: QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE,
    participantFailures: [{
      errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
      error: 'Query result byte budget exhausted',
    }],
  };
  t.equal(
    isTerminalTypedDistributedFailure(bytesExhaustedWrapped),
    true,
    'BYTES_EXHAUSTED wrapped in DISTRIBUTED_PARTICIPANT_FAILURE is terminal',
  );
  t.equal(
    isRetryableControlPlaneError(bytesExhaustedWrapped),
    false,
    'outer control-plane retry loops do not retry BYTES_EXHAUSTED participant failure',
  );

  const frameOversizedWrapped = {
    success: false,
    errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
    error: QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE,
    firstFailedParticipant: {
      errorCode: ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
      error: 'Serialized SERVICE_RESPONSE exceeds max limit 4194304 bytes',
    },
  };
  t.equal(
    isTerminalTypedDistributedFailure(frameOversizedWrapped),
    true,
    'ROUTER_RESPONSE_FRAME_OVERSIZED wrapped in firstFailedParticipant is terminal',
  );
  t.equal(
    isRetryableControlPlaneError(frameOversizedWrapped),
    false,
    'outer control-plane retry loops do not retry oversized frame participant failure',
  );

  const mixedTransient = {
    success: false,
    errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
    error: QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE,
    participantFailures: [
      {errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED},
      {error: 'Message timeout'},
    ],
  };
  t.equal(
    isTerminalTypedDistributedFailure(mixedTransient),
    false,
    'mixed oversized + transient timeout is not classified terminal',
  );
  t.equal(
    isRetryableControlPlaneError(mixedTransient),
    true,
    'mixed oversized + transient timeout remains retryable',
  );
  t.end();
});

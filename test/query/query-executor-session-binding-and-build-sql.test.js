/**
 * Query Executor Tests
 * Tests for parallel query execution across partitions.
 * All queries route through message router using service addresses from system cache.
 * Requirements: 6.2, 6.4, 22.1, 22.6
 */

import Database from 'better-sqlite3';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {
  mockPartitionData,
  createMockMessageRouter,
  createMockSystemCache,
  parseSQL,
} from './query-executor-test-support.js';
import {NodeService} from '../../src/node/node-service.js';
import {ERRORS} from '../../src/constants/index.js';
import {
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {PG_ERROR_CODE} from '../../src/runtime/pgwire-protocol-constants.js';
import {
  QUERY_DEFAULTS,
  QUERY_ERROR_CODE,
} from '../../src/query/query-constants.js';
import {
  STATEMENT_ADMISSION,
  admitBoundedDeleteExecution,
} from '../../src/query/sql-query-engine-statement-admission.js';
import {admitPartitionStatement} from '../../src/partition/partition-statement-admission.js';
import {
  PARTITION_STATEMENT_PATH,
  PARTITION_STATEMENT_REFUSAL_LAYER,
} from '../../src/partition/partition-statement-admission-constants.js';

// Initialize configuration for tests
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {createCommittedServeEligibilityOwner} from '../control-plane/serve-eligibility-test-support.js';
const config = ConfigurationManager.getInstance();
config.initialize();


test('QueryExecutor - executeOnPartition pins session-bound writes to the ' +
  'same replica address across calls', async (t) => {
  const deliveries = [];
  const partitionId = 'replica_operations-p1';
  const leaderAddress = 'leader-node/partition/replica_operations-p1-r1';
  const fallbackAddress = 'follower-node/partition/replica_operations-p1-r2';
  const systemCache = {
    partitions: [
      {
        partition_id: partitionId,
        leader_node_id: 'leader-node',
        table_name: TABLES.REPLICA_OPERATIONS,
      },
    ],
    services: [
      {
        service_id: 'replica_operations-p1-r1',
        service_type: SERVICE_TYPE.PARTITION,
        partition_id: partitionId,
        node_id: 'leader-node',
        raft_role: 'leader',
        address: leaderAddress,
        status: SERVICE_STATUS.ACTIVE,
      },
      {
        service_id: 'replica_operations-p1-r2',
        service_type: SERVICE_TYPE.PARTITION,
        partition_id: partitionId,
        node_id: 'follower-node',
        raft_role: 'follower',
        address: fallbackAddress,
        status: SERVICE_STATUS.ACTIVE,
      },
    ],
    get(tableName, key) {
      if (tableName === TABLES.PARTITIONS) {
        return this.partitions.find((row) => row.partition_id === key) || null;
      }
      return null;
    },
    filter(tableName, predicate) {
      if (tableName === TABLES.SERVICES) {
        return this.services.filter(predicate);
      }
      return [];
    },
  };
  const messageRouter = {
    async deliver(address) {
      deliveries.push(address);
      return buildDeliveryEnvelope({acknowledged: true}, {
        success: true,
        changes: 1,
        rows: [],
      });
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    systemCache,
    nodeId: 'local-node',
  });

  const firstResult = await executor.executeOnPartition(
    partitionId,
    'UPDATE replica_operations SET status = ? WHERE operation_id = ?',
    ['creating', 'op-1'],
    false,
    false,
    false,
    {sessionId: 'tx-1'},
  );
  systemCache.partitions[0].leader_node_id = 'follower-node';
  systemCache.services[0].raft_role = 'follower';
  systemCache.services[1].raft_role = 'leader';
  const secondResult = await executor.executeOnPartition(
    partitionId,
    'UPDATE replica_operations SET status = ? WHERE operation_id = ?',
    ['sending', 'op-1'],
    false,
    false,
    false,
    {sessionId: 'tx-1'},
  );

  t.equal(firstResult.success, true);
  t.equal(secondResult.success, true);
  t.same(
    deliveries,
    [leaderAddress, leaderAddress],
    'session-bound writes should stay pinned to the replica that accepted the earlier step',
  );
});

test('QueryExecutor - executeOnPartition clears session-bound replica ' +
  'affinity after successful transactional teardown', async (t) => {
  const deliveries = [];
  const partitionId = 'replica_operations-p1';
  const leaderAddress = 'leader-node/partition/replica_operations-p1-r1';
  const fallbackAddress = 'follower-node/partition/replica_operations-p1-r2';
  const systemCache = {
    partitions: [
      {
        partition_id: partitionId,
        leader_node_id: 'leader-node',
        table_name: TABLES.REPLICA_OPERATIONS,
      },
    ],
    services: [
      {
        service_id: 'replica_operations-p1-r1',
        service_type: SERVICE_TYPE.PARTITION,
        partition_id: partitionId,
        node_id: 'leader-node',
        raft_role: 'leader',
        address: leaderAddress,
        status: SERVICE_STATUS.ACTIVE,
      },
      {
        service_id: 'replica_operations-p1-r2',
        service_type: SERVICE_TYPE.PARTITION,
        partition_id: partitionId,
        node_id: 'follower-node',
        raft_role: 'follower',
        address: fallbackAddress,
        status: SERVICE_STATUS.ACTIVE,
      },
    ],
    get(tableName, key) {
      if (tableName === TABLES.PARTITIONS) {
        return this.partitions.find((row) => row.partition_id === key) || null;
      }
      return null;
    },
    filter(tableName, predicate) {
      if (tableName === TABLES.SERVICES) {
        return this.services.filter(predicate);
      }
      return [];
    },
  };
  const messageRouter = {
    async deliver(address) {
      deliveries.push(address);
      return buildDeliveryEnvelope({acknowledged: true}, {
        success: true,
        changes: 1,
        rows: [],
      });
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    systemCache,
    nodeId: 'local-node',
  });

  await executor.executeOnPartition(
    partitionId,
    'UPDATE replica_operations SET status = ? WHERE operation_id = ?',
    ['creating', 'op-1'],
    false,
    false,
    false,
    {sessionId: 'tx-1'},
  );
  systemCache.partitions[0].leader_node_id = 'follower-node';
  systemCache.services[0].raft_role = 'follower';
  systemCache.services[1].raft_role = 'leader';
  await executor.executeOnPartition(
    partitionId,
    '',
    [],
    false,
    false,
    false,
    {
      sessionId: 'tx-1',
      clearSessionPartitionAffinityOnSuccess: true,
      buildRequest: () => ({type: 'TRANSACTION', operation: 'COMMIT'}),
    },
  );
  const thirdResult = await executor.executeOnPartition(
    partitionId,
    'UPDATE replica_operations SET status = ? WHERE operation_id = ?',
    ['completed', 'op-1'],
    false,
    false,
    false,
    {sessionId: 'tx-1'},
  );

  t.equal(thirdResult.success, true);
  t.same(
    deliveries,
    [leaderAddress, leaderAddress, fallbackAddress],
    'successful teardown should release session affinity so later work can follow fresh routing',
  );
});

test('QueryExecutor - executeOnPartition quarantines thrown stale no-handler ' +
  'leader address across consecutive writes', async (t) => {
  const deliveries = [];
  const partitionId = 'replica_operations-p1';
  const staleAddress = 'leader-node/partition/replica_operations-p1-r1';
  const fallbackAddress = 'follower-node/partition/replica_operations-p1-r2';

  const systemCache = {
    partitions: [
      {
        partition_id: partitionId,
        leader_node_id: 'leader-node',
      },
    ],
    services: [
      {
        service_id: 'replica_operations-p1-r1',
        service_type: 'partition',
        partition_id: partitionId,
        node_id: 'leader-node',
        raft_role: 'leader',
        address: staleAddress,
        status: 'active',
      },
      {
        service_id: 'replica_operations-p1-r2',
        service_type: 'partition',
        partition_id: partitionId,
        node_id: 'follower-node',
        raft_role: 'follower',
        address: fallbackAddress,
        status: 'active',
      },
    ],
    get(type, key) {
      if (type === 'partitions') {
        return this.partitions.find((partition) =>
          partition.partition_id === key,
        ) || null;
      }
      return null;
    },
    filter(type, predicate) {
      if (type === 'services') {
        return this.services.filter(predicate);
      }
      if (type === 'partitions') {
        return this.partitions.filter(predicate);
      }
      return [];
    },
  };

  const routingMetadataOverlay = {
    getPartitionById() {
      return null;
    },
    getServicesForPartition() {
      return [];
    },
    async refreshPartitionRouting() {
      return false;
    },
  };

  const messageRouter = {
    async deliver(address) {
      deliveries.push(address);
      if (address === staleAddress) {
        throw new Error(`${ERRORS.NO_HANDLER_FOR_ADDRESS} ${address}`);
      }
      if (address === fallbackAddress) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: true,
          changes: 1,
          rows: [],
        });
      }
      return buildDeliveryEnvelope({acknowledged: true}, {
        success: false,
        error: 'unexpected address',
      });
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    systemCache,
    routingMetadataOverlay,
    nodeId: 'local-node',
    noHandlerAddressQuarantineMs: 60000,
  });

  const firstResult = await executor.executeOnPartition(
    partitionId,
    'UPDATE replica_operations SET status = ? WHERE operation_id = ?',
    ['active', 'op-1'],
    false,
  );
  const secondResult = await executor.executeOnPartition(
    partitionId,
    'UPDATE replica_operations SET status = ? WHERE operation_id = ?',
    ['completed', 'op-1'],
    false,
  );

  t.equal(firstResult.success, true);
  t.equal(secondResult.success, true);
  t.same(
    deliveries,
    [staleAddress, fallbackAddress, fallbackAddress],
    'second write should skip the quarantined stale no-handler leader address when no-handler arrives as a thrown transport error',
  );
  t.end();
});

test('QueryExecutor - control-plane no-handler quarantine stays active until ' +
  'service metadata changes', async (t) => {
  const partitionId = 'replica_operations-p1';
  const staleAddress = 'leader-node/partition/replica_operations-p1-r1';
  let nowMs = 1_000;
  const realDateNow = Date.now;
  Date.now = () => nowMs;
  t.teardown(() => {
    Date.now = realDateNow;
  });

  const systemCache = {
    partitions: [
      {
        partition_id: partitionId,
        table_name: TABLES.REPLICA_OPERATIONS,
        leader_node_id: 'leader-node',
      },
    ],
    services: [],
    get(type, key) {
      if (type === 'partitions') {
        return this.partitions.find((partition) =>
          partition.partition_id === key,
        ) || null;
      }
      return null;
    },
    filter(type, predicate) {
      if (type === 'services') {
        return this.services.filter(predicate);
      }
      if (type === 'partitions') {
        return this.partitions.filter(predicate);
      }
      return [];
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache,
    nodeId: 'local-node',
  });

  const originalService = {
    service_id: 'replica_operations-p1-r1',
    service_type: 'partition',
    partition_id: partitionId,
    node_id: 'leader-node',
    raft_role: 'leader',
    address: staleAddress,
    status: 'active',
    updated_at: 100,
  };

  executor.markTemporarilyUnroutableAddress(
    partitionId,
    staleAddress,
    originalService,
  );

  nowMs += QUERY_DEFAULTS.NO_SERVICE_WARN_THROTTLE_MS + 1_000;
  t.equal(
    executor.isTemporarilyUnroutableAddress(
      partitionId,
      staleAddress,
      originalService,
    ),
    true,
    'control-plane stale address should remain shadowed beyond the generic warn throttle while metadata is unchanged',
  );

  const refreshedService = {
    ...originalService,
    updated_at: 200,
  };
  t.equal(
    executor.isTemporarilyUnroutableAddress(
      partitionId,
      staleAddress,
      refreshedService,
    ),
    false,
    'updated service metadata should immediately release the stale no-handler shadow',
  );
});

test('QueryExecutor - non-control-plane no-handler quarantine keeps default ' +
  'short window', async (t) => {
  const partitionId = 'users-p1';
  const address = 'leader-node/partition/users-p1-r1';
  let nowMs = 5_000;
  const realDateNow = Date.now;
  Date.now = () => nowMs;
  t.teardown(() => {
    Date.now = realDateNow;
  });

  const systemCache = {
    partitions: [
      {
        partition_id: partitionId,
        table_name: 'users',
        leader_node_id: 'leader-node',
      },
    ],
    get(type, key) {
      if (type === 'partitions') {
        return this.partitions.find((partition) =>
          partition.partition_id === key,
        ) || null;
      }
      return null;
    },
    filter() {
      return [];
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache,
    nodeId: 'local-node',
  });

  executor.markTemporarilyUnroutableAddress(partitionId, address, {
    service_id: 'users-p1-r1',
    service_type: 'partition',
    partition_id: partitionId,
    node_id: 'leader-node',
    raft_role: 'leader',
    address,
    status: 'active',
    updated_at: 100,
  });

  nowMs += QUERY_DEFAULTS.NO_SERVICE_WARN_THROTTLE_MS + 1_000;
  t.equal(
    executor.isTemporarilyUnroutableAddress(partitionId, address),
    false,
    'non-control-plane partitions should age out at the default short quarantine window',
  );
});

test('QueryExecutor - findPartitionLeaderAddress prefers canonical partition leader ' +
  'over stale service raft_role metadata', (t) => {
  const systemCache = {
    partitions: [
      {
        partition_id: 'p1',
        leader_node_id: 'node1',
      },
    ],
    services: [
      {
        service_id: 'p1-node1',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node1',
        raft_role: null,
        address: 'node1/partition/p1',
        status: 'active',
      },
      {
        service_id: 'p1-node2',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node2',
        raft_role: 'leader',
        address: 'node2/partition/p1',
        status: 'active',
      },
    ],
    get: function(type, key) {
      if (type === 'partitions') {
        return this.partitions.find((partition) => partition.partition_id === key) || null;
      }
      return null;
    },
    filter: function(type, predicate) {
      if (type === 'services') {
        return this.services.filter(predicate);
      }
      if (type === 'partitions') {
        return this.partitions.filter(predicate);
      }
      return [];
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache,
  });

  const address = executor.findPartitionLeaderAddress('p1');

  t.equal(address, 'node1/partition/p1');
  t.end();
});

test('QueryExecutor - excludes creating and syncing services from routable candidates',
  (t) => {
    const systemCache = {
      services: [
        {
          service_id: 'p1-creating',
          service_type: 'partition',
          partition_id: 'p1',
          node_id: 'node1',
          raft_role: 'leader',
          address: 'node1/partition/p1',
          status: 'creating',
        },
        {
          service_id: 'p1-syncing',
          service_type: 'partition',
          partition_id: 'p1',
          node_id: 'node2',
          raft_role: 'follower',
          address: 'node2/partition/p1',
          status: 'syncing',
        },
        {
          service_id: 'p1-active',
          service_type: 'partition',
          partition_id: 'p1',
          node_id: 'node3',
          raft_role: 'leader',
          address: 'node3/partition/p1',
          status: 'active',
        },
      ],
      filter(type, predicate) {
        if (type === 'services') {
          return this.services.filter(predicate);
        }
        return [];
      },
    };

    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache,
    });

    const services = executor.getRoutablePartitionServices('p1');

    t.same(
      services.map((service) => service.service_id),
      ['p1-active'],
      'only fully active partition services should be routable',
    );
    t.end();
  });

test('QueryExecutor - read candidates ignore NodeService leader hints', (t) => {
  const originalGetInstance = NodeService.getInstance;
  NodeService.getInstance = () => ({
    getPartitionLeader: () => ({
      address: 'stale-node/partition/p1',
      nodeId: 'stale-node',
      replicaId: 'stale-r1',
    }),
  });

  try {
    const systemCache = {
      services: [
        {
          service_id: 'p1-leader',
          service_type: 'partition',
          partition_id: 'p1',
          node_id: 'fresh-node',
          raft_role: 'leader',
          address: 'fresh-node/partition/p1',
          status: 'active',
        },
      ],
      filter: function(type, predicate) {
        if (type === 'services') {
          return this.services.filter(predicate);
        }
        return [];
      },
    };

    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache,
    });

    const candidates = executor.getPartitionServiceCandidates('p1', true, true);

    t.equal(
      candidates[0]?.address,
      'fresh-node/partition/p1',
      'read routing must use services table leader, not NodeService hint',
    );
  } finally {
    NodeService.getInstance = originalGetInstance;
  }
  t.end();
});

test('QueryExecutor - follows leader redirect response', async (t) => {
  mockPartitionData.set('p1', [{id: 1, name: 'Alice'}]);

  // Mock router that returns redirect on first call, success on second
  let callCount = 0;
  const redirectRouter = {
    deliver: async function(address, message) {
      callCount++;
      if (message.type === 'QUERY') {
        // First call to follower returns redirect
        if (address === 'follower-node/partition/p1') {
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            redirect: 'LEADER_REDIRECT',
            leaderAddress: 'leader-node/partition/p1',
            partitionId: 'p1',
          });
        }
        // Second call to leader succeeds
        if (address === 'leader-node/partition/p1') {
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: true,
            rows: mockPartitionData.get('p1') || [],
            changes: 1,
          });
        }
      }
      return buildDeliveryEnvelope({acknowledged: true}, {success: true, changes: 1});
    },
  };

  // Cache returns follower address first
  const systemCache = {
    services: [
      {
        service_id: 'p1-follower',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'follower-node',
        raft_role: 'follower',
        address: 'follower-node/partition/p1',
        status: 'active',
      },
    ],
    filter: function(type, predicate) {
      if (type === 'services') {
        return this.services.filter(predicate);
      }
      return [];
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: redirectRouter,
    systemCache,
  });

  const ast = parseSQL('SELECT * FROM users');
  const result = await executor.executeSelect(ast, ['p1']);

  t.equal(result.success, true, 'query should succeed after redirect');
  t.equal(result.rows.length, 1, 'should return data from leader');
  t.equal(callCount, 2, 'should make two calls (follower + leader)');

  mockPartitionData.clear();
});

test('QueryExecutor - handles redirect when leader also fails', async (t) => {
  // Mock router where both follower and leader fail
  const failingRouter = {
    deliver: async function(address, message) {
      if (message.type === 'QUERY') {
        if (address === 'follower-node/partition/p1') {
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            redirect: 'LEADER_REDIRECT',
            leaderAddress: 'leader-node/partition/p1',
            partitionId: 'p1',
          });
        }
        // Leader also fails
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: false,
          error: 'Leader unavailable',
          partitionId: 'p1',
        });
      }
      return buildDeliveryEnvelope({acknowledged: true}, {success: true});
    },
  };

  const systemCache = {
    services: [
      {
        service_id: 'p1-follower',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'follower-node',
        raft_role: 'follower',
        address: 'follower-node/partition/p1',
        status: 'active',
      },
    ],
    filter: function(type, predicate) {
      if (type === 'services') {
        return this.services.filter(predicate);
      }
      return [];
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: failingRouter,
    systemCache,
  });

  const ast = parseSQL('SELECT * FROM users');
  const result = await executor.executeSelect(ast, ['p1']);

  t.equal(result.success, false, 'query fails closed when all replicas fail');
  t.equal(result.errorCode, 'DISTRIBUTED_PARTICIPANT_FAILURE');
  t.same(result.failedPartitions, ['p1']);
});

// --- RETURNING clause reconstruction tests (Requirements: 3.2, 3.3) ---

test('QueryExecutor - preserves qualified logical table names as SQLite identifiers',
  async (t) => {
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache: createMockSystemCache(['p1']),
    });

    t.match(
      executor.buildSelectSQL(parseSQL(
        'SELECT key FROM "global.request_binding_audit"',
      )),
      /FROM "global\.request_binding_audit"$/u,
    );
    t.match(
      executor.buildInsertSQL(parseSQL(
        'INSERT INTO "global.request_binding_audit" ' +
          '(key, value) VALUES (1, 42)',
      )),
      /^INSERT INTO "global\.request_binding_audit"/u,
    );
    t.match(
      executor.buildUpdateSQL(parseSQL(
        'UPDATE "global.request_binding_audit" SET value = 43 WHERE key = 1',
      )),
      /^UPDATE "global\.request_binding_audit"/u,
    );
    t.match(
      executor.buildDeleteSQL(parseSQL(
        'DELETE FROM "global.request_binding_audit" WHERE key = 1',
      )),
      /^DELETE FROM "global\.request_binding_audit"/u,
    );
  });

test('QueryExecutor - buildInsertSQL appends RETURNING *', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL(
    'INSERT INTO users (id, name) VALUES (\'a\', \'Alice\') RETURNING *',
  );
  const sql = executor.buildInsertSQL(ast);

  t.match(sql, /RETURNING \*$/);
});

test('QueryExecutor - buildInsertSQL appends RETURNING columns', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL(
    'INSERT INTO users (id, name) VALUES (\'a\', \'Alice\') RETURNING id, name',
  );
  const sql = executor.buildInsertSQL(ast);

  t.match(sql, /RETURNING id, name$/);
});

test('QueryExecutor - buildInsertSQL omits RETURNING when absent', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL(
    'INSERT INTO users (id, name) VALUES (\'a\', \'Alice\')',
  );
  const sql = executor.buildInsertSQL(ast);

  t.notMatch(sql, /RETURNING/);
});

test('QueryExecutor - buildUpdateSQL appends RETURNING *', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL(
    'UPDATE users SET name = \'Bob\' WHERE id = \'a\' RETURNING *',
  );
  const sql = executor.buildUpdateSQL(ast);

  t.match(sql, /RETURNING \*$/);
});

test('QueryExecutor - buildUpdateSQL appends RETURNING columns', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL(
    'UPDATE users SET name = \'Bob\' WHERE id = \'a\' RETURNING id, name',
  );
  const sql = executor.buildUpdateSQL(ast);

  t.match(sql, /RETURNING id, name$/);
});

test('QueryExecutor - buildUpdateSQL omits RETURNING when absent', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL(
    'UPDATE users SET name = \'Bob\' WHERE id = \'a\'',
  );
  const sql = executor.buildUpdateSQL(ast);

  t.notMatch(sql, /RETURNING/);
});

test('QueryExecutor - buildDeleteSQL appends RETURNING *', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL(
    'DELETE FROM users WHERE id = \'a\' RETURNING *',
  );
  const sql = executor.buildDeleteSQL(ast);

  t.match(sql, /RETURNING \*$/);
});

test('QueryExecutor - buildDeleteSQL appends RETURNING columns', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL(
    'DELETE FROM users WHERE id = \'a\' RETURNING id, name',
  );
  const sql = executor.buildDeleteSQL(ast);

  t.match(sql, /RETURNING id, name$/);
});

test('QueryExecutor - buildDeleteSQL omits RETURNING when absent', async (t) => {
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: createMockMessageRouter(),
    systemCache: createMockSystemCache(['p1']),
  });
  const ast = parseSQL('DELETE FROM users WHERE id = \'a\'');
  const sql = executor.buildDeleteSQL(ast);

  t.notMatch(sql, /RETURNING/);
});

// --- Derived table FROM clause tests (Requirements: 12.2) ---

test('QueryExecutor - buildSelectSQL emits derived table in FROM',
  async (t) => {
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache: createMockSystemCache(['p1']),
    });
    const ast = {
      type: 'SELECT',
      columns: [{type: 'star', value: '*'}],
      from: {
        type: 'table',
        name: null,
        alias: 't',
        subquery: {
          type: 'SELECT',
          columns: [{type: 'column', expression: {type: 'column_ref', table: null, column: 'id'}, alias: null}],
          from: {type: 'table', name: 'users', alias: null},
          joins: [],
          where: null,
          groupBy: null,
          having: null,
          orderBy: null,
          limit: null,
        },
      },
      joins: [],
      where: null,
      groupBy: null,
      having: null,
      orderBy: null,
      limit: null,
    };
    const sql = executor.buildSelectSQL(ast);

    t.match(sql, /FROM \(SELECT id FROM users\) AS t/);
  });

test('QueryExecutor - buildSelectSQL emits derived table in JOIN',
  async (t) => {
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache: createMockSystemCache(['p1']),
    });
    const ast = {
      type: 'SELECT',
      columns: [{type: 'star', value: '*'}],
      from: {type: 'table', name: 'orders', alias: null},
      joins: [{
        joinType: 'INNER',
        table: {
          type: 'table',
          name: null,
          alias: 'u',
          subquery: {
            type: 'SELECT',
            columns: [{type: 'column', expression: {type: 'column_ref', table: null, column: 'id'}, alias: null}],
            from: {type: 'table', name: 'users', alias: null},
            joins: [],
            where: null,
            groupBy: null,
            having: null,
            orderBy: null,
            limit: null,
          },
        },
        condition: {
          type: 'binary',
          operator: '=',
          left: {type: 'column_ref', table: 'orders', column: 'user_id'},
          right: {type: 'column_ref', table: 'u', column: 'id'},
        },
      }],
      where: null,
      groupBy: null,
      having: null,
      orderBy: null,
      limit: null,
    };
    const sql = executor.buildSelectSQL(ast);

    t.match(sql, /FROM orders/);
    t.match(sql, /INNER JOIN \(SELECT id FROM users\) AS u/);
  });

test('QueryExecutor - buildSelectSQL uses table name when no subquery',
  async (t) => {
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache: createMockSystemCache(['p1']),
    });
    const ast = parseSQL('SELECT * FROM users WHERE id = \'1\'');
    const sql = executor.buildSelectSQL(ast);

    t.match(sql, /FROM users/);
    t.notMatch(sql, /FROM \(/);
  });

// --- CAST expression reconstruction tests (Requirements: 6.4) ---

test('QueryExecutor - buildExpressionSQL emits CAST with affinity',
  async (t) => {
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache: createMockSystemCache([]),
    });
    const expr = {
      type: 'cast',
      expression: {type: 'column_ref', table: null, column: 'age'},
      targetType: 'TEXT',
      affinity: 'TEXT',
    };
    const sql = executor.buildExpressionSQL(expr);

    t.equal(sql, 'CAST(age AS TEXT)');
  });

test('QueryExecutor - buildExpressionSQL emits CAST with nested expression',
  async (t) => {
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache: createMockSystemCache([]),
    });
    const expr = {
      type: 'cast',
      expression: {type: 'literal', value: 42, sqlType: 'INTEGER'},
      targetType: 'REAL',
      affinity: 'REAL',
    };
    const sql = executor.buildExpressionSQL(expr);

    t.equal(sql, 'CAST(42 AS REAL)');
  });

// --- CASE expression reconstruction tests (Requirements: 11.3) ---

test('QueryExecutor - buildDeleteSQL renders ORDER BY and LIMIT in exact parameter order',
  async (t) => {
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      systemCache: createMockSystemCache(['p1']),
    });

    const retentionParams = ['SUCCEEDED', 'FAILED', 1000, 25];
    const retentionSql = executor.buildDeleteSQL(
      parseSQL(
        'DELETE FROM sql_write_operations WHERE status IN (?, ?) AND updated_at <= ? ' +
        'ORDER BY updated_at ASC, operation_id ASC LIMIT ?',
      ),
      retentionParams,
    );
    t.match(retentionSql, /ORDER BY updated_at ASC, operation_id ASC LIMIT \?$/);
    t.same(retentionParams, ['SUCCEEDED', 'FAILED', 1000, 25]);

    const offsetParams = ['x', 7, 10, 5];
    const offsetSql = executor.buildDeleteSQL(
      parseSQL('DELETE FROM users WHERE a = ? ORDER BY COALESCE(b, ?) DESC LIMIT ? OFFSET ?'),
      offsetParams,
    );
    t.match(offsetSql, /ORDER BY COALESCE\(b, \?\) DESC LIMIT \? OFFSET \?$/);
    t.same(offsetParams, ['x', 7, 10, 5]);

    const commaParams = [5, 10];
    const commaSql = executor.buildDeleteSQL(
      parseSQL('DELETE FROM users LIMIT ?, ?'),
      commaParams,
    );
    t.equal(commaSql, 'DELETE FROM users LIMIT ?, ?');
    t.same(commaParams, [5, 10]);

    t.equal(
      executor.buildDeleteSQL(parseSQL('DELETE FROM users LIMIT 10')),
      'DELETE FROM users LIMIT 10',
    );
  });

test('Bounded DELETE admission fails closed across engine and partition capture guards',
  async (t) => {
    const boundedAst = parseSQL(
      'DELETE FROM sql_write_operations WHERE status = ? ORDER BY updated_at ASC LIMIT ?',
    );
    const singlePlan = {partitionStatements: new Map([['sql_write_operations-p1', {}]])};
    const baseInput = {
      ast: boundedAst,
      tableName: TABLES.SQL_WRITE_OPERATIONS,
      partitionIds: ['sql_write_operations-p1'],
      writePlan: singlePlan,
      dualWriteMigration: null,
      hasGlobalIndexes: false,
    };
    t.equal(admitBoundedDeleteExecution(baseInput).state, STATEMENT_ADMISSION.ADMITTED);
    t.equal(
      admitBoundedDeleteExecution({
        ...baseInput,
        ast: parseSQL('DELETE FROM replica_operations WHERE operation_id = ?'),
        tableName: TABLES.REPLICA_OPERATIONS,
        partitionIds: ['p1', 'p2'],
      }).state,
      STATEMENT_ADMISSION.ADMITTED,
    );

    const refusalCases = [
      ['multi-partition', {partitionIds: ['p1', 'p2']}],
      ['mirror participant', {writePlan: {partitionStatements: new Map([['p1', {}], ['p2', {}]])}}],
      ['active global index', {hasGlobalIndexes: true}],
      ['dual-write migration', {dualWriteMigration: {migration_id: 'mig-1'}}],
      ['CDC-propagated table', {tableName: TABLES.REPLICA_OPERATIONS}],
    ];
    for (const [label, patch] of refusalCases) {
      const decision = admitBoundedDeleteExecution({...baseInput, ...patch});
      t.equal(decision.state, STATEMENT_ADMISSION.REFUSED, label);
      t.equal(decision.failure.errorCode, QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE, label);
      t.equal(decision.failure.sqlState, PG_ERROR_CODE.FEATURE_NOT_SUPPORTED, label);
    }

    const db = new Database(':memory:');
    t.teardown(() => db.close());
    db.exec(
      'CREATE TABLE sql_write_operations (operation_id TEXT PRIMARY KEY, status TEXT, updated_at INTEGER); ' +
      'CREATE TABLE replica_operations (operation_id TEXT PRIMARY KEY, status TEXT);',
    );
    const boundedDeleteSql =
      'DELETE FROM sql_write_operations WHERE status = ? ORDER BY updated_at ASC LIMIT ?';
    const okService = {db, tableName: TABLES.SQL_WRITE_OPERATIONS};
    const admitted = admitPartitionStatement(
      okService, boundedDeleteSql, ['FAILED', 5], PARTITION_STATEMENT_PATH.COMMITTED,
    );
    t.equal(admitted.admitted, true);
    t.equal(admitted.returningPrepared, null);

    const mirrorRefused = admitPartitionStatement(
      {...okService, splitReplication: {authorized: true}},
      boundedDeleteSql,
      ['FAILED', 5],
      PARTITION_STATEMENT_PATH.COMMITTED,
    );
    t.equal(mirrorRefused.admitted, false);
    t.equal(mirrorRefused.refusalLayer, PARTITION_STATEMENT_REFUSAL_LAYER.STATEMENT_KIND);

    const cdcRefused = admitPartitionStatement(
      {db, tableName: TABLES.REPLICA_OPERATIONS},
      'DELETE FROM replica_operations WHERE status = ? ORDER BY operation_id ASC LIMIT ?',
      ['FAILED', 5],
      PARTITION_STATEMENT_PATH.COMMITTED,
    );
    t.equal(cdcRefused.admitted, false);
    t.equal(cdcRefused.refusalLayer, PARTITION_STATEMENT_REFUSAL_LAYER.STATEMENT_KIND);

    const updateRefused = admitPartitionStatement(
      {...okService, cdcSubscribers: new Set([{}])},
      'UPDATE sql_write_operations SET status = ? ORDER BY updated_at ASC LIMIT ?',
      ['FAILED', 5],
      PARTITION_STATEMENT_PATH.COMMITTED,
    );
    t.equal(updateRefused.admitted, false);
    t.equal(updateRefused.refusalLayer, PARTITION_STATEMENT_REFUSAL_LAYER.STATEMENT_KIND);
  });

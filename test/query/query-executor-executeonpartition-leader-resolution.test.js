/**
 * Query Executor Tests
 * Tests for parallel query execution across partitions.
 * All queries route through message router using service addresses from system cache.
 * Requirements: 6.2, 6.4, 22.1, 22.6
 */

import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {
  createMockSystemCache,
} from './query-executor-test-support.js';
import {ERRORS} from '../../src/constants/index.js';
import {MIGRATION_PARTITION_OPERATION} from '../../src/migration/migration-constants.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
} from '../../src/control-plane/control-plane-readiness-service.js';
import {
  QUERY_RESPONSE_TYPE,
} from '../../src/query/query-constants.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
} from '../../src/partition/partition-membership-recovery-constants.js';
import {
} from '../../src/query/canonical-leader-routing.js';
import {
} from '../../src/partition/partition-service-constants.js';
import {
} from './routing-repair-test-helpers.js';

// Initialize configuration for tests
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {createCommittedServeEligibilityOwner} from '../control-plane/serve-eligibility-test-support.js';
import {serveAnswerFromMock} from '../control-plane/serve-eligibility-test-support.js';

// The partition-cache accessors every fixture below shares: partition rows by
// id, and service/partition rows by predicate.
const PARTITION_CACHE_ACCESSORS = Object.freeze({
  get(type, key) {
    if (type === 'partitions') {
      return this.partitions.find((partition) => partition.partition_id === key) || null;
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
});

const config = ConfigurationManager.getInstance();
config.initialize();

const QUERY_EXECUTOR_DELIVERY_PRIORITY_CRITICAL = 'critical';
const QUERY_EXECUTOR_ROUTER_TIMEOUT_MS = 4321;
const QUERY_EXECUTOR_DELIVERY_SOURCE =
  'control-plane:read:control_plane_publications';
const QUERY_EXECUTOR_REPLACE_PENDING_KEY =
  'control-plane:read:control_plane_publications:replace';
const QUERY_EXECUTOR_FANOUT_DELIVERY_SOURCE =
  'control-plane:write:replica_operations:replica-operation:op-1';
const QUERY_EXECUTOR_FANOUT_REPLACE_PENDING_KEY =
  'control-plane:write:replica_operations:replica-operation:op-1:replace';


// One steady-state user-table INSERT through a committed-eligible executor:
// the result and how many deliveries the write path dispatched.
async function executeSteadyStateWrite(systemCache) {
  let deliveries = 0;
  const messageRouter = {
    deliver: async () => {
      deliveries += 1;
      return buildDeliveryEnvelope({acknowledged: true}, {success: true, rows: []});
    },
  };
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    systemCache,
  });
  executor.queryTimeoutMs = 5;
  executor.leaderRetryDelayMs = 1;
  const result = await executor.executeOnPartition(
    'p1',
    'INSERT INTO users (id) VALUES (\'1\')',
    [],
    false,
    false,
    false,
  );
  return {result, deliveries};
}

// Removed with quest serve-eligibility-committed-epoch-read (attempt 1): the
// retained runtime grace for user-table serving and its system-table
// counterpart. User tables route on the committed-epoch serve answer; system
// tables route on leadership (witness:
// query-executor-serve-eligibility-routing.test.js).
test('QueryExecutor - executeOnPartition fails closed when the owner row ' +
  'exists but leader_node_id is blank',
async (t) => {
  const systemCache = {
    partitions: [
      {
        partition_id: 'p1',
        leader_node_id: null,
      },
    ],
    services: [
      {
        service_id: 'p1-stale-leader',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node2',
        raft_role: 'leader',
        address: 'node2/partition/p1',
        status: 'active',
      },
    ],
    ...PARTITION_CACHE_ACCESSORS,
  };
  const {result, deliveries} = await executeSteadyStateWrite(systemCache);
  t.equal(
    result.success,
    false,
    'steady-state writes must fail closed when the owner row exists but leader_node_id is blank',
  );
  t.equal(result.error, ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE);
  t.equal(
    deliveries,
    0,
    'steady-state writes must not dispatch through a service-role-derived leader witness',
  );
});

test('QueryExecutor - executeOnPartition fails closed on stale service ' +
  'leader hints when no owner row is available', async (t) => {
  const systemCache = {
    services: [
      {
        service_id: 'p1-stale-leader',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node2',
        raft_role: 'leader',
        address: 'node2/partition/p1',
        status: 'active',
      },
    ],
    get: function() {
      return null;
    },
    filter: function(type, predicate) {
      if (type === 'services') {
        return this.services.filter(predicate);
      }
      return [];
    },
  };
  const {result, deliveries} = await executeSteadyStateWrite(systemCache);

  t.equal(result.success, false);
  t.equal(result.error, ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE);
  t.equal(deliveries, 0, 'write path should not dispatch using stale service hints without an owner row');
});

test('QueryExecutor - executeOnPartition fails closed when canonical leader ' +
  'metadata is known but its service row is missing', async (t) => {
  const systemCache = {
    partitions: [
      {
        partition_id: 'p1',
        leader_node_id: 'node1',
      },
    ],
    services: [
      {
        service_id: 'p1-follower-visible',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node2',
        raft_role: 'follower',
        address: 'node2/partition/p1',
        status: 'active',
      },
      {
        service_id: 'p1-stale-peer-leader',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node3',
        raft_role: 'leader',
        address: 'node3/partition/p1',
        status: 'active',
      },
    ],
    ...PARTITION_CACHE_ACCESSORS,
  };
  const {result, deliveries} = await executeSteadyStateWrite(systemCache);

  t.equal(result.success, false);
  t.equal(result.error, ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE);
  t.equal(
    deliveries,
    0,
    'steady-state writes must not widen routing to non-canonical replicas',
  );
});

test('QueryExecutor - executeOnPartition widens recovery-owned system-table ' +
  'writes when the canonical leader service row is missing', async (t) => {
  const deliveries = [];
  const partitionId = 'sql_transactions-p1';
  const followerAddress = 'node2/partition/sql_transactions-p1-r2';
  const redirectedLeaderAddress = 'node3/partition/sql_transactions-p1-r3';
  const leaderRedirect = QUERY_RESPONSE_TYPE.LEADER_REDIRECT;
  const systemCache = {
    partitions: [
      {
        partition_id: partitionId,
        table_name: 'sql_transactions',
        leader_node_id: 'node1',
      },
    ],
    services: [
      {
        service_id: 'sql-transactions-p1-r2',
        service_type: 'partition',
        partition_id: partitionId,
        node_id: 'node2',
        raft_role: 'follower',
        address: followerAddress,
        status: 'active',
      },
      {
        service_id: 'sql-transactions-p1-r3',
        service_type: 'partition',
        partition_id: partitionId,
        node_id: 'node3',
        raft_role: 'leader',
        address: redirectedLeaderAddress,
        status: 'active',
      },
    ],
    ...PARTITION_CACHE_ACCESSORS,
  };
  const messageRouter = {
    deliver: async (address) => {
      deliveries.push(address);
      if (address === followerAddress) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: false,
          redirect: leaderRedirect,
          leaderAddress: redirectedLeaderAddress,
        });
      }
      if (address === redirectedLeaderAddress) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: true,
          rows: [],
          changes: 1,
        });
      }
      return buildDeliveryEnvelope({acknowledged: true}, {
        success: false,
        error: 'unexpected address',
      });
    },
  };

  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner({
      projectedDimensions: {controlPlaneRecoveryEligible: true, repairEligible: true},
    }),
    messageRouter,
    systemCache,
  });
  // A 5ms real-clock budget encodes "fast machine" as a correctness
  // assumption: the happy path is ~3ms of synchronous work, but a single
  // >=5ms involuntary preemption (kernel descheduling on a shared CI
  // runner) between budget creation and the first delivery exhausts the
  // absolute deadline and fails closed with zero deliveries - reproduced
  // at CI's ~50% rate by SIGSTOP-chopping the process (quest
  // query-widening-hosted-assertion-flake). Success-path tests get a
  // preemption-proof budget; the fail-closed tests keep 5ms because the
  // small budget IS their scenario.
  executor.queryTimeoutMs = 2000;
  executor.leaderRetryDelayMs = 1;

  const result = await executor.executeOnPartition(
    partitionId,
    'UPDATE sql_transactions SET status = ? WHERE transaction_id = ?',
    ['active', 'tx-1'],
    false,
    false,
    false,
    {
      routingReadinessDimension:
        CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
    },
  );

  t.equal(result.success, true);
  t.equal(
    deliveries.length > 0,
    true,
    'recovery-owned system-table writes should widen to live recovery candidates',
  );
  t.ok(
    deliveries.includes(followerAddress) ||
      deliveries.includes(redirectedLeaderAddress),
    'candidate widening should dispatch to a live replica instead of failing closed',
  );
});

test('QueryExecutor - executeOnPartition forwards router delivery overrides',
  async (t) => {
    const deliveries = [];
    const messageRouter = {
      deliver: async (address, message, options) => {
        deliveries.push({address, message, options});
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: true,
          rows: [],
          changes: 1,
        });
      },
    };

    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter,
      systemCache: createMockSystemCache(['p1']),
    });

    const result = await executor.executeOnPartition(
      'p1',
      'INSERT INTO users (id) VALUES (?)',
      [1],
      false,
      false,
      false,
      {
        deliveryPriority: QUERY_EXECUTOR_DELIVERY_PRIORITY_CRITICAL,
        deliverySource: QUERY_EXECUTOR_DELIVERY_SOURCE,
        replacePendingKey: QUERY_EXECUTOR_REPLACE_PENDING_KEY,
        timeoutMs: QUERY_EXECUTOR_ROUTER_TIMEOUT_MS,
      },
    );

    t.equal(result.success, true, 'partition execution should still succeed');
    t.equal(deliveries.length, 1, 'partition execution should dispatch once');
    t.equal(
      deliveries[0]?.options?.deliveryPriority,
      QUERY_EXECUTOR_DELIVERY_PRIORITY_CRITICAL,
      'partition execution should preserve delivery priority overrides',
    );
    t.ok(
      deliveries[0]?.options?.timeoutMs > 0 &&
        deliveries[0].options.timeoutMs <= QUERY_EXECUTOR_ROUTER_TIMEOUT_MS,
      'partition execution should preserve a bounded per-call timeout budget',
    );
    t.equal(
      deliveries[0]?.options?.deliverySource,
      QUERY_EXECUTOR_DELIVERY_SOURCE,
      'partition execution should preserve explicit delivery-source overrides',
    );
    t.equal(
      deliveries[0]?.options?.replacePendingKey,
      QUERY_EXECUTOR_REPLACE_PENDING_KEY,
      'partition execution should preserve explicit replacement keys',
    );
  });

test('QueryExecutor - executeOnPartitions forwards router delivery source',
  async (t) => {
    const deliveries = [];
    const messageRouter = {
      deliver: async (address, message, options) => {
        deliveries.push({address, message, options});
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: true,
          rows: [],
          changes: 1,
        });
      },
    };

    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter,
      systemCache: createMockSystemCache(['p1', 'p2']),
    });

    const results = await executor.executeOnPartitions(
      ['p1', 'p2'],
      'UPDATE replica_operations SET status = ? WHERE operation_id = ?',
      ['active', 'op-1'],
      Date.now(),
      false,
      false,
      false,
      {
        deliveryPriority: QUERY_EXECUTOR_DELIVERY_PRIORITY_CRITICAL,
        deliverySource: QUERY_EXECUTOR_FANOUT_DELIVERY_SOURCE,
        replacePendingKey: QUERY_EXECUTOR_FANOUT_REPLACE_PENDING_KEY,
        timeoutMs: QUERY_EXECUTOR_ROUTER_TIMEOUT_MS,
      },
    );

    t.equal(results.length, 2, 'fanout execution should return both results');
    t.equal(deliveries.length, 2, 'fanout execution should dispatch both partitions');
    t.equal(
      deliveries[0]?.options?.deliverySource,
      QUERY_EXECUTOR_FANOUT_DELIVERY_SOURCE,
      'fanout execution should preserve explicit delivery-source overrides',
    );
    t.equal(
      deliveries[1]?.options?.deliverySource,
      QUERY_EXECUTOR_FANOUT_DELIVERY_SOURCE,
      'fanout execution should preserve delivery source for every partition',
    );
    t.equal(
      deliveries[0]?.options?.replacePendingKey,
      QUERY_EXECUTOR_FANOUT_REPLACE_PENDING_KEY,
      'fanout execution should preserve replacement keys for every partition',
    );
    t.equal(
      deliveries[1]?.options?.replacePendingKey,
      QUERY_EXECUTOR_FANOUT_REPLACE_PENDING_KEY,
      'fanout execution should preserve replacement keys across fanout',
    );
  });

test('QueryExecutor - executeOnPartition dispatches writes during the fresh ' +
  'bootstrap leader window only when bootstrapTopologySnapshotOwner grants it',
async (t) => {
  let deliveries = 0;
  let lastAddress = null;
  const partitionRow = {
    partition_id: 'p1',
    leader_node_id: null,
    created_at: 100,
    updated_at: 100,
  };
  const systemCache = {
    partitions: [partitionRow],
    services: [
      {
        service_id: 'p1-r1',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node1',
        raft_role: 'follower',
        address: 'node1/partition/p1-r1',
        status: 'active',
      },
      {
        service_id: 'p1-r2',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node2',
        raft_role: 'leader',
        address: 'node2/partition/p1-r2',
        status: 'active',
      },
      {
        service_id: 'p1-r3',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node3',
        raft_role: 'follower',
        address: 'node3/partition/p1-r3',
        status: 'active',
      },
    ],
    ...PARTITION_CACHE_ACCESSORS,
  };
  const messageRouter = {
    deliver: async (address) => {
      deliveries += 1;
      lastAddress = address;
      return buildDeliveryEnvelope({acknowledged: true}, {success: true, rows: []});
    },
  };

  // Without bootstrapTopologySnapshotOwner wired, no caller-side fallback
  // selects a bootstrap leader.
  const unwired = await executeSteadyStateWrite(systemCache);
  t.equal(unwired.result.success, false);
  t.equal(unwired.result.error, ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE);
  t.equal(
    unwired.deliveries,
    0,
    'without bootstrapTopologySnapshotOwner, fresh bootstrap window fails closed',
  );

  // With bootstrapTopologySnapshotOwner wired, selection delegates solely to it.
  const ownerCalls = [];
  const bootstrapTopologySnapshotOwner = {
    isBootstrapRoutingGraceWindow(partition) {
      return partition?.partition_id === 'p1';
    },
    isFreshPartitionBootstrapWindow(partition) {
      return partition?.partition_id === 'p1';
    },
    getFreshBootstrapLeaderServices(partitionId, services) {
      ownerCalls.push(partitionId);
      return services.filter((service) => service.raft_role === 'leader');
    },
  };
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    bootstrapTopologySnapshotOwner,
    messageRouter,
    systemCache,
  });
  // Preemption-proof budget; see the note on the widening test above.
  executor.queryTimeoutMs = 2000;
  executor.leaderRetryDelayMs = 1;

  const result = await executor.executeOnPartition(
    'p1',
    'INSERT INTO users (id) VALUES (\'1\')',
    [],
    false,
    false,
    false,
  );

  t.equal(result.success, true);
  t.equal(lastAddress, 'node2/partition/p1-r2');
  t.equal(deliveries, 1, 'write path should dispatch through the owner-selected bootstrap leader');
  t.same(ownerCalls, ['p1']);
  t.equal(executor.isFreshPartitionBootstrapWindow(partitionRow), true);
  t.equal(executor.isBootstrapRoutingGraceWindow(partitionRow), true);
});

test('QueryExecutor - executeOnPartition fails closed during the fresh ' +
  'bootstrap leader window when only followers are visible', async (t) => {
  const systemCache = {
    partitions: [
      {
        partition_id: 'p1',
        leader_node_id: null,
        created_at: 100,
        updated_at: 100,
      },
    ],
    services: [
      {
        service_id: 'p1-r1',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node1',
        raft_role: 'follower',
        address: 'node1/partition/p1-r1',
        status: 'active',
      },
      {
        service_id: 'p1-r2',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node2',
        raft_role: 'follower',
        address: 'node2/partition/p1-r2',
        status: 'active',
      },
      {
        service_id: 'p1-r3',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'node3',
        raft_role: 'follower',
        address: 'node3/partition/p1-r3',
        status: 'active',
      },
    ],
    ...PARTITION_CACHE_ACCESSORS,
  };
  const {result, deliveries} = await executeSteadyStateWrite(systemCache);

  t.equal(result.success, false);
  t.equal(result.error, ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE);
  t.equal(deliveries, 0, 'write path should not widen to follower-only services');
});

test('QueryExecutor - executeOnPartition forwards migration operation metadata',
  async (t) => {
    const systemCache = createMockSystemCache(['p1']);
    let capturedMessage = null;
    const messageRouter = {
      deliver: async (_address, message) => {
        capturedMessage = message;
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: true,
          rows: [],
          changes: 1,
        });
      },
    };

    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter,
      systemCache,
    });

    const result = await executor.executeOnPartition(
      'p1',
      'ALTER TABLE users ADD COLUMN age INTEGER DEFAULT 10',
      [],
      false,
      true,
      false,
      {
        migrationOperation: MIGRATION_PARTITION_OPERATION.ALTER_TABLE,
        migrationId: 'migration-1',
      },
    );

    t.equal(result.success, true);
    t.equal(capturedMessage.migrationOperation, MIGRATION_PARTITION_OPERATION.ALTER_TABLE);
    t.equal(capturedMessage.migrationId, 'migration-1');
  });

test('QueryExecutor - executeOnPartition delivers a migration step\'s own ' +
  'entryId unchanged and mints none', async (t) => {
  const systemCache = createMockSystemCache(['p1']);
  const messages = [];
  const messageRouter = {
    deliver: async (_address, message) => {
      messages.push(message);
      return buildDeliveryEnvelope({acknowledged: true}, {success: true, rows: [], changes: 0});
    },
  };
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    systemCache,
  });
  const alter = 'ALTER TABLE users ADD COLUMN age INTEGER';
  const migrationStepEntryId = 'schema-migration:migration-1:p1:alter';
  const stepOptions = {
    migrationOperation: MIGRATION_PARTITION_OPERATION.ALTER_TABLE,
    migrationId: 'migration-1',
    entryId: migrationStepEntryId,
  };
  await executor.executeOnPartition('p1', alter, [], false, true, false, stepOptions);
  await executor.executeOnPartition('p1', alter, [], false, true, false, stepOptions);
  t.same(messages.map((message) => message.entryId),
    [migrationStepEntryId, migrationStepEntryId],
    'two deliveries of the step carry the step\'s id, not a minted one');
  messages.length = 0;
  await executor.executeOnPartition('p1', alter, [], false, true, false,
    {migrationOperation: MIGRATION_PARTITION_OPERATION.ALTER_TABLE,
      migrationId: 'migration-1'});
  t.match(messages[0].entryId, /^\S+$/u, 'a caller without an id still gets one minted');
  t.not(messages[0].entryId, migrationStepEntryId, 'and it is not the step\'s');
  t.end();
});

test('QueryExecutor - executeOnPartition forwards sessionId through leader redirects',
  async (t) => {
    const capturedMessages = [];
    const messageRouter = {
      async deliver(address, message) {
        capturedMessages.push({address, message});
        if (address === 'follower-node/partition/p1') {
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            redirect: 'LEADER_REDIRECT',
            leaderAddress: 'leader-node/partition/p1',
            partitionId: 'p1',
          });
        }
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: true,
          rows: [],
          changes: 1,
        });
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
      filter(type, predicate) {
        if (type === 'services') {
          return this.services.filter(predicate);
        }
        return [];
      },
    };
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter,
      systemCache,
    });

    const result = await executor.executeOnPartition(
      'p1',
      'SELECT * FROM users',
      [],
      true,
      false,
      false,
      {sessionId: 'tx-forward-1'},
    );

    t.equal(result.success, true, 'redirected query should succeed');
    t.equal(capturedMessages.length, 2, 'should issue follower and leader requests');
    t.equal(
      capturedMessages[0]?.message?.sessionId,
      'tx-forward-1',
      'direct write should forward the session id',
    );
    t.equal(
      capturedMessages[1]?.message?.sessionId,
      'tx-forward-1',
      'redirected write should preserve the session id',
    );
  });

// A canonical leader whose service row is missing from the cache: the write
// path re-fetches the partition's rows once through the routing-metadata
// overlay (row maintenance, which makes the row visible), never through the
// projection-readiness evaluator, and delivers to the repaired leader.
async function runCanonicalLeaderGapRepair(t, cachedServices, messages) {
  const deliveries = [];
  const readinessCalls = [];
  const overlayRefreshes = [];
  const systemCache = {
    partitions: [{partition_id: 'p1', leader_node_id: 'leader-node'}],
    services: cachedServices,
    ...PARTITION_CACHE_ACCESSORS,
  };
  const readinessService = {
    answerServeEligibility(id) {
      return serveAnswerFromMock(this, id);
    },
    getNodeReadinessSync() {
      return {dimensions: {serveEligible: true}};
    },
    async getNodeReadiness(nodeId, options) {
      readinessCalls.push({nodeId, options});
      return {dimensions: {serveEligible: true}};
    },
  };
  const routingMetadataOverlay = {
    async refreshPartitionRouting(partitionId) {
      overlayRefreshes.push(partitionId);
      systemCache.services.push({
        service_id: 'p1-leader',
        service_type: 'partition',
        partition_id: 'p1',
        node_id: 'leader-node',
        raft_role: 'leader',
        address: 'leader-node/partition/p1',
        status: 'active',
      });
      return true;
    },
  };
  const messageRouter = {
    async deliver(address) {
      deliveries.push(address);
      return buildDeliveryEnvelope({acknowledged: true}, {
        success: true,
        rows: [],
        changes: 1,
      });
    },
  };
  const executor = new QueryExecutor({
    messageRouter,
    systemCache,
    controlPlaneReadinessService: readinessService,
    routingMetadataOverlay,
    nodeId: 'local-node',
  });

  const result = await executor.executeOnPartition(
    'p1',
    'UPDATE users SET name = ?',
    ['Ada'],
    false,
  );

  t.equal(result.success, true);
  t.same(overlayRefreshes, ['p1'], messages.refresh);
  t.same(readinessCalls, [],
    'the serve path never runs the projection-readiness evaluator');
  t.same(deliveries, ['leader-node/partition/p1'], messages.delivery);
}

test('QueryExecutor - executeOnPartition repairs the canonical leader service ' +
  'gap before using follower fallback', async (t) => {
  await runCanonicalLeaderGapRepair(t, [{
    service_id: 'p1-follower',
    service_type: 'partition',
    partition_id: 'p1',
    node_id: 'follower-node',
    raft_role: 'follower',
    address: 'follower-node/partition/p1',
    status: 'active',
  }], {
    refresh: 'write routing should re-fetch the partition rows once for the missing canonical leader row',
    delivery: 'the repaired canonical leader should be used once the service row becomes visible',
  });
});

test('QueryExecutor - executeOnPartition repairs a zero-row canonical leader ' +
  'gap before failing the write closed', async (t) => {
  await runCanonicalLeaderGapRepair(t, [], {
    refresh: 'write routing should re-fetch the partition rows once when the canonical leader is known but no service rows are cached',
    delivery: 'the repaired canonical leader should be used once the zero-row gap is repaired',
  });
});

for (const [label, refusalDelivery] of [
  ['unredirected owner_fact_not_leader', () => buildDeliveryEnvelope({acknowledged: true}, {
    success: false,
    error: OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
    failureCode: OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
  })],
  ['RETIRED_MEMBER_FENCED', () => buildDeliveryEnvelope({acknowledged: true}, {
    success: false,
    error: PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED,
    failureCode: PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED,
  })],
  ['NO_HANDLER', () => buildDeliveryEnvelope({acknowledged: false, noHandler: true})],
]) {
  test(`QueryExecutor - requireCanonicalLeader read refreshes stale published leader once on ${label} without widening`,
    async (t) => {
      const partitionId = 'services-p1';
      let publishedLeader = 'node-old';
      const systemCache = {
        partitions: [{partition_id: partitionId, table_name: 'services', leader_node_id: 'node-old'}],
        services: [
          {
            service_id: `${partitionId}-r1`, service_type: 'partition', partition_id: partitionId,
            node_id: 'node-old', raft_role: 'leader', address: `node-old/partition/${partitionId}-r1`,
            status: 'active',
          },
          {
            service_id: `${partitionId}-r2`, service_type: 'partition', partition_id: partitionId,
            node_id: 'node-new', raft_role: 'follower', address: `node-new/partition/${partitionId}-r2`,
            status: 'active',
          },
          {
            service_id: `${partitionId}-r3`, service_type: 'partition', partition_id: partitionId,
            node_id: 'node-other', raft_role: 'follower', address: `node-other/partition/${partitionId}-r3`,
            status: 'active',
          },
        ],
        ...PARTITION_CACHE_ACCESSORS,
      };
      const overlayRefreshes = [];
      const routingMetadataOverlay = {
        getPartitionById: (id) => (id === partitionId ?
          {partition_id: partitionId, table_name: 'services', leader_node_id: publishedLeader} : null),
        getServicesForPartition: () => [],
        async refreshPartitionRouting(id, options = {}) {
          overlayRefreshes.push({
            id,
            requireAuthoritativeOwnerRpc: options.requireAuthoritativeOwnerRpc,
          });
          publishedLeader = 'node-new';
          return true;
        },
      };
      const delivered = [];
      const executor = new QueryExecutor({
        nodeId: 'node-reader',
        controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
        systemCache,
        routingMetadataOverlay,
        messageRouter: {
          async deliver(address) {
            delivered.push(address);
            if (address.startsWith('node-old/')) return refusalDelivery();
            return buildDeliveryEnvelope({acknowledged: true}, {
              success: true,
              rows: [{service_id: 'ok'}],
              rowSetComplete: true,
            });
          },
        },
      });
      executor.leaderRetryDelayMs = 1;
      const result = await executor.executeOnPartition(
        partitionId, 'SELECT * FROM services', [], true, true, false,
        {requireLeader: true, readAuthority: {leaderMode: 'required'}},
      );
      t.equal(result.success, true, 'read succeeds after authoritative partitions refresh');
      t.same(overlayRefreshes, [{id: partitionId, requireAuthoritativeOwnerRpc: true}],
        'refreshed partitions row once via OWNER_RPC_REQUIRED');
      t.same(delivered, [
        `node-old/partition/${partitionId}-r1`,
        `node-new/partition/${partitionId}-r2`,
      ], 'only stale published leader then newly published leader were contacted (no non-published follower)');
    });
}

test('QueryExecutor - requireCanonicalLeader read preserves S0 Q1 when refresh confirms leader unchanged',
  async (t) => {
    const partitionId = 'services-p1';
    const systemCache = {
      partitions: [{partition_id: partitionId, table_name: 'services', leader_node_id: 'node-old'}],
      services: [
        {
          service_id: `${partitionId}-r1`, service_type: 'partition', partition_id: partitionId,
          node_id: 'node-old', raft_role: 'leader', address: `node-old/partition/${partitionId}-r1`,
          status: 'active',
        },
        {
          service_id: `${partitionId}-r2`, service_type: 'partition', partition_id: partitionId,
          node_id: 'node-other', raft_role: 'follower', address: `node-other/partition/${partitionId}-r2`,
          status: 'active',
        },
      ],
      ...PARTITION_CACHE_ACCESSORS,
    };
    const delivered = [];
    let refreshCount = 0;
    const executor = new QueryExecutor({
      nodeId: 'node-reader',
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      systemCache,
      routingMetadataOverlay: {
        getPartitionById: () => null,
        getServicesForPartition: () => [],
        async refreshPartitionRouting() {
          refreshCount += 1;
          return true;
        },
      },
      messageRouter: {
        async deliver(address) {
          delivered.push(address);
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            error: OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
            failureCode: OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
          });
        },
      },
    });
    executor.readRetryAttempts = 2;
    executor.leaderRetryDelayMs = 1;
    const result = await executor.executeOnPartition(
      partitionId, 'SELECT * FROM services', [], true, true, false,
      {requireLeader: true, readAuthority: {leaderMode: 'required'}},
    );
    t.equal(result.success, false, 'fails closed when published leader has not changed');
    t.equal(refreshCount, 1, 'authoritative refresh runs at most once per invocation');
    t.ok(delivered.every((addr) => addr.startsWith('node-old/')),
      'S0 Q1 preserved: non-published follower is never asked');
  });

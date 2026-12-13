import {test} from '../../src/test-helpers/tap.js';
import {
  buildDurableRejoinPartitionRestorePlans,
} from '../../src/bootstrap/shared/durable-rejoin-partition-restore-planner.js';
import {
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';

function createCache(rowsByTable) {
  return {
    getAll(tableName) {
      return rowsByTable.get(tableName) || [];
    },
    get(tableName, key) {
      const rows = rowsByTable.get(tableName) || [];
      return rows.find((row) =>
        row.partition_id === key ||
        row.table_id === key ||
        row.service_id === key,
      ) || null;
    },
  };
}

test('buildDurableRejoinPartitionRestorePlans derives canonical local restore plans',
  async (t) => {
    const schemaDefinition = {
      tableName: 'nodes',
      columns: [{name: 'node_id', type: 'TEXT', primaryKey: true}],
    };
    const rowsByTable = new Map([
      [TABLES.TABLES, [{
        table_id: 'nodes',
        table_name: 'nodes',
        schema_definition: JSON.stringify(schemaDefinition),
      }]],
      [TABLES.PARTITIONS, [{
        partition_id: 'nodes-p1',
        table_id: 'nodes',
        table_name: 'nodes',
        partition_key_start: null,
        partition_key_end: null,
        leader_node_id: 'durable-node',
      }]],
      [TABLES.SERVICES, [{
        service_id: 'nodes-p1-r1',
        replica_id: 'nodes-p1-r1',
        service_type: SERVICE_TYPE.PARTITION,
        node_id: 'durable-node',
        partition_id: 'nodes-p1',
        status: 'active',
        address: 'durable-node/partition/nodes-p1-r1',
      }, {
        service_id: 'nodes-p1-r2',
        replica_id: 'nodes-p1-r2',
        service_type: SERVICE_TYPE.PARTITION,
        node_id: 'peer-node-2',
        partition_id: 'nodes-p1',
        status: 'active',
        address: 'peer-node-2/partition/nodes-p1-r2',
      }, {
        service_id: 'nodes-p1-r3',
        replica_id: 'nodes-p1-r3',
        service_type: SERVICE_TYPE.PARTITION,
        node_id: 'peer-node-3',
        partition_id: 'nodes-p1',
        status: 'active',
        address: 'peer-node-3/partition/nodes-p1-r3',
      }, {
        service_id: 'nodes-p1-r4',
        replica_id: 'nodes-p1-r4',
        service_type: SERVICE_TYPE.PARTITION,
        node_id: 'other-node',
        partition_id: 'nodes-p1',
        status: 'active',
        address: 'other-node/partition/nodes-p1-r4',
      }]],
    ]);

    const restorePlans = buildDurableRejoinPartitionRestorePlans({
      systemTableCache: createCache(rowsByTable),
      nodeId: 'durable-node',
      dataDir: '/tmp/durable-rejoin-data',
    });

    t.equal(restorePlans.length, 1,
      'only local durable partition replicas should be restored');
    t.same(
      restorePlans[0].replicaIds,
      ['nodes-p1-r1', 'nodes-p1-r2', 'nodes-p1-r3', 'nodes-p1-r4'],
      'restore plan should preserve the canonical durable peer set',
    );
    t.same(
      restorePlans[0].peerAddresses,
      [
        'durable-node/partition/nodes-p1-r1',
        'peer-node-2/partition/nodes-p1-r2',
        'peer-node-3/partition/nodes-p1-r3',
        'other-node/partition/nodes-p1-r4',
      ],
      'restore plan should preserve canonical peer addresses',
    );
    t.equal(
      restorePlans[0].leaderAddress,
      'durable-node/partition/nodes-p1-r1',
      'restore plan should preserve the canonical leader address',
    );
    t.match(
      restorePlans[0].dbPath,
      /\/tmp\/durable-rejoin-data\/partitions\/nodes-p1\/nodes-p1-r1\.db$/,
      'restore plan should point at the durable local partition database path',
    );
  });

test('buildDurableRejoinPartitionRestorePlans fails closed PER PARTITION when metadata is missing',
  async (t) => {
    // CL-024: incomplete metadata must skip that partition's restore (the
    // replica is re-established by post-join repair), never throw out of the
    // planner — the throw aborted the whole rejoin and exited the node.
    const rowsByTable = new Map([
      [TABLES.TABLES, []],
      [TABLES.PARTITIONS, []],
      [TABLES.SERVICES, [{
        service_id: 'nodes-p1-r1',
        replica_id: 'nodes-p1-r1',
        service_type: SERVICE_TYPE.PARTITION,
        node_id: 'durable-node',
        partition_id: 'nodes-p1',
        status: 'active',
      }]],
    ]);

    const warns = [];
    const restorePlans = buildDurableRejoinPartitionRestorePlans({
      systemTableCache: createCache(rowsByTable),
      nodeId: 'durable-node',
      dataDir: '/tmp/durable-rejoin-data',
      logger: {warn: (msg, fields) => warns.push({msg, fields})},
    });

    t.same(restorePlans, [],
      'a partition with missing metadata must not be restored');
    t.equal(warns.length, 1, 'the skip must be logged');
    t.match(
      warns[0].fields.error,
      /Missing partition metadata for durable rejoin replica nodes-p1-r1/,
      'the skip log must carry the metadata gap',
    );
  });

test('buildDurableRejoinPartitionRestorePlans skips a schema-less partition ' +
  'and still restores the healthy one', async (t) => {
  // CL-024 exact case (stat-gate 085908Z-run2): a load-created table whose
  // TABLES row lacks schema_definition in the join cache at restore time
  // crashed the rejoining node with a non-retryable 'Missing schema
  // definition' abort. The healthy partition must restore; the schema-less
  // one must be skipped with a warn.
  const schemaDefinition = {
    tableName: 'nodes',
    columns: [{name: 'node_id', type: 'TEXT', primaryKey: true}],
  };
  const rowsByTable = new Map([
    [TABLES.TABLES, [{
      table_id: 'nodes',
      table_name: 'nodes',
      schema_definition: JSON.stringify(schemaDefinition),
    }, {
      table_id: 'tbl-dynamic',
      table_name: 'benchmark_events',
      schema_definition: null,
    }]],
    [TABLES.PARTITIONS, [{
      partition_id: 'nodes-p1',
      table_id: 'nodes',
      table_name: 'nodes',
      partition_key_start: null,
      partition_key_end: null,
      leader_node_id: 'durable-node',
    }, {
      partition_id: 'tbl-dynamic-p1',
      table_id: 'tbl-dynamic',
      table_name: 'benchmark_events',
      partition_key_start: null,
      partition_key_end: null,
      leader_node_id: 'durable-node',
    }]],
    [TABLES.SERVICES, [{
      service_id: 'nodes-p1-r1',
      replica_id: 'nodes-p1-r1',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'durable-node',
      partition_id: 'nodes-p1',
      status: 'active',
      address: 'durable-node/partition/nodes-p1-r1',
    }, {
      service_id: 'tbl-dynamic-p1-r1',
      replica_id: 'tbl-dynamic-p1-r1',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'durable-node',
      partition_id: 'tbl-dynamic-p1',
      status: 'active',
      address: 'durable-node/partition/tbl-dynamic-p1-r1',
    }]],
  ]);

  const warns = [];
  const restorePlans = buildDurableRejoinPartitionRestorePlans({
    systemTableCache: createCache(rowsByTable),
    nodeId: 'durable-node',
    dataDir: '/tmp/durable-rejoin-data',
    logger: {warn: (msg, fields) => warns.push({msg, fields})},
  });

  t.equal(restorePlans.length, 1,
    'the healthy partition must still be restored');
  t.equal(restorePlans[0].partitionId, 'nodes-p1',
    'the restored plan is the partition with a known schema');
  t.equal(warns.length, 1, 'exactly one skip must be logged');
  t.equal(warns[0].fields.partitionId, 'tbl-dynamic-p1',
    'the skip names the schema-less partition');
  t.match(
    warns[0].fields.error,
    /Missing schema definition for durable rejoin partition tbl-dynamic-p1/,
    'the skip log carries the schema gap',
  );
});

test('buildDurableRejoinPartitionRestorePlans skips over-target local restore ' +
  'without an active replica-operation owner', async (t) => {
  const schemaDefinition = {
    tableName: 'control_plane_publications',
    columns: [{name: 'publication_id', type: 'TEXT', primaryKey: true}],
  };
  const rowsByTable = new Map([
    [TABLES.TABLES, [{
      table_id: 'control_plane_publications',
      table_name: 'control_plane_publications',
      schema_definition: JSON.stringify(schemaDefinition),
    }]],
    [TABLES.PARTITIONS, [{
      partition_id: 'control_plane_publications-p1',
      table_id: 'control_plane_publications',
      table_name: 'control_plane_publications',
      partition_key_start: null,
      partition_key_end: null,
      leader_node_id: 'seed-node',
      replica_count: 3,
    }]],
    [TABLES.SERVICES, [{
      service_id: 'control_plane_publications-p1-r1',
      replica_id: 'control_plane_publications-p1-r1',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'seed-node',
      partition_id: 'control_plane_publications-p1',
      status: 'active',
      address: 'seed-node/partition/control_plane_publications-p1-r1',
    }, {
      service_id: 'control_plane_publications-p1-r2',
      replica_id: 'control_plane_publications-p1-r2',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'peer-node-2',
      partition_id: 'control_plane_publications-p1',
      status: 'active',
      address: 'peer-node-2/partition/control_plane_publications-p1-r2',
    }, {
      service_id: 'control_plane_publications-p1-r3',
      replica_id: 'control_plane_publications-p1-r3',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'peer-node-3',
      partition_id: 'control_plane_publications-p1',
      status: 'active',
      address: 'peer-node-3/partition/control_plane_publications-p1-r3',
    }, {
      service_id: 'control_plane_publications-p1-r4',
      replica_id: 'control_plane_publications-p1-r4',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'durable-node',
      partition_id: 'control_plane_publications-p1',
      status: 'active',
      address: 'durable-node/partition/control_plane_publications-p1-r4',
    }]],
    [TABLES.REPLICA_OPERATIONS, []],
  ]);

  const restorePlans = buildDurableRejoinPartitionRestorePlans({
    systemTableCache: createCache(rowsByTable),
    nodeId: 'durable-node',
    dataDir: '/tmp/durable-rejoin-data',
  });

  t.same(
    restorePlans,
    [],
    'durable rejoin should not restore ambiguous over-target replicas ' +
      'without a canonical operation owner',
  );
});

test('buildDurableRejoinPartitionRestorePlans keeps over-target local restore ' +
  'when a replica operation still owns the topology', async (t) => {
  const schemaDefinition = {
    tableName: 'control_plane_publications',
    columns: [{name: 'publication_id', type: 'TEXT', primaryKey: true}],
  };
  const rowsByTable = new Map([
    [TABLES.TABLES, [{
      table_id: 'control_plane_publications',
      table_name: 'control_plane_publications',
      schema_definition: JSON.stringify(schemaDefinition),
    }]],
    [TABLES.PARTITIONS, [{
      partition_id: 'control_plane_publications-p1',
      table_id: 'control_plane_publications',
      table_name: 'control_plane_publications',
      partition_key_start: null,
      partition_key_end: null,
      leader_node_id: 'seed-node',
      replica_count: 3,
    }]],
    [TABLES.SERVICES, [{
      service_id: 'control_plane_publications-p1-r1',
      replica_id: 'control_plane_publications-p1-r1',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'seed-node',
      partition_id: 'control_plane_publications-p1',
      status: 'active',
      address: 'seed-node/partition/control_plane_publications-p1-r1',
    }, {
      service_id: 'control_plane_publications-p1-r2',
      replica_id: 'control_plane_publications-p1-r2',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'peer-node-2',
      partition_id: 'control_plane_publications-p1',
      status: 'active',
      address: 'peer-node-2/partition/control_plane_publications-p1-r2',
    }, {
      service_id: 'control_plane_publications-p1-r3',
      replica_id: 'control_plane_publications-p1-r3',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'peer-node-3',
      partition_id: 'control_plane_publications-p1',
      status: 'active',
      address: 'peer-node-3/partition/control_plane_publications-p1-r3',
    }, {
      service_id: 'control_plane_publications-p1-r4',
      replica_id: 'control_plane_publications-p1-r4',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'durable-node',
      partition_id: 'control_plane_publications-p1',
      status: 'active',
      address: 'durable-node/partition/control_plane_publications-p1-r4',
    }]],
    [TABLES.REPLICA_OPERATIONS, [{
      operation_id: 'replace-control-plane-publications-r4',
      partition_id: 'control_plane_publications-p1',
      entity_type: 'partition',
      entity_id: 'control_plane_publications-p1',
      type: 'REPLACE',
      workflow_step: 'SYNCING',
      status: 'syncing',
      target_node_id: 'durable-node',
      replica_id: 'control_plane_publications-p1-r4',
      created_at: 1000,
      updated_at: 2000,
    }]],
  ]);

  const restorePlans = buildDurableRejoinPartitionRestorePlans({
    systemTableCache: createCache(rowsByTable),
    nodeId: 'durable-node',
    dataDir: '/tmp/durable-rejoin-data',
  });

  t.equal(
    restorePlans.length,
    1,
    'durable rejoin should preserve legitimate over-target topology while ' +
      'the canonical operation owner is still active',
  );
  t.same(
    restorePlans[0].replicaIds,
    [
      'control_plane_publications-p1-r1',
      'control_plane_publications-p1-r2',
      'control_plane_publications-p1-r3',
      'control_plane_publications-p1-r4',
    ],
    'restore plan should keep the active peer set when the topology is still ' +
      'owned by replica_operations',
  );
});

test('Bug 3: buildDurableRejoinPartitionRestorePlans restores over-target ' +
  'published leader and active committed voter rows without an active op', async (t) => {
  const schemaDefinition = {
    tableName: 'tbl_589d2688',
    columns: [{name: 'id', type: 'TEXT', primaryKey: true}],
  };
  const makeRows = (localRaftRole, leaderNodeId) => new Map([
    [TABLES.TABLES, [{
      table_id: 'tbl-589d2688',
      table_name: 'tbl_589d2688',
      schema_definition: JSON.stringify(schemaDefinition),
    }]],
    [TABLES.PARTITIONS, [{
      partition_id: 'tbl-589d2688-p1',
      table_id: 'tbl-589d2688',
      table_name: 'tbl_589d2688',
      partition_key_start: null,
      partition_key_end: null,
      leader_node_id: leaderNodeId,
      replica_count: 3,
    }]],
    [TABLES.SERVICES, [{
      service_id: 'tbl-589d2688-p1-r1',
      replica_id: 'tbl-589d2688-p1-r1',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'node-1',
      partition_id: 'tbl-589d2688-p1',
      status: 'active',
      raft_role: 'follower',
      address: 'node-1/partition/tbl-589d2688-p1-r1',
    }, {
      service_id: 'tbl-589d2688-p1-r2',
      replica_id: 'tbl-589d2688-p1-r2',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'node-2',
      partition_id: 'tbl-589d2688-p1',
      status: 'active',
      raft_role: 'follower',
      address: 'node-2/partition/tbl-589d2688-p1-r2',
    }, {
      service_id: 'tbl-589d2688-p1-r3',
      replica_id: 'tbl-589d2688-p1-r3',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'node-3',
      partition_id: 'tbl-589d2688-p1',
      status: 'active',
      raft_role: 'learner',
      address: 'node-3/partition/tbl-589d2688-p1-r3',
    }, {
      service_id: 'tbl-589d2688-p1-r4',
      replica_id: 'tbl-589d2688-p1-r4',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'durable-node',
      partition_id: 'tbl-589d2688-p1',
      status: 'active',
      raft_role: localRaftRole,
      address: 'durable-node/partition/tbl-589d2688-p1-r4',
    }]],
    [TABLES.REPLICA_OPERATIONS, []],
  ]);

  const leaderPlans = buildDurableRejoinPartitionRestorePlans({
    systemTableCache: createCache(makeRows('leader', 'durable-node')),
    nodeId: 'durable-node',
    dataDir: '/tmp/durable-rejoin-data',
  });
  t.equal(
    leaderPlans.length,
    1,
    'over-target durable rejoin must restore the published partition leader',
  );
  t.equal(leaderPlans[0]?.isJoiningExistingGroup, false);

  const voterPlans = buildDurableRejoinPartitionRestorePlans({
    systemTableCache: createCache(makeRows('follower', 'node-1')),
    nodeId: 'durable-node',
    dataDir: '/tmp/durable-rejoin-data',
  });
  t.equal(
    voterPlans.length,
    1,
    'over-target durable rejoin must restore an active committed voter row',
  );

  const learnerPlans = buildDurableRejoinPartitionRestorePlans({
    systemTableCache: createCache(makeRows('learner', 'node-1')),
    nodeId: 'durable-node',
    dataDir: '/tmp/durable-rejoin-data',
  });
  t.same(
    learnerPlans,
    [],
    'over-target durable rejoin still skips non-voter non-leader rows without an active op',
  );
});

test('Bug 1: buildDurableRejoinPartitionRestorePlans sets isJoiningExistingGroup=true ' +
  'for durable learner restore', async (t) => {
  const schemaDefinition = {
    tableName: 'debug_sessions',
    columns: [{name: 'session_id', type: 'TEXT', primaryKey: true}],
  };
  const rowsByTable = new Map([
    [TABLES.TABLES, [{
      table_id: 'debug_sessions',
      table_name: 'debug_sessions',
      schema_definition: JSON.stringify(schemaDefinition),
    }]],
    [TABLES.PARTITIONS, [{
      partition_id: 'debug_sessions-p1',
      table_id: 'debug_sessions',
      table_name: 'debug_sessions',
      partition_key_start: null,
      partition_key_end: null,
      leader_node_id: 'node-1',
      replica_count: 3,
    }]],
    [TABLES.SERVICES, [{
      service_id: 'debug_sessions-p1-r1',
      replica_id: 'debug_sessions-p1-r1',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'node-1',
      partition_id: 'debug_sessions-p1',
      status: 'active',
      raft_role: 'leader',
      address: 'node-1/partition/debug_sessions-p1-r1',
    }, {
      service_id: 'debug_sessions-p1-r2',
      replica_id: 'debug_sessions-p1-r2',
      service_type: SERVICE_TYPE.PARTITION,
      node_id: 'durable-node',
      partition_id: 'debug_sessions-p1',
      status: 'active',
      raft_role: 'learner',
      address: 'durable-node/partition/debug_sessions-p1-r2',
    }]],
    [TABLES.REPLICA_OPERATIONS, []],
  ]);

  const plans = buildDurableRejoinPartitionRestorePlans({
    systemTableCache: createCache(rowsByTable),
    nodeId: 'durable-node',
    dataDir: '/tmp/durable-rejoin-data',
  });
  t.equal(plans.length, 1);
  t.equal(
    plans[0]?.isJoiningExistingGroup,
    true,
    'durable learner restore preserves joining/learner mode before consensus open',
  );
});

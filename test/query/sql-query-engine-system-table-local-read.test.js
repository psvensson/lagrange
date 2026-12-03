import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {CONTROL_PLANE_AUTHORITATIVE_READ_MODE} from
  '../../src/control-plane/control-plane-system-table-gateway.js';
import {
  executeAuthoritativeSystemTableRead,
  mergeAuthoritativeSystemTableRowSets,
  queryLocalAuthoritativeSystemTableRows,
} from '../../src/cdc/cdc-integration-service-authoritative-read-flow.js';
import {buildControlPlaneReadAuthority} from
  '../../src/control-plane/control-plane-system-table-gateway-read-contracts.js';
import {CDCIntegrationService} from '../../src/cdc/cdc-integration-service.js';

import {createCommittedServeEligibilityOwner} from '../control-plane/serve-eligibility-test-support.js';
import {createCanonicalSystemCache} from
  '../test-helpers/canonical-system-metadata-seed.js';
function createMockSystemCache(tableName = SYSTEM_TABLE_NAME.SERVICES) {
  const primaryKey = tableName === SYSTEM_TABLE_NAME.LOGS ?
    'log_id' :
    'service_id';
  const partitionId = `${tableName}-p1`;
  const tables = [{
    table_name: tableName,
    primaryKey,
    active_partition_version: 1,
  }];
  const partitions = [{
    partition_id: partitionId,
    table_name: tableName,
    partition_key_start: null,
    partition_key_end: null,
    partition_version: 1,
    state: 'NORMAL',
    leader_node_id: 'test-node',
  }];
  const services = [{
    service_id: partitionId,
    service_type: 'partition',
    partition_id: partitionId,
    node_id: 'test-node',
    raft_role: 'leader',
    address: `test-node/partition/${partitionId}`,
    status: 'active',
  }];

  return createCanonicalSystemCache({tables, partitions, services});
}

test('SQLQueryEngine - single-table system selects prefer local authoritative reads',
  async (t) => {
    const deliveries = [];
    const cdcReads = [];
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      systemCache: createMockSystemCache(),
      messageRouter: {
        async deliver(address, message) {
          deliveries.push({address, message});
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: true,
            rows: [],
            changes: 0,
          });
        },
      },
      cdcIntegrationService: {
        async executeAuthoritativeSystemTableRead(
          tableName,
          sql,
          params,
          options,
        ) {
          cdcReads.push({tableName, sql, params, options});
          const witness = {
            appliedIndex: 19,
            commitIndex: 19,
            nodeId: 'test-node',
            observedAtMs: 1700000000000,
            partitionId: 'services-p1',
            role: 'leader',
            term: 2,
          };
          return {
            authoritativeObservation: {
              maxAppliedIndex: 19,
              maxCommitIndex: 19,
              maxTerm: 2,
              observedPartitionCount: 1,
              tableName,
              witnessCount: 1,
            },
            count: 1,
            readAuthorityWitness: witness,
            readAuthorityWitnesses: [witness],
            rowSetComplete: true,
            rows: [{
              service_id: 'svc-1',
              service_type: 'partition',
            }],
            source: 'local_partition_replica',
            success: true,
          };
        },
      },
    });

    const result = await engine.executeQuery(
      'SELECT * FROM services WHERE service_type = \'partition\'',
    );
    const serviceRead = cdcReads.find(
      (read) => read.tableName === SYSTEM_TABLE_NAME.SERVICES,
    );
    const readAuthority = serviceRead.options.readAuthority;

    t.equal(result.success, true, 'should succeed from local authoritative rows');
    t.equal(result.rows.length, 1, 'should return local authoritative rows');
    t.equal(result.rowSetComplete, true, 'should preserve rowSetComplete');
    t.equal(
      result.readAuthorityWitness.appliedIndex,
      19,
      'should preserve readAuthorityWitness',
    );
    t.equal(
      result.readAuthorityWitnesses.length,
      1,
      'should preserve readAuthorityWitnesses',
    );
    t.equal(
      result.authoritativeObservation.maxAppliedIndex,
      19,
      'should preserve authoritativeObservation',
    );
    t.equal(
      serviceRead.tableName,
      SYSTEM_TABLE_NAME.SERVICES,
      'should query the canonical system table',
    );
    t.equal(
      readAuthority.authoritativeReadMode,
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY,
      'should not recurse into routed SQL from the SQL engine fast path',
    );
    t.equal(
      readAuthority.localReadConsistency,
      'local_leader',
      'full-table system select must require local_leader consistency',
    );
    t.equal(
      readAuthority.replicaFallbackConsistency,
      null,
      'full-table system select must not silently fall back to any_replica',
    );
    t.equal(deliveries.length, 0, 'should bypass routed query delivery');
    t.same(result.partitions, ['services-p1'], 'should still report the target partition');
  });

test('SQLQueryEngine - system-table local reads reuse AuthoritativeControlPlaneView',
  async (t) => {
    const deliveries = [];
    const authoritativeReads = [];
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      systemCache: createMockSystemCache(),
      messageRouter: {
        async deliver(address, message) {
          deliveries.push({address, message});
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: true,
            rows: [],
            changes: 0,
          });
        },
      },
      authoritativeControlPlaneView: {
        async readRows(tableName, sql, params, options) {
          authoritativeReads.push({tableName, sql, params, options});
          return {
            success: true,
            rows: [{
              service_id: 'svc-2',
              service_type: 'partition',
            }],
            rowCount: 1,
            source: 'local_partition_replica',
          };
        },
      },
    });

    const result = await engine.executeQuery(
      'SELECT * FROM services WHERE service_type = \'partition\'',
    );

    t.equal(result.success, true, 'shared authoritative view should satisfy the read');
    t.equal(authoritativeReads.length, 1, 'SQL fast path should delegate to the shared read owner');
    t.equal(authoritativeReads[0].tableName, SYSTEM_TABLE_NAME.SERVICES);
    t.equal(
      authoritativeReads[0].options.readAuthority?.authoritativeReadMode,
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY,
    );
    t.equal(deliveries.length, 0,
      'shared authoritative reads should still bypass routed delivery');
    t.equal(result.rows.length, 1);
  });

test('SQLQueryEngine - PG system-table reads execute normalized SQLite SQL locally',
  async (t) => {
    const authoritativeReads = [];
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      systemCache: createMockSystemCache(),
      authoritativeControlPlaneView: {
        async readRows(tableName, sql, params) {
          authoritativeReads.push({tableName, sql, params});
          return {success: true, rows: [], rowCount: 0};
        },
      },
    });

    const result = await engine.executeQuery(
      'SELECT * FROM services WHERE service_id = $1',
      ['svc-1'],
      {dialect: 'postgresql'},
    );

    t.equal(result.success, true);
    t.equal(
      authoritativeReads[0].sql,
      'SELECT * FROM services WHERE (service_id = ?)',
    );
    t.same(authoritativeReads[0].params, ['svc-1']);
  });

test('SQLQueryEngine - bounded system-table primary-key lookups confirm ' +
  'empty local reads through the owner lane', async (t) => {
  const authoritativeReads = [];
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: createMockSystemCache(SYSTEM_TABLE_NAME.LOGS),
    authoritativeControlPlaneView: {
      async readRows(tableName, sql, params, options) {
        authoritativeReads.push({tableName, sql, params, options});
        return {
          success: true,
          rows: [{ack_id: 'log-1'}],
          rowCount: 1,
          source: 'owner_rpc_lane',
        };
      },
    },
  });

  const result = await engine.executeQuery(
    'SELECT log_id AS ack_id FROM logs WHERE log_id IN (\'log-1\', \'log-2\')',
  );

  t.equal(result.success, true,
    'bounded system-table lookup should still succeed');
  t.equal(authoritativeReads.length, 1,
    'bounded lookup should route through the authoritative read owner');
  t.equal(authoritativeReads[0].tableName, SYSTEM_TABLE_NAME.LOGS);
  t.equal(
    authoritativeReads[0].options.readAuthority?.authoritativeReadMode,
    CONTROL_PLANE_AUTHORITATIVE_READ_MODE
      .OWNER_LOCAL_CONFIRM_EMPTY_WITH_OWNER_RPC,
    'bounded primary-key lookups should confirm empty local reads via owner RPC',
  );
  t.equal(
    authoritativeReads[0].options.readAuthority
      ?.replicaFallbackConsistency,
    'any_replica',
    'bounded primary-key lookups should still allow local replica reads first',
  );
  t.same(result.rows, [{ack_id: 'log-1'}],
    'bounded lookup should return the authoritative rows');
});

test('SQLQueryEngine - routed system-table queries default to critical delivery priority',
  async (t) => {
    const deliveries = [];
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      systemCache: createMockSystemCache(),
      messageRouter: {
        async deliver(address, message, options) {
          deliveries.push({address, message, options});
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: true,
            rows: [],
            changes: 0,
          });
        },
      },
    });

    const result = await engine.executeQuery(
      'SELECT * FROM services WHERE service_type = \'partition\'',
    );

    t.equal(result.success, true, 'routed system-table query should succeed');
    t.equal(deliveries.length > 0, true,
      'system-table query should route through the message router');
    t.equal(
      deliveries[0]?.options?.deliveryPriority,
      'critical',
      'system-table routed queries should claim the critical delivery lane by default',
    );
  });

test('SQLQueryEngine - system selects that do not project the primary key ' +
  'bypass the local authoritative fast path', async (t) => {
  const deliveries = [];
  const cdcReads = [];
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: createMockSystemCache(),
    messageRouter: {
      async deliver(address, message) {
        deliveries.push({address, message});
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: true,
          rows: [{service_type: 'partition'}],
          changes: 0,
        });
      },
    },
    cdcIntegrationService: {
      async executeAuthoritativeSystemTableRead(tableName, sql, params, options) {
        cdcReads.push({tableName, sql, params, options});
        // The local merge keys rows by the primary key and DROPS rows whose
        // key column is absent — a pk-less projection reaching this path
        // would return a successful empty result (the 2026-07-18
        // learned-affinity attribution stall).
        return {success: true, rows: [], count: 0, source: 'local_partition_replica'};
      },
    },
  });

  const result = await engine.executeQuery(
    'SELECT service_type FROM services',
  );

  const servicesReads = () => cdcReads.filter(
    (read) => read.tableName === SYSTEM_TABLE_NAME.SERVICES,
  );
  t.equal(
    servicesReads().length,
    0,
    'pk-less projections must not take the key-merged local read path',
  );
  t.ok(
    deliveries.length > 0,
    'pk-less projections must route to partition execution instead',
  );
  t.equal(result.success, true, 'routed execution should succeed');
  t.equal(
    result.rows?.length ?? result.results?.length ?? 0,
    1,
    'routed execution should return the projected rows',
  );

  const aliased = await engine.executeQuery(
    'SELECT service_id AS sid FROM services',
  );
  t.equal(
    servicesReads().length,
    0,
    'aliasing the primary key away must also bypass the local read path',
  );
  t.equal(aliased.success, true, 'aliased projection should still succeed');

  const starResult = await engine.executeQuery('SELECT * FROM services');
  t.ok(
    servicesReads().length > 0,
    'star selects keep the local authoritative fast path',
  );
  t.equal(starResult.success, true, 'star select should succeed');
});

test('SQLQueryEngine - real executeAuthoritativeSystemTableRead local-leader path attaches witness, completeness, and authoritativeObservation', async (t) => {
  const localLeaderPartitionService = {
    appliedIndex: 31,
    commitIndex: 31,
    nodeId: 'test-node',
    partitionId: 'services-p1',
    raft: {
      commitIndex: 31,
      currentTerm: 4,
      getRole() {
        return 'leader';
      },
      lastApplied: 31,
    },
    replicaId: 'services-p1-r1',
    role: 'leader',
    getRole() {
      return 'leader';
    },
    buildRemoteReadAuthorityWitness() {
      return {
        appliedIndex: 31,
        commitIndex: 31,
        observedAtMs: 1700000000500,
        partitionId: 'services-p1',
        role: 'leader',
        servingNodeId: 'test-node',
        servingReplicaId: 'services-p1-r1',
        state: 'observed',
        term: 4,
      };
    },
    async executeLocalQuery() {
      return {
        rowSetComplete: true,
        rows: [{
          node_id: 'test-node',
          partition_id: 'services-p1',
          raft_role: 'leader',
          service_id: 'services-p1-r1',
          service_type: 'partition',
          status: 'active',
        }],
        success: true,
      };
    },
  };
  const realCdcService = {
    logger: {warn() {}, info() {}},
    nodeId: 'test-node',
    now: () => 1700000000500,
    partitionServicesProvider: () =>
      new Map([['services-p1', localLeaderPartitionService]]),
    systemTableCache: createMockSystemCache(),
    getPrimaryKeyField() {
      return 'service_id';
    },
    normalizeComparableCacheFieldValue(val) {
      return typeof val === 'number' ? val : null;
    },
    async executeAuthoritativeSystemTableRead(tableName, sql, params, options) {
      return executeAuthoritativeSystemTableRead(
        this,
        tableName,
        sql,
        params,
        options,
      );
    },
  };
  const engine = new SQLQueryEngine({
    cdcIntegrationService: realCdcService,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: {
      async deliver() {
        throw new Error('unexpected routed delivery');
      },
    },
    systemCache: createMockSystemCache(),
  });

  const result = await engine.executeQuery('SELECT * FROM services');
  t.equal(result.success, true, 'real local-leader read should succeed');
  t.equal(result.rowSetComplete, true, 'real local-leader read should mark rowSetComplete');
  t.equal(result.readAuthorityWitness.role, 'leader', 'witness role should be leader');
  t.equal(result.readAuthorityWitness.appliedIndex, 31, 'witness appliedIndex should match leader');
  t.equal(result.readAuthorityWitness.commitIndex, 31, 'witness commitIndex should match leader');
  t.equal(result.readAuthorityWitness.term, 4, 'witness term should match leader');
  t.equal(result.readAuthorityWitnesses.length, 1, 'witness list should contain the serving leader witness');
  t.equal(
    result.authoritativeObservation.tableName,
    SYSTEM_TABLE_NAME.SERVICES,
    'authoritativeObservation should identify the table',
  );
  t.equal(
    result.authoritativeObservation.rowSetComplete,
    true,
    'authoritativeObservation should confirm rowSetComplete',
  );
  t.equal(
    result.authoritativeObservation.maxAppliedIndex,
    31,
    'authoritativeObservation should carry maxAppliedIndex from witness',
  );
  t.equal(
    result.authoritativeObservation.observedAtMs,
    1700000000500,
    'authoritativeObservation should carry observedAtMs from witness',
  );

  localLeaderPartitionService.buildRemoteReadAuthorityWitness = () => ({
    appliedIndex: 0,
    commitIndex: 0,
    observedAtMs: 1700000000500,
    partitionId: 'services-p1',
    role: 'leader',
    servingNodeId: 'test-node',
    servingReplicaId: 'services-p1-r1',
    state: 'observed',
    term: 0,
  });
  const unsealedResult = await engine.executeQuery(
    'SELECT * FROM services WHERE status = \'active\'',
  );
  t.equal(
    unsealedResult.rowSetComplete,
    false,
    'zero-term witness must not seal rowSetComplete',
  );
  t.equal(
    unsealedResult.readAuthorityWitness,
    null,
    'zero-term witness must be rejected without synthesizing a fallback',
  );
  t.equal(
    unsealedResult.authoritativeObservation,
    null,
    'authoritativeObservation must remain null when witness is invalid',
  );

  // Restore valid leader witness and verify that omitted rowSetComplete or
  // non-empty failure collections never mint rowSetComplete: true or
  // authoritativeObservation.
  localLeaderPartitionService.buildRemoteReadAuthorityWitness = () => ({
    appliedIndex: 31,
    commitIndex: 31,
    observedAtMs: 1700000000500,
    partitionId: 'services-p1',
    role: 'leader',
    servingNodeId: 'test-node',
    servingReplicaId: 'services-p1-r1',
    state: 'observed',
    term: 4,
  });
  for (const incompletePayload of [
    {rows: [{service_id: 'services-p1-r1'}], success: true},
    {
      failedPartitions: ['services-p2'],
      rowSetComplete: true,
      rows: [{service_id: 'services-p1-r1'}],
      success: true,
    },
    {
      partitionErrors: [{partitionId: 'services-p2'}],
      rowSetComplete: true,
      rows: [{service_id: 'services-p1-r1'}],
      success: true,
    },
    {
      participantFailures: [{partitionId: 'services-p2'}],
      rowSetComplete: true,
      rows: [{service_id: 'services-p1-r1'}],
      success: true,
    },
  ]) {
    localLeaderPartitionService.executeLocalQuery = async () =>
      incompletePayload;
    const probeOut = await queryLocalAuthoritativeSystemTableRows(
      realCdcService,
      SYSTEM_TABLE_NAME.SERVICES,
      'SELECT * FROM services',
      [],
      {consistency: 'local_leader'},
    );
    t.equal(probeOut.rowSetComplete, false);
    t.equal(probeOut.authoritativeObservation, null);
  }
});

test('QueryExecutorBase.executeSelect preserves participant rowSetComplete, readAuthorityWitness, and authoritativeObservation across admin envelope', async (t) => {
  const {QueryExecutor} = await import(
    '../../src/query/query-executor.js'
  );
  const {SQLParser} = await import('../../src/query/sql-parser.js');
  const {createAdminQueryResultMessageEnvelope} = await import(
    '../../src/admin/admin-query-result-message-envelope.js'
  );
  const witness = {
    appliedIndex: 12,
    commitIndex: 12,
    observedAtMs: 1700000000000,
    partitionId: 'services-p1',
    role: 'leader',
    servingNodeId: 'node-2',
    servingReplicaId: 'services-p1-r2',
    state: 'observed',
    term: 4,
  };
  const authoritativeObservation = {
    appliedIndex: 12,
    commitIndex: 12,
    observedAtMs: 1700000000000,
    partitionId: 'services-p1',
    rowSetComplete: true,
    scope: 'complete_table',
    servingNodeId: 'node-2',
    servingReplicaId: 'services-p1-r2',
    tableName: 'services',
    term: 4,
  };
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: {},
    nodeId: 'node-1',
    nowFn: () => 1700000000000,
    systemCache: createMockSystemCache(),
  });
  executor.executeOnPartitions = async () => [{
    authoritativeObservation,
    partitionId: 'services-p1',
    readAuthorityWitness: witness,
    rowSetComplete: true,
    rows: [{
      node_id: 'node-2',
      partition_id: 'services-p1',
      raft_role: 'leader',
      service_id: 'services-p1-r2',
      service_type: 'partition',
      status: 'active',
    }],
    success: true,
  }];
  const routed = await executor.executeSelect(
    new SQLParser('SELECT * FROM services').parse(),
    ['services-p1'],
  );
  const envelope = createAdminQueryResultMessageEnvelope('q-routed', routed);
  t.equal(routed.rowSetComplete, true);
  t.same(routed.readAuthorityWitness, witness);
  t.same(routed.authoritativeObservation, authoritativeObservation);
  t.equal(envelope.rowSetComplete, true);
  t.same(envelope.readAuthorityWitness, witness);
  t.same(envelope.authoritativeObservation, authoritativeObservation);
});

test('SQLQueryEngine + CDC local leader read preserves PK-less bounded lookups, ' +
  'aliases, aggregates, composite PKs, and fails closed on multi-replica unkeyed merge',
async (t) => {
  let ownerRpcCalls = 0;
  const localLeader = (partitionId, rows) => ({
    partitionId,
    replicaId: `${partitionId}-r1`,
    initialized: true,
    getRole: () => 'leader',
    async executeLocalQuery() {
      return {success: true, rows, rowSetComplete: true};
    },
  });
  const servicesMap = new Map([
    ['config-p1', localLeader('config-p1', [{config_value: 'cluster-123'}])],
    ['schema_operations-p1', localLeader('schema_operations-p1', [
      {table_id: 'orders', status: 'RUNNING'},
    ])],
    ['logs-p1', localLeader('logs-p1', [{ack_id: 'log-1'}])],
    ['replica_operations-p1', localLeader('replica_operations-p1', [{total_count: 5}])],
    ['artifact_payload_chunks-p1', localLeader('artifact_payload_chunks-p1', [
      {payload_digest: 'sha256-art-1', chunk_number: 0, chunk_bytes_base64: 'aa'},
      {payload_digest: 'sha256-art-1', chunk_number: 1, chunk_bytes_base64: 'bb'},
    ])],
  ]);
  const cdcService = new CDCIntegrationService({
    nodeId: 'leader-node',
    sqlQueryEngine: {
      queryExecutor: {
        async executeOnPartition() {
          ownerRpcCalls += 1;
          return {success: true, rows: [{from_owner_rpc: true}], participantNodeId: 'remote-leader'};
        },
        getPartitionRoutingSnapshot() {
          return {canonicalLeaderNodeId: 'remote-leader', serviceRowCount: 1, routableServiceCount: 1};
        },
      },
      async executeQuery() {
        return {success: true, rows: []};
      },
    },
    partitionServicesProvider: () => servicesMap,
  });
  cdcService.initialize();

  const cache = createCanonicalSystemCache({
    tables: [
      {table_name: SYSTEM_TABLE_NAME.CONFIG, primaryKey: 'config_key', active_partition_version: 1},
      {table_name: SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS, primaryKey: 'job_id', active_partition_version: 1},
      {table_name: SYSTEM_TABLE_NAME.LOGS, primaryKey: 'log_id', active_partition_version: 1},
    ],
    partitions: [
      {partition_id: 'config-p1', table_name: 'config', partition_version: 1, state: 'NORMAL', leader_node_id: 'leader-node'},
      {partition_id: 'schema_operations-p1', table_name: 'schema_operations', partition_version: 1, state: 'NORMAL', leader_node_id: 'leader-node'},
      {partition_id: 'logs-p1', table_name: 'logs', partition_version: 1, state: 'NORMAL', leader_node_id: 'leader-node'},
    ],
    services: [
      {service_id: 'config-p1', service_type: 'partition', partition_id: 'config-p1', node_id: 'leader-node', raft_role: 'leader', address: 'leader-node/partition/config-p1', status: 'active'},
      {service_id: 'schema_operations-p1', service_type: 'partition', partition_id: 'schema_operations-p1', node_id: 'leader-node', raft_role: 'leader', address: 'leader-node/partition/schema_operations-p1', status: 'active'},
      {service_id: 'logs-p1', service_type: 'partition', partition_id: 'logs-p1', node_id: 'leader-node', raft_role: 'leader', address: 'leader-node/partition/logs-p1', status: 'active'},
    ],
  });
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: cache,
    cdcIntegrationService: cdcService,
  });

  const configResult = await engine.executeQuery(
    'SELECT config_value FROM config WHERE config_key = ?',
    ['cluster_id'],
  );
  t.equal(configResult.success, true);
  t.equal(configResult.localReadHit, true);
  t.same(configResult.rows, [{config_value: 'cluster-123'}],
    'PK-less bounded config lookup on local leader preserves projected value');

  const pgSchemaResult = await engine.executeQuery(
    'SELECT table_id, status FROM schema_operations WHERE job_id = $1',
    ['job-1'],
    {dialect: 'postgresql'},
  );
  t.equal(pgSchemaResult.success, true);
  t.equal(pgSchemaResult.localReadHit, true);
  t.same(pgSchemaResult.rows, [{table_id: 'orders', status: 'RUNNING'}],
    'PK-less bounded PG-wire schema_operations lookup on local leader preserves rows');

  const aliasedLogsResult = await engine.executeQuery(
    'SELECT log_id AS ack_id FROM logs WHERE log_id IN (\'log-1\', \'log-2\')',
  );
  t.equal(aliasedLogsResult.success, true);
  t.equal(aliasedLogsResult.localReadHit, true);
  t.same(aliasedLogsResult.rows, [{ack_id: 'log-1'}],
    'aliased PK bounded lookup on local leader preserves projected alias');

  const countResult = await executeAuthoritativeSystemTableRead(
    cdcService,
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    'SELECT COUNT(*) AS total_count FROM replica_operations',
    [],
    {
      readAuthority: buildControlPlaneReadAuthority({
        authoritativeReadMode: CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY,
        localReadConsistency: 'any_replica',
        replicaFallbackConsistency: 'any_replica',
      }),
    },
  );
  t.equal(countResult.success, true);
  t.same(countResult.rows, [{total_count: 5}],
    'OWNER_LOCAL_ONLY COUNT(*) aggregate on local leader is preserved');

  const chunksResult = await queryLocalAuthoritativeSystemTableRows(
    cdcService,
    SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
    'SELECT * FROM artifact_payload_chunks WHERE payload_digest = ?',
    ['sha256-art-1'],
    {consistency: 'local_leader'},
  );
  t.equal(chunksResult.available, true);
  t.equal(chunksResult.rows.length, 2,
    'single-replica composite-PK local read preserves all chunks');

  const mergedChunks = mergeAuthoritativeSystemTableRowSets(
    cdcService,
    SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
    [
      [{payload_digest: 'sha256-art-1', chunk_number: 0, chunk_bytes_base64: 'aa'}],
      [{payload_digest: 'sha256-art-1', chunk_number: 1, chunk_bytes_base64: 'bb'}],
    ],
  );
  t.equal(mergedChunks.length, 2,
    'multi-replica composite-PK merge keeps distinct (payload_digest, chunk_number) rows');
  t.equal(ownerRpcCalls, 0,
    'all local-leader reads above must complete locally without owner RPC');

  // Multi-replica local read with PK-less rows must fail closed (available: false)
  // rather than silently dropping rows to [].
  const multiReplicaCdc = new CDCIntegrationService({
    nodeId: 'leader-node',
    sqlQueryEngine: cdcService.sqlQueryEngine,
    partitionServicesProvider: () => new Map([
      ['config-p1', localLeader('config-p1', [{config_value: 'v1'}])],
      ['config-p1-extra', {
        partitionId: 'config-p1',
        replicaId: 'config-p1-r2',
        initialized: true,
        getRole: () => 'leader',
        async executeLocalQuery() {
          return {success: true, rows: [{config_value: 'v1'}], rowSetComplete: true};
        },
      }],
    ]),
  });
  multiReplicaCdc.initialize();
  const multiResult = await queryLocalAuthoritativeSystemTableRows(
    multiReplicaCdc,
    SYSTEM_TABLE_NAME.CONFIG,
    'SELECT config_value FROM config WHERE config_key = ?',
    ['cluster_id'],
    {consistency: 'local_leader'},
  );
  t.equal(multiResult.available, false,
    'multi-replica local read lacking primary-key columns must fail closed');

  // Empty read served by a local follower under localReadConsistency=any_replica
  // must still confirm via owner RPC.
  const followerOnlyCdc = new CDCIntegrationService({
    nodeId: 'follower-node',
    sqlQueryEngine: cdcService.sqlQueryEngine,
    partitionServicesProvider: () => new Map([
      ['config-p1', {
        partitionId: 'config-p1',
        replicaId: 'config-p1-r2',
        initialized: true,
        getRole: () => 'follower',
        async executeLocalQuery() {
          return {success: true, rows: [], rowSetComplete: true};
        },
      }],
    ]),
  });
  followerOnlyCdc.initialize();
  const followerEmpty = await executeAuthoritativeSystemTableRead(
    followerOnlyCdc,
    SYSTEM_TABLE_NAME.CONFIG,
    'SELECT config_value FROM config WHERE config_key = ?',
    ['cluster_id'],
    {
      readAuthority: buildControlPlaneReadAuthority({
        authoritativeReadMode:
          CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_CONFIRM_EMPTY_WITH_OWNER_RPC,
        localReadConsistency: 'any_replica',
        replicaFallbackConsistency: 'any_replica',
      }),
    },
  );
  t.equal(ownerRpcCalls, 1,
    'empty local read from follower under any_replica must confirm via owner RPC');
  t.equal(followerEmpty.success, true);
  t.same(followerEmpty.rows, [{from_owner_rpc: true}]);
});

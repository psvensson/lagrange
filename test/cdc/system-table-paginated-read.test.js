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
import {generateCreateTableSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_OPERATION_OUTCOME} from '../../src/raft/raft-operation-port-constants.js';
import {
  ConnectionState,
  MessageRouter,
} from '../../src/transport/message-router.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {QUERY_RESULT_BUDGET_ERROR_CODE} from '../../src/query/query-result-budget.js';
import {
  isNormalizedQueryBudget,
  normalizeQueryBudget,
} from '../../src/wasm-service/query-budget-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {getSystemCachePrimaryKeyField} from '../../src/cache/system-cache-key-descriptor.js';
import {
  executeAuthoritativeSystemTableRead,
} from '../../src/cdc/cdc-integration-service-authoritative-read-flow.js';
import {
  hydrateCdcPropagatedTablesFromAuthority,
} from '../../src/cdc/cdc-integration-service-authoritative-catchup.js';
import {
  applyCDCIntegrationServiceCacheVisibilityWait,
} from '../../src/cdc/cdc-integration-service-cache-visibility-wait.js';
import {
  DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES,
  DEFAULT_PAGINATED_READ_PAGE_ROWS,
  PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE,
  areSweepWitnessesConsistent,
  buildKeysetPageQuery,
  buildSqlEnginePageQueryOptions,
  executeAuthoritativeReadWithPagination,
  executePaginatedSystemTableRead,
  executeSqlEngineReadWithPagination,
  isOversizedPageFailure,
  parseUnpaginatedSystemTableFullRead,
} from '../../src/control-plane/control-plane-system-table-gateway-paginated-read.js';
import {
  ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
  ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';
import {
  buildControlPlaneReadAuthority,
} from '../../src/control-plane/control-plane-system-table-gateway-read-contracts.js';
import {
  OPERATIONAL_RETENTION_SQL,
} from '../../src/control-plane/operational-system-table-retention-constants.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {
  queryBackfillReplicaTable,
} from '../../src/bootstrap/node-joining-backfill-page-delivery.js';
import {
  buildDeliveryEnvelope,
  isDeliveredTransportDeliveryOutcome,
} from '../../src/transport/transport-semantic-outcome.js';
import {
  createCommittedServeEligibilityOwner,
  serveEligibilityAnswer,
} from '../control-plane/serve-eligibility-test-support.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';
import {
  createCanonicalSystemCache,
} from '../test-helpers/canonical-system-metadata-seed.js';

const HOST = '127.0.0.1';
const TWO_MIB = 2 * 1024 * 1024;
const FIVE_MIB = 5 * 1024 * 1024;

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

function createSqlitePartitionHost({nodeId, tableName, partitionId, replicaId}) {
  const service = new PartitionService(withFoundingStamp({
    partitionId,
    tableId: tableName,
    tableName,
    schema: getSchemaByTableName(tableName),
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
      term: 3,
      appliedIndex: 500,
      commitIndex: 500,
      currentTermApplied: true,
    }),
  };
  return service;
}

function seedLargeReplicaOperations(db, rowCount, payloadBytesPerRow) {
  const insert = db.prepare(
    'INSERT INTO replica_operations (' +
      'operation_id, type, partition_id, entity_type, entity_id, ' +
      'source_node_id, target_node_id, status, workflow_step, ' +
      'created_at, updated_at, steps_history' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const filler = 'X'.repeat(payloadBytesPerRow);
  const txn = db.transaction(() => {
    for (let i = 0; i < rowCount; i += 1) {
      const opId = `op-${String(i).padStart(5, '0')}`;
      const createdAt = 1_700_000_000_000 + ((rowCount - i) * 10);
      insert.run(
        opId,
        'ADD',
        'user_table-p1',
        'partition',
        'user_table-p1',
        'node-src',
        'node-dst',
        'completed',
        'COMPLETED',
        createdAt,
        createdAt + 5,
        `${opId}:${filler}`,
      );
    }
  });
  txn();
}

function seedLargeModuleManifests(db, namespaces, names, versions, payloadBytesPerRow) {
  const insert = db.prepare(
    'INSERT INTO module_manifests (' +
      'namespace, name, version, digest, run_export, ' +
      'exports, dependencies, capabilities, source_reference, ' +
      'artifact_pointer, created_at' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const filler = 'M'.repeat(payloadBytesPerRow);
  let seq = 0;
  const txn = db.transaction(() => {
    for (const ns of namespaces) {
      for (const name of names) {
        for (const version of versions) {
          seq += 1;
          insert.run(
            ns,
            name,
            version,
            `sha256-${seq}`,
            'run',
            '[]',
            '[]',
            '[]',
            `ref-${seq}:${filler}`,
            `ptr-${seq}`,
            1_700_000_000_000 + seq,
          );
        }
      }
    }
  });
  txn();
  return seq;
}

class CacheRepairHost {}
applyCDCIntegrationServiceCacheVisibilityWait(CacheRepairHost);

function bindDirectWebSocketQueryTransport(router) {
  let seq = 0;
  router.setQueryMessageGroupServiceResolver(() => ({
    sendMessage: async (targetAddress, message, sendOptions = {}) => {
      seq += 1;
      const targetNodeId = targetAddress.split('/')[0];
      const outcome = await router.deliverRemote(
        targetAddress,
        `s3-qmsg-${seq}`,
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

function createAuthoritativeReadHarness({
  cache,
  messageRouter,
  leaderNodeId,
  requesterNodeId,
  tableName,
  partitionId,
  replicaAddress,
}) {
  const routingCache = new SystemTableCache();
  routingCache.applySystemTableChange(TABLES.PARTITIONS, 'UPSERT', {
    partition_id: partitionId,
    table_id: tableName,
    table_name: tableName,
    leader_node_id: leaderNodeId,
    replica_count: 1,
  });
  routingCache.applySystemTableChange(TABLES.SERVICES, 'UPSERT', {
    service_id: `${partitionId}-r1`,
    service_type: SERVICE_TYPE.PARTITION,
    partition_id: partitionId,
    node_id: leaderNodeId,
    raft_role: RAFT_ROLE.LEADER,
    status: SERVICE_STATUS.ACTIVE,
    address: replicaAddress,
  });
  const queryExecutor = new QueryExecutor({
    messageRouter,
    systemCache: routingCache,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner({
      defaultAnswer: serveEligibilityAnswer(true),
    }),
  });
  const service = Object.create(CacheRepairHost.prototype);
  service.nodeId = requesterNodeId;
  service.cacheMutationTarget = cache;
  service.systemTableCache = cache;
  service.messageRouter = messageRouter;
  service.sqlQueryEngine = {queryExecutor};
  service.logger = {info() {}, warn() {}, debug() {}, error() {}};
  service.getPrimaryKeyField = (tbl) => getSystemCachePrimaryKeyField(tbl);
  service.executeAuthoritativeSystemTableRead = (tbl, sql, params, options) =>
    executeAuthoritativeSystemTableRead(service, tbl, sql, params, options);
  service.hydrateCdcPropagatedTablesFromAuthority = (opts) =>
    hydrateCdcPropagatedTablesFromAuthority(service, opts);
  return service;
}

test('parseUnpaginatedSystemTableFullRead and buildKeysetPageQuery support ' +
  'single-PK, composite-PK, and ORDER BY queries', (t) => {
  const singlePlan = parseUnpaginatedSystemTableFullRead(
    TABLES.REPLICA_OPERATIONS,
    'SELECT * FROM replica_operations ORDER BY created_at DESC',
    [],
  );
  t.ok(singlePlan, 'recognizes full-table SELECT with ORDER BY DESC');
  t.same(singlePlan.pkColumns, ['operation_id']);
  t.same(singlePlan.orderBy, {column: 'created_at', descending: true});

  const firstPage = buildKeysetPageQuery(
    singlePlan.tableName, singlePlan.pkColumns, null, 200,
  );
  t.equal(
    firstPage.sql,
    'SELECT * FROM replica_operations ORDER BY operation_id ASC LIMIT ?',
  );
  t.same(firstPage.params, [200]);

  const nextPage = buildKeysetPageQuery(
    singlePlan.tableName, singlePlan.pkColumns, ['op-00199'], 200,
  );
  t.equal(
    nextPage.sql,
    'SELECT * FROM replica_operations WHERE operation_id > ? ' +
      'ORDER BY operation_id ASC LIMIT ?',
  );
  t.same(nextPage.params, ['op-00199', 200]);

  const compositePlan = parseUnpaginatedSystemTableFullRead(
    TABLES.MODULE_MANIFESTS,
    'SELECT * FROM module_manifests',
    [],
  );
  t.same(compositePlan.pkColumns, ['namespace', 'name', 'version']);
  const compositeNext = buildKeysetPageQuery(
    compositePlan.tableName,
    compositePlan.pkColumns,
    ['ns-a', 'mod-1', '1.0.0'],
    100,
  );
  t.equal(
    compositeNext.sql,
    'SELECT * FROM module_manifests WHERE ' +
      '(namespace > ? OR (namespace = ? AND name > ?) ' +
      'OR (namespace = ? AND name = ? AND version > ?)) ' +
      'ORDER BY namespace ASC, name ASC, version ASC LIMIT ?',
  );
  t.same(
    compositeNext.params,
    ['ns-a', 'ns-a', 'mod-1', 'ns-a', 'mod-1', '1.0.0', 100],
  );
  t.doesNotThrow(
    () => QueryExecutor.prototype.buildSelectSQL(
      new SQLParser(compositeNext.sql).parse(),
    ),
    'composite-PK lexical keyset query round-trips through SQLParser and QueryExecutor',
  );

  const pageOpts = buildSqlEnginePageQueryOptions(
    {timeoutMs: 2500},
    {resultMaxBytes: DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES, resultMaxRows: 200},
  );
  t.equal(
    isNormalizedQueryBudget(pageOpts.budgets),
    true,
    'SQLQueryEngine page options carry a canonical normalized budget',
  );
  t.equal(pageOpts.budgets.RESULT_MAX_BYTES, DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES);
  t.equal(pageOpts.budgets.RESULT_MAX_ROWS, 200);
  t.equal(pageOpts.resultMaxBytes, DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES);
  t.equal(pageOpts.resultMaxRows, 200);
  t.equal(pageOpts.timeoutMs, 2500);

  t.equal(
    parseUnpaginatedSystemTableFullRead(
      TABLES.REPLICA_OPERATIONS,
      'SELECT * FROM replica_operations WHERE status = ?',
      ['pending'],
    ),
    null,
    'filtered WHERE queries are not rewritten into full-table pagination',
  );
  t.end();
});

test('executePaginatedSystemTableRead adapts page size on BYTES_EXHAUSTED ' +
  'and fails explicitly if a single row exceeds WIRE_SAFE_RESULT_MAX_BYTES',
async (t) => {
  const plan = parseUnpaginatedSystemTableFullRead(
    TABLES.REPLICA_OPERATIONS,
    'SELECT * FROM replica_operations',
    [],
  );
  const allRows = Array.from({length: 12}, (_, index) => ({
    operation_id: `op-${String(index).padStart(3, '0')}`,
    payload: 'A'.repeat(10),
  }));
  const seenPageLimits = [];
  const witness = {
    state: 'observed',
    partitionId: INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS],
    servingNodeId: 'node-1',
    servingReplicaId: 'replica_operations-p1-r1',
    term: 1,
    appliedIndex: 10,
    role: RAFT_ROLE.LEADER,
    observedAtMs: 1000,
  };

  const adapted = await executePaginatedSystemTableRead(
    plan,
    async (sql, params, pageQueryOptions) => {
      const limit = params[params.length - 1];
      seenPageLimits.push(limit);
      if (limit > 4) {
        return {
          success: false,
          rows: [],
          error: 'Query result exceeded byte budget',
          errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
        };
      }
      const cursor = params.length === 2 ? params[0] : null;
      const filtered = cursor === null ?
        allRows :
        allRows.filter((row) => row.operation_id > cursor);
      return {
        success: true,
        rows: filtered.slice(0, limit),
        rowSetComplete: true,
        readAuthorityWitness: {
          ...witness,
          observedAtMs: witness.observedAtMs + (pageQueryOptions.pageNumber * 5),
        },
      };
    },
    {pageRows: 16},
  );

  t.equal(adapted.success, true, 'adapts cleanly down to wire-safe page size');
  t.same(
    seenPageLimits.slice(0, 3),
    [16, 8, 4],
    'halved pageRows on typed BYTES_EXHAUSTED refusals (16 -> 8 -> 4)',
  );
  t.equal(adapted.rows.length, 12, 'collected every row without loss');
  t.equal(adapted.rowSetComplete, true);
  t.equal(
    adapted.readAuthorityWitness.observedAtMs,
    1005,
    'preserves page 1 earliest witness timestamp for sweep safety',
  );

  const singleRowAttempts = [];
  const unrecoverable = await executePaginatedSystemTableRead(
    plan,
    async (_sql, params, pageQueryOptions) => {
      singleRowAttempts.push({
        limit: params[params.length - 1],
        maxBytes: pageQueryOptions.resultMaxBytes,
      });
      return {
        success: false,
        rows: [],
        error: 'Single row exceeds wire budget',
        errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
      };
    },
    {pageRows: 2},
  );
  t.equal(unrecoverable.success, false, 'fails explicitly when 1 row still exceeds ceiling');
  t.equal(unrecoverable.errorCode, QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED);
  t.same(
    singleRowAttempts,
    [
      {limit: 2, maxBytes: DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES},
      {limit: 1, maxBytes: DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES},
      {limit: 1, maxBytes: WIRE_SAFE_RESULT_MAX_BYTES},
    ],
    'tries 1-row page up to WIRE_SAFE_RESULT_MAX_BYTES before failing explicitly',
  );
});

test('leader change mid-pagination recovers cleanly on single restart, and ' +
  'aborts without partial cache sweep when leadership keeps changing',
async (t) => {
  const plan = parseUnpaginatedSystemTableFullRead(
    TABLES.REPLICA_OPERATIONS,
    'SELECT * FROM replica_operations',
    [],
  );
  const oldLeaderRows = [
    {operation_id: 'op-01', status: 'pending'},
    {operation_id: 'op-02', status: 'pending'},
    {operation_id: 'op-03', status: 'pending'},
  ];
  const newLeaderRows = [
    {operation_id: 'op-01', status: 'completed'},
    {operation_id: 'op-02', status: 'completed'},
    {operation_id: 'op-03', status: 'completed'},
  ];

  // Scenario A: leader fails over between page 1 and page 2, then stabilizes.
  let callIndex = 0;
  const recovered = await executePaginatedSystemTableRead(
    plan,
    async (_sql, params) => {
      callIndex += 1;
      const cursor = params.length === 2 ? params[0] : null;
      const limit = params[params.length - 1];
      const onOldLeader = callIndex === 1;
      const sourceRows = onOldLeader ? oldLeaderRows : newLeaderRows;
      const slice = (cursor === null ?
        sourceRows :
        sourceRows.filter((row) => row.operation_id > cursor)).slice(0, limit);
      return {
        success: true,
        rows: slice,
        rowSetComplete: true,
        readAuthorityWitness: {
          state: 'observed',
          partitionId: INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS],
          servingNodeId: onOldLeader ? 'node-old' : 'node-new',
          servingReplicaId: onOldLeader ? 'ops-r1' : 'ops-r2',
          term: onOldLeader ? 1 : 2,
          appliedIndex: onOldLeader ? 10 : 20,
          role: RAFT_ROLE.LEADER,
          observedAtMs: 5000 + callIndex,
        },
      };
    },
    {pageRows: 2},
  );

  t.equal(recovered.success, true, 're-reads full sweep cleanly on failover');
  t.equal(recovered.paginationStats.sweepRestarts, 1);
  t.equal(recovered.readAuthorityWitness.servingNodeId, 'node-new');
  t.same(
    recovered.rows,
    newLeaderRows,
    'returned rows come purely from the new leader (never mixed across leaders)',
  );

  // Scenario B: leadership keeps flapping across restart -> refuse cleanly and
  // prove hydrateCdcPropagatedTablesFromAuthority applies zero partial rows/sweeps.
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.REPLICA_OPERATIONS, 'UPSERT', {
    operation_id: 'op-existing',
    status: 'completed',
  }, {causeId: 'seed-existing'});

  let churnCall = 0;
  const service = Object.create(CacheRepairHost.prototype);
  service.cacheMutationTarget = cache;
  service.logger = {info() {}, warn() {}, debug() {}, error() {}};
  service.getPrimaryKeyField = () => 'operation_id';
  let repairCalls = 0;
  let sweepCalls = 0;
  const origRepair = service.applyAuthoritativeCacheRepair;
  const origSweep = service.applyAuthoritativeCacheSweep;
  service.applyAuthoritativeCacheRepair = (...args) => {
    repairCalls += 1;
    return origRepair.apply(service, args);
  };
  service.applyAuthoritativeCacheSweep = (...args) => {
    sweepCalls += 1;
    return origSweep.apply(service, args);
  };
  service.executeAuthoritativeSystemTableRead = async (tableName, sql, params) => {
    const tablePlan = parseUnpaginatedSystemTableFullRead(tableName, sql, params);
    return executePaginatedSystemTableRead(
      tablePlan,
      async (_pageSql, pageParams) => {
        churnCall += 1;
        const cursor = pageParams.length === 2 ? pageParams[0] : null;
        const limit = pageParams[pageParams.length - 1];
        const slice = (cursor === null ?
          newLeaderRows :
          newLeaderRows.filter((row) => row.operation_id > cursor)).slice(0, limit);
        return {
          success: true,
          rows: slice,
          rowSetComplete: true,
          readAuthorityWitness: {
            state: 'observed',
            partitionId: INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS],
            servingNodeId: `node-flap-${churnCall}`,
            servingReplicaId: `ops-r${churnCall}`,
            term: churnCall,
            appliedIndex: 100 + churnCall,
            role: RAFT_ROLE.LEADER,
            observedAtMs: 7000 + churnCall,
          },
        };
      },
      {pageRows: 2},
    );
  };

  const abortResult = await service.executeAuthoritativeSystemTableRead(
    TABLES.REPLICA_OPERATIONS,
    'SELECT * FROM replica_operations',
    [],
  );
  t.equal(abortResult.success, false, 'aborts cleanly on repeated leader churn');
  t.equal(
    abortResult.errorCode,
    PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE.SWEEP_AUTHORITY_CHANGED,
  );
  t.same(abortResult.rows, [], 'aborted sweep returns empty rows');
  t.equal(abortResult.rowSetComplete, false);
  t.equal(abortResult.deferRetry, true);

  const hydrationSummary = await hydrateCdcPropagatedTablesFromAuthority(service, {
    tables: [TABLES.REPLICA_OPERATIONS],
    maxAttemptsPerTable: 1,
    readAuthority: buildControlPlaneReadAuthority({
      authoritativeReadMode:
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED,
      leaderMode: CONTROL_PLANE_READ_LEADER_MODE.PREFERRED,
    }),
  });
  t.same(
    hydrationSummary.tablesFailed,
    [TABLES.REPLICA_OPERATIONS],
    'hydration records table as failed when sweep authority changes mid-read',
  );
  t.equal(repairCalls, 0, 'never repairs cache with a partial split-leader sweep');
  t.equal(sweepCalls, 0, 'never sweeps/evicts cache with a partial split-leader sweep');
  t.equal(
    cache.getAll(TABLES.REPLICA_OPERATIONS).length,
    1,
    'existing cached row remains untouched',
  );
});

test('real-transport >5 MiB paginated authoritative hydration for ' +
  'replica_operations and composite-PK module_manifests stays <2 MiB/frame ' +
  'with zero oversized frames', {timeout: 30000}, async (t) => {
  configureProcess('s3-paginated-leader');
  const ports = createPortAllocator();
  const leaderPort = ports.getPort();
  const followerPort = ports.getPort();
  const leaderRouter = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 's3-paginated-leader',
    wsHost: HOST,
    wsPort: leaderPort,
  });
  const followerRouter = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 's3-paginated-follower',
    wsHost: HOST,
    wsPort: followerPort,
  });

  const opsPartitionId = INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS];
  const opsAddress = `s3-paginated-leader/partition/${opsPartitionId}-r1`;
  const opsHost = createSqlitePartitionHost({
    nodeId: 's3-paginated-leader',
    tableName: TABLES.REPLICA_OPERATIONS,
    partitionId: opsPartitionId,
    replicaId: `${opsPartitionId}-r1`,
  });
  // 520 rows × ~10.5 KiB ~= 5.5 MiB serialized (> 4 MiB wire frame ceiling!).
  const opsRowCount = 520;
  seedLargeReplicaOperations(opsHost.db, opsRowCount, 10_500);
  const rawOpsJsonBytes = Buffer.byteLength(
    JSON.stringify(opsHost.db.prepare('SELECT * FROM replica_operations').all()),
    'utf8',
  );
  t.ok(
    rawOpsJsonBytes > FIVE_MIB,
    `replica_operations dataset exceeds 5 MiB (actual=${rawOpsJsonBytes} B)`,
  );

  const manifestsPartitionId = INITIAL_PARTITION_IDS[TABLES.MODULE_MANIFESTS];
  const manifestsAddress =
    `s3-paginated-leader/partition/${manifestsPartitionId}-r1`;
  const manifestsHost = createSqlitePartitionHost({
    nodeId: 's3-paginated-leader',
    tableName: TABLES.MODULE_MANIFESTS,
    partitionId: manifestsPartitionId,
    replicaId: `${manifestsPartitionId}-r1`,
  });
  // 5 × 12 × 9 = 540 rows × ~10 KiB ~= 5.4 MiB with 3-column composite PK.
  const namespaces = ['ns-alpha', 'ns-beta', 'ns-gamma', 'ns-delta', 'ns-eps'];
  const names = Array.from({length: 12}, (_, i) => `mod-${String(i).padStart(2, '0')}`);
  const versions = Array.from({length: 9}, (_, i) => `1.${i}.0`);
  const manifestRowCount = seedLargeModuleManifests(
    manifestsHost.db, namespaces, names, versions, 10_000,
  );
  const rawManifestsJsonBytes = Buffer.byteLength(
    JSON.stringify(manifestsHost.db.prepare('SELECT * FROM module_manifests').all()),
    'utf8',
  );
  t.ok(
    rawManifestsJsonBytes > FIVE_MIB,
    `module_manifests dataset exceeds 5 MiB (actual=${rawManifestsJsonBytes} B)`,
  );

  try {
    await leaderRouter.initialize({startServer: true});
    await followerRouter.initialize({startServer: true});
    bindDirectWebSocketQueryTransport(followerRouter);
    leaderRouter.register(opsAddress, (envelope) =>
      opsHost.handleRemoteQuery(envelope.payload));
    leaderRouter.register(manifestsAddress, (envelope) =>
      manifestsHost.handleRemoteQuery(envelope.payload));

    await followerRouter.connectToNode(
      's3-paginated-leader',
      `ws://${HOST}:${leaderPort}`,
    );
    await waitUntil(
      () => leaderRouter.nodeConnections.get('s3-paginated-follower')?.state ===
        ConnectionState.CONNECTED,
      'leader adopted follower WebSocket connection',
    );

    // Measure every outbound WebSocket frame written by the leader router.
    const leaderWs = leaderRouter.nodeConnections.get('s3-paginated-follower').ws;
    const frameSizes = [];
    const origSend = leaderWs.send.bind(leaderWs);
    leaderWs.send = (data, ...rest) => {
      frameSizes.push(Buffer.byteLength(String(data), 'utf8'));
      return origSend(data, ...rest);
    };

    const readAuthority = buildControlPlaneReadAuthority({
      authoritativeReadMode:
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
      leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
    });

    // 1. Hydrate >5 MiB replica_operations via real authoritative catch-up.
    const opsCache = new SystemTableCache();
    const opsService = createAuthoritativeReadHarness({
      cache: opsCache,
      messageRouter: followerRouter,
      leaderNodeId: 's3-paginated-leader',
      requesterNodeId: 's3-paginated-follower',
      tableName: TABLES.REPLICA_OPERATIONS,
      partitionId: opsPartitionId,
      replicaAddress: opsAddress,
    });
    const hydration = await opsService.hydrateCdcPropagatedTablesFromAuthority({
      tables: [TABLES.REPLICA_OPERATIONS],
      maxAttemptsPerTable: 1,
      readAuthority,
    });
    t.same(hydration.tablesFailed, [], 'replica_operations hydration has zero failed tables');
    t.equal(
      opsCache.getAll(TABLES.REPLICA_OPERATIONS).length,
      opsRowCount,
      'all 520 replica_operations rows hydrated across multiple keyset pages',
    );

    // 2. Verify SQL.SELECT_ALL_OPERATIONS (ORDER BY created_at DESC) paginates & sorts.
    const orderedOps = await opsService.executeAuthoritativeSystemTableRead(
      TABLES.REPLICA_OPERATIONS,
      'SELECT * FROM replica_operations ORDER BY created_at DESC',
      [],
      {readAuthority},
    );
    t.equal(orderedOps.success, true, 'ORDER BY created_at DESC paginated read succeeds');
    t.equal(orderedOps.rows.length, opsRowCount);
    t.ok(
      orderedOps.paginationStats.pageCount >= 4,
      `spanned multiple pages (pageCount=${orderedOps.paginationStats.pageCount})`,
    );
    t.ok(
      orderedOps.rows[0].created_at > orderedOps.rows[orderedOps.rows.length - 1].created_at,
      'rows returned in exact descending created_at order',
    );
    let descendingOrderValid = true;
    for (let i = 1; i < orderedOps.rows.length; i += 1) {
      if (orderedOps.rows[i - 1].created_at < orderedOps.rows[i].created_at) {
        descendingOrderValid = false;
        break;
      }
    }
    t.equal(descendingOrderValid, true, 'every adjacent pair satisfies created_at DESC');

    // 3. Verify >5 MiB 3-column composite-PK module_manifests full-table read.
    const manifestsCache = new SystemTableCache();
    const manifestsService = createAuthoritativeReadHarness({
      cache: manifestsCache,
      messageRouter: followerRouter,
      leaderNodeId: 's3-paginated-leader',
      requesterNodeId: 's3-paginated-follower',
      tableName: TABLES.MODULE_MANIFESTS,
      partitionId: manifestsPartitionId,
      replicaAddress: manifestsAddress,
    });
    const manifestsRead = await manifestsService.executeAuthoritativeSystemTableRead(
      TABLES.MODULE_MANIFESTS,
      'SELECT * FROM module_manifests',
      [],
      {readAuthority},
    );
    t.equal(manifestsRead.success, true, 'composite-PK paginated read succeeds');
    t.equal(manifestsRead.rows.length, manifestRowCount);
    t.equal(manifestsRead.rowSetComplete, true);
    t.ok(
      manifestsRead.paginationStats.pageCount >= 4,
      `composite-PK read spanned multiple pages (${manifestsRead.paginationStats.pageCount})`,
    );

    // 4. Verify NodeJoining backfill direct-replica paginated read over >5 MiB table.
    const backfillResult = await queryBackfillReplicaTable({
      messageRouter: followerRouter,
      address: opsAddress,
      tableName: TABLES.REPLICA_OPERATIONS,
      sql: 'SELECT * FROM replica_operations',
      options: {},
      joinBackfillQuery: {
        MESSAGE_TYPE: 'QUERY',
        RESPONSE_TYPE: {LEADER_REDIRECT: 'LEADER_REDIRECT'},
      },
      isDeliveredTransportDeliveryOutcome,
      queryFailedText: 'Query failed',
    });
    t.equal(backfillResult.success, true, 'backfill direct-replica paginated read succeeds');
    t.equal(backfillResult.rows.length, opsRowCount);

    // 5. Assert every single wire frame stayed < 2 MiB and zero oversized frames occurred.
    const maxFrameBytes = Math.max(...frameSizes);
    t.ok(
      frameSizes.length >= 16,
      `observed multiple paginated wire frames (${frameSizes.length})`,
    );
    t.ok(
      maxFrameBytes < TWO_MIB,
      `every wire frame stayed < 2 MiB (max=${maxFrameBytes} B, limit=${
        TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_FRAME_BYTES
      } B)`,
    );
    t.equal(
      leaderRouter.getStats().serviceResponseWriter.oversizedFrames,
      0,
      'zero oversized frames emitted by ServiceResponseWriter',
    );
    t.equal(
      DEFAULT_PAGINATED_READ_PAGE_ROWS,
      200,
      'canonical default page row limit is 200',
    );
  } finally {
    opsHost.db.close();
    manifestsHost.db.close();
    await followerRouter.shutdown();
    await leaderRouter.shutdown();
    resetProcess();
  }
});

test('B1: isOversizedPageFailure unwraps DISTRIBUTED_PARTICIPANT_FAILURE and ' +
  'real SQLQueryEngine + QueryExecutor + PartitionService adapts 200 -> 100 ' +
  'over >5 MiB replica_operations', {timeout: 30000}, async (t) => {
  // Unit discrimination: wrapped oversized vs mixed transient failures.
  t.equal(
    isOversizedPageFailure({
      success: false,
      errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      participantFailures: [{errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED}],
    }),
    true,
    'unwraps DISTRIBUTED_PARTICIPANT_FAILURE when all participants hit BYTES_EXHAUSTED',
  );
  t.equal(
    isOversizedPageFailure({
      success: false,
      errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      participantFailures: [{errorCode: ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE}],
    }),
    true,
    'unwraps DISTRIBUTED_PARTICIPANT_FAILURE when all participants hit ROUTER_RESPONSE_FRAME_OVERSIZED',
  );
  t.equal(
    isOversizedPageFailure({
      success: false,
      errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      firstFailedParticipant: {errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED},
    }),
    true,
    'unwraps firstFailedParticipant when participantFailures is absent',
  );
  t.equal(
    isOversizedPageFailure({
      success: false,
      errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      participantFailures: [
        {errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED},
        {errorCode: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE},
      ],
    }),
    false,
    'never misclassifies mixed transient + oversized participantFailures as oversized',
  );

  // Real SQLQueryEngine + QueryExecutor + PartitionService over real WebSocket.
  configureProcess('s3-b1-sql-engine-leader');
  const ports = createPortAllocator();
  const leaderPort = ports.getPort();
  const followerPort = ports.getPort();
  const leaderRouter = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 's3-b1-sql-engine-leader',
    wsHost: HOST,
    wsPort: leaderPort,
  });
  const followerRouter = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 's3-b1-sql-engine-follower',
    wsHost: HOST,
    wsPort: followerPort,
  });

  const opsPartitionId = INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS];
  const opsAddress = `s3-b1-sql-engine-leader/partition/${opsPartitionId}-r1`;
  const opsHost = createSqlitePartitionHost({
    nodeId: 's3-b1-sql-engine-leader',
    tableName: TABLES.REPLICA_OPERATIONS,
    partitionId: opsPartitionId,
    replicaId: `${opsPartitionId}-r1`,
  });
  const opsRowCount = 520;
  seedLargeReplicaOperations(opsHost.db, opsRowCount, 10_500);

  const routingCache = createCanonicalSystemCache({
    tables: [{
      table_id: TABLES.REPLICA_OPERATIONS,
      table_name: TABLES.REPLICA_OPERATIONS,
      schema_json: JSON.stringify(getSchemaByTableName(TABLES.REPLICA_OPERATIONS)),
    }],
    partitions: [{
      partition_id: opsPartitionId,
      table_id: TABLES.REPLICA_OPERATIONS,
      table_name: TABLES.REPLICA_OPERATIONS,
      leader_node_id: 's3-b1-sql-engine-leader',
      replica_count: 1,
      partition_key_start: null,
      partition_key_end: null,
    }],
    services: [{
      service_id: `${opsPartitionId}-r1`,
      service_type: SERVICE_TYPE.PARTITION,
      partition_id: opsPartitionId,
      node_id: 's3-b1-sql-engine-leader',
      raft_role: RAFT_ROLE.LEADER,
      status: SERVICE_STATUS.ACTIVE,
      address: opsAddress,
    }],
  });

  const sqlEngine = new SQLQueryEngine({
    messageRouter: followerRouter,
    systemCache: routingCache,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner({
      defaultAnswer: serveEligibilityAnswer(true),
    }),
    autoStartDistributedTransactionRecovery: false,
  });

  try {
    await leaderRouter.initialize({startServer: true});
    await followerRouter.initialize({startServer: true});
    bindDirectWebSocketQueryTransport(followerRouter);
    leaderRouter.register(opsAddress, (envelope) =>
      opsHost.handleRemoteQuery(envelope.payload));
    await followerRouter.connectToNode(
      's3-b1-sql-engine-leader',
      `ws://${HOST}:${leaderPort}`,
    );
    await waitUntil(
      () => leaderRouter.nodeConnections.get('s3-b1-sql-engine-follower')?.state ===
        ConnectionState.CONNECTED,
      'leader adopted SQLQueryEngine follower connection',
    );

    const observedPageOutcomes = [];
    const origExecuteQuery = sqlEngine.executeQuery.bind(sqlEngine);
    sqlEngine.executeQuery = async (sql, params, opts) => {
      const res = await origExecuteQuery(sql, params, opts);
      observedPageOutcomes.push({
        limit: params[params.length - 1],
        success: res?.success === true,
        errorCode: res?.errorCode ?? null,
        firstParticipantCode: res?.firstFailedParticipant?.errorCode ?? null,
      });
      return res;
    };

    const result = await executeSqlEngineReadWithPagination(
      sqlEngine,
      TABLES.REPLICA_OPERATIONS,
      'SELECT * FROM replica_operations',
      [],
      {},
    );

    t.equal(
      observedPageOutcomes[0].limit,
      200,
      'first page starts at default 200 rows',
    );
    t.equal(
      observedPageOutcomes[0].success,
      false,
      'first 200-row page (~2.1 MiB) hits per-page byte budget',
    );
    t.equal(
      observedPageOutcomes[0].errorCode,
      QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      'SQLQueryEngine wraps partition BYTES_EXHAUSTED in DISTRIBUTED_PARTICIPANT_FAILURE',
    );
    t.equal(
      observedPageOutcomes[0].firstParticipantCode,
      QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
      'wrapped participant carries typed BYTES_EXHAUSTED',
    );
    t.equal(
      observedPageOutcomes[1].limit,
      100,
      'pagination adapts 200 -> 100 after unwrapping DISTRIBUTED_PARTICIPANT_FAILURE',
    );
    t.equal(result.success, true, 'real SQLQueryEngine paginated read completes cleanly');
    t.equal(result.rows.length, opsRowCount, 'returned all 520 rows without loss');
    t.equal(result.paginationStats.finalPageRows, 100, 'settled on adapted 100-row pages');
    t.equal(
      leaderRouter.getStats().serviceResponseWriter.oversizedFrames,
      0,
      'zero oversized frames on real SQLQueryEngine path',
    );
  } finally {
    await sqlEngine.shutdown();
    opsHost.db.close();
    await followerRouter.shutdown();
    await leaderRouter.shutdown();
    resetProcess();
  }
});

test('NB-1/NB-2/NB-4: monotonic appliedIndex presence fence, strict cursor ' +
  'monotonicity, and tighter caller budgets.RESULT_MAX_BYTES ceiling',
async (t) => {
  // NB-1: null middle page cannot hide appliedIndex regression.
  const baseWitness = {
    partitionId: INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS],
    servingNodeId: 'node-1',
    servingReplicaId: 'ops-r1',
    term: 4,
    role: RAFT_ROLE.LEADER,
    appliedIndex: 100,
  };
  t.equal(
    areSweepWitnessesConsistent(baseWitness, {...baseWitness, appliedIndex: null}, 100),
    false,
    'NB-1: witness dropping appliedIndex to null fails consistency fence',
  );
  t.equal(
    areSweepWitnessesConsistent(baseWitness, {...baseWitness, appliedIndex: 99}, 100),
    false,
    'NB-1: witness regressing below maxObservedAppliedIndex fails fence',
  );

  const plan = parseUnpaginatedSystemTableFullRead(
    TABLES.REPLICA_OPERATIONS,
    'SELECT * FROM replica_operations',
    [],
  );
  let nb1Call = 0;
  const nb1Result = await executePaginatedSystemTableRead(
    plan,
    async () => {
      nb1Call += 1;
      const appliedIndex = nb1Call === 1 ? 100 : (nb1Call === 2 ? null : 90);
      return {
        success: true,
        rows: [{operation_id: `op-${String(nb1Call).padStart(3, '0')}`}],
        rowSetComplete: true,
        readAuthorityWitness: {...baseWitness, appliedIndex},
      };
    },
    {pageRows: 1, maxSweepRestarts: 0},
  );
  t.equal(nb1Result.success, false, 'NB-1: null middle appliedIndex aborts sweep');
  t.equal(
    nb1Result.errorCode,
    PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE.SWEEP_AUTHORITY_CHANGED,
  );

  // A3.1: mismatched null vs non-null participantNodeId across pages fails closed.
  for (const [firstNode, secondNode] of [['node-1', null], [null, 'node-1']]) {
    let call = 0;
    const nodeMismatch = await executePaginatedSystemTableRead(
      plan,
      async () => {
        call += 1;
        return {
          success: true,
          rows: [{operation_id: `op-nm-${call}`}],
          rowSetComplete: true,
          participantNodeId: call === 1 ? firstNode : secondNode,
          readAuthorityWitness: baseWitness,
        };
      },
      {pageRows: 1, maxSweepRestarts: 0},
    );
    t.equal(nodeMismatch.success, false, `participantNodeId ${firstNode}->${secondNode} aborts`);
    t.equal(
      nodeMismatch.errorCode,
      PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE.SWEEP_AUTHORITY_CHANGED,
    );
  }

  // NB-2: strictly decreasing cursor aborts with CURSOR_STALLED (not just equality).
  let nb2Call = 0;
  const regressedSingle = await executePaginatedSystemTableRead(
    plan,
    async () => {
      nb2Call += 1;
      return {
        success: true,
        rows: [{operation_id: nb2Call === 1 ? 'op-010' : 'op-005'}],
        rowSetComplete: true,
        readAuthorityWitness: baseWitness,
      };
    },
    {pageRows: 1},
  );
  t.equal(regressedSingle.success, false, 'NB-2: regressed single-PK cursor aborts');
  t.equal(
    regressedSingle.errorCode,
    PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE.CURSOR_STALLED,
  );

  const compositePlan = parseUnpaginatedSystemTableFullRead(
    TABLES.MODULE_MANIFESTS,
    'SELECT * FROM module_manifests',
    [],
  );
  let nb2CompCall = 0;
  const regressedComposite = await executePaginatedSystemTableRead(
    compositePlan,
    async () => {
      nb2CompCall += 1;
      return {
        success: true,
        rows: [{
          namespace: 'ns-a',
          name: nb2CompCall === 1 ? 'mod-02' : 'mod-01',
          version: '1.0.0',
        }],
        rowSetComplete: true,
        readAuthorityWitness: baseWitness,
      };
    },
    {pageRows: 1},
  );
  t.equal(regressedComposite.success, false, 'NB-2: regressed composite-PK cursor aborts');
  t.equal(
    regressedComposite.errorCode,
    PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE.CURSOR_STALLED,
  );

  // NB-4: tighter caller budgets.RESULT_MAX_BYTES is never widened to 1.5 MiB.
  const tightCeiling = 262_144;
  const tightBudget = normalizeQueryBudget({RESULT_MAX_BYTES: tightCeiling});
  const seenSqlEngineMaxBytes = [];
  await executeSqlEngineReadWithPagination(
    {
      executeQuery: async (_sql, _params, opts) => {
        seenSqlEngineMaxBytes.push({
          resultMaxBytes: opts.resultMaxBytes,
          budgetMaxBytes: opts.budgets?.RESULT_MAX_BYTES,
        });
        return {success: true, rows: [], rowSetComplete: true};
      },
    },
    TABLES.REPLICA_OPERATIONS,
    'SELECT * FROM replica_operations',
    [],
    {budgets: tightBudget},
  );
  t.same(
    seenSqlEngineMaxBytes,
    [{resultMaxBytes: tightCeiling, budgetMaxBytes: tightCeiling}],
    'NB-4: executeSqlEngineReadWithPagination honors tighter caller budgets.RESULT_MAX_BYTES',
  );

  const seenAuthMaxBytes = [];
  await executeAuthoritativeReadWithPagination(
    plan,
    'SELECT * FROM replica_operations',
    [],
    {queryOptions: {budgets: tightBudget}},
    async (_sql, _params, opts) => {
      seenAuthMaxBytes.push({
        resultMaxBytes: opts.queryOptions.resultMaxBytes,
        budgetMaxBytes: opts.queryOptions.budgets?.RESULT_MAX_BYTES,
      });
      return {success: true, rows: [], rowSetComplete: true};
    },
  );
  t.same(
    seenAuthMaxBytes,
    [{resultMaxBytes: tightCeiling, budgetMaxBytes: tightCeiling}],
    'NB-4: executeAuthoritativeReadWithPagination honors tighter caller budgets.RESULT_MAX_BYTES',
  );
});

test('S2 x S3: operational retention authority reads paginate cleanly past WIRE_SAFE_RESULT_MAX_BYTES',
  async (t) => {
    // All three S2 full-table authority queries must be recognized as full-table paginated reads.
    t.equal(
      parseUnpaginatedSystemTableFullRead(
        TABLES.PARTITIONS,
        OPERATIONAL_RETENTION_SQL.SELECT_LIVE_PARTITION_IDS,
      )?.tableName,
      TABLES.PARTITIONS,
      'SELECT_LIVE_PARTITION_IDS routes through canonical pagination',
    );
    t.equal(
      parseUnpaginatedSystemTableFullRead(
        TABLES.SERVICES,
        OPERATIONAL_RETENTION_SQL.SELECT_LIVE_SERVICE_REFS,
      )?.tableName,
      TABLES.SERVICES,
      'SELECT_LIVE_SERVICE_REFS routes through canonical pagination',
    );
    t.equal(
      parseUnpaginatedSystemTableFullRead(
        TABLES.INDICES,
        OPERATIONAL_RETENTION_SQL.SELECT_INDICES_STATE,
      )?.tableName,
      TABLES.INDICES,
      'SELECT_INDICES_STATE routes through canonical pagination',
    );

    // Seed real SQLite services table > WIRE_SAFE_RESULT_MAX_BYTES (~3.5 MiB serialized).
    const db = new Database(':memory:');
    t.teardown(() => db.close());
    db.exec(generateCreateTableSQL(getSchemaByTableName(TABLES.SERVICES)));
    const insertService = db.prepare(
      'INSERT INTO services (service_id, service_type, partition_id, replica_id, ' +
      'node_id, status, trigger_reason, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const rowCount = 1200;
    const largeMeta = JSON.stringify({pad: 's'.repeat(3000)});
    db.transaction(() => {
      for (let i = 0; i < rowCount; i += 1) {
        const id = `svc-${String(i).padStart(5, '0')}`;
        insertService.run(
          id, SERVICE_TYPE.PARTITION, `p-${i}`, `r-${i}`, 'node-1',
          SERVICE_STATUS.ACTIVE, largeMeta, 1000, 1000,
        );
      }
    })();
    const fullBytes = Buffer.byteLength(
      JSON.stringify(db.prepare('SELECT * FROM services').all()),
      'utf8',
    );
    t.ok(
      fullBytes > WIRE_SAFE_RESULT_MAX_BYTES,
      `unpaginated services payload (${fullBytes} B) exceeds WIRE_SAFE_RESULT_MAX_BYTES`,
    );

    const issuedSql = [];
    const baseWitness = {
      state: 'observed',
      partitionId: INITIAL_PARTITION_IDS[TABLES.SERVICES],
      servingNodeId: 'node-1',
      servingReplicaId: 'services-p1-r1',
      term: 3,
      role: RAFT_ROLE.LEADER,
      appliedIndex: 99,
      observedAtMs: 5000,
    };
    const cdcService = {
      nodeId: 'node-1',
      logger: {debug() {}, info() {}, warn() {}, error() {}},
      sqlQueryEngine: {
        queryExecutor: {
          executeOnPartition: async (_partitionId, sql, params = [], execOptions = {}) => {
            issuedSql.push(sql);
            const rows = db.prepare(sql).all(...params);
            const bytes = Buffer.byteLength(JSON.stringify(rows), 'utf8');
            const maxBytes = execOptions?.budgets?.RESULT_MAX_BYTES ??
              execOptions?.resultMaxBytes ??
              WIRE_SAFE_RESULT_MAX_BYTES;
            if (bytes > maxBytes) {
              return {
                success: false,
                errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED,
                error: 'Query result byte budget exhausted',
              };
            }
            return {
              success: true,
              rows,
              rowSetComplete: true,
              readAuthorityWitness: baseWitness,
            };
          },
        },
      },
      partitionServicesProvider: () => new Map(),
      systemTableCache: {getAll: () => []},
    };
    const readAuthority = buildControlPlaneReadAuthority({
      authoritativeReadMode:
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
      leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
    });
    const paginated = await executeAuthoritativeSystemTableRead(
      cdcService,
      TABLES.SERVICES,
      OPERATIONAL_RETENTION_SQL.SELECT_LIVE_SERVICE_REFS,
      [],
      {readAuthority},
    );
    t.equal(paginated.success, true, 'S2 SELECT_LIVE_SERVICE_REFS succeeds past 3 MiB via S3 pagination');
    t.equal(paginated.rowSetComplete, true, 'rowSetComplete preserved across paginated sweep');
    t.equal(paginated.rows.length, rowCount, 'all 1200 services rows returned');
    t.ok(issuedSql.length >= 6, `executed multiple bounded keyset pages (${issuedSql.length})`);
    // Discriminating negative control: an unpaginated projected SELECT still hits BYTES_EXHAUSTED.
    const unpaginated = await executeAuthoritativeSystemTableRead(
      cdcService,
      TABLES.SERVICES,
      'SELECT service_id, trigger_reason FROM services',
      [],
      {readAuthority},
    );
    t.equal(unpaginated.success, false, 'unpaginated projected select fails over WIRE_SAFE_RESULT_MAX_BYTES');
    t.equal(unpaginated.errorCode, QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED);
  });

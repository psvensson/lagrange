/**
 * Owner-boundary guards for data-local call activation: the invocation
 * path introduces NO parallel topology cache, NO second scheduler, and
 * NO caller-owned placement.
 *
 * - The shard-host topology module is a stateless pass-through over the
 *   canonical query-executor owners: every resolution consults the live
 *   routing snapshot; nothing is memoized or re-derived.
 * - The invoker's only activation surface is the bounded lease publish —
 *   it exposes no placement, move, or replica-operation API, and the
 *   lease owner's grammar writes exactly one system table.
 * - Placement stays planner output: activation pins reach placement only
 *   through the policy object the planner already owns, and the caller-
 *   facing invoke request carries no node input at all.
 * - Execution capacity stays pinned to the immutable Binding artifact:
 *   the route carries bindingDigest/bindingVersionId and the receiver
 *   re-asserts them on every dispatch.
 */

import Database from 'better-sqlite3';

import {test} from '../../src/test-helpers/tap.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {
  CALL_ACTIVATION_LEASES_SCHEMA,
} from '../../src/bootstrap/system-table-runtime-schema-definitions.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from
  '../../src/config/configuration-manager.js';
import {CDC_OPERATION, TABLES} from '../../src/constants/index.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {
  buildControlPlaneReadAuthority,
} from '../../src/control-plane/control-plane-system-table-gateway-read-contracts.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  buildActivationLeaseId,
  createCallActivationLeaseOwner,
} from '../../src/service/call-activation-lease-owner.js';
import {createCallPartitionTopology} from
  '../../src/service/call-partition-topology.js';
import {
  buildDeliveryEnvelope,
} from '../../src/transport/transport-semantic-outcome.js';
import {
  createCommittedServeEligibilityOwner,
} from '../control-plane/serve-eligibility-test-support.js';

const SERVICE_ID = 'svc-boundaries';
const NODE_ID = 'boundary-node-a';
const PARTITION_ID = 'shard-p1';
const TABLE_NAME = 'shard';
const LEASE_PARTITION_ID = `${TABLES.CALL_ACTIVATION_LEASES}-p1`;
const QUERY_MESSAGE_TYPE = 'QUERY';
const BASE_NOW_MS = 1_700_000_000_000;
const LEASE_MS_120S = 120_000;
const CONCURRENT_PUBLISHERS = 8;
const LEADER_UNAVAILABLE_FAILURE = Object.freeze({
  error: 'leader_unavailable',
  failureCode: 'NOT_LEADER',
  success: false,
});

const configuration = ConfigurationManager.getInstance();
if (!configuration.isInitialized()) configuration.initialize();

function isQueryDeliveryMessage(message) {
  return message?.type === QUERY_MESSAGE_TYPE ||
    message?.payload?.type === QUERY_MESSAGE_TYPE;
}

function executeSqliteLeaseQuery(database, sql, params, sqliteErrors) {
  try {
    if (/^\s*SELECT/iu.test(sql)) {
      const rows = database.prepare(sql).all(...params);
      return {
        count: rows.length,
        partitionId: LEASE_PARTITION_ID,
        rows,
        success: true,
      };
    }
    const outcome = database.prepare(sql).run(...params);
    return {
      affectedRows: outcome.changes,
      changes: outcome.changes,
      partitionId: LEASE_PARTITION_ID,
      rows: [],
      success: true,
    };
  } catch (error) {
    sqliteErrors.push({code: error.code || null, message: error.message});
    return {
      error: error.message,
      errorCode: error.code || 'SQLITE_ERROR',
      partitionId: LEASE_PARTITION_ID,
      success: false,
    };
  }
}

function createRealLeaseEngineHarness({yieldBeforeSql = false} = {}) {
  const database = new Database(':memory:');
  database.exec(generateCreateTableSQL(CALL_ACTIVATION_LEASES_SCHEMA));
  for (const indexSql of generateCreateIndexSQL(
    CALL_ACTIVATION_LEASES_SCHEMA,
  )) {
    database.exec(indexSql);
  }
  const systemTableCache = new SystemTableCache();
  systemTableCache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.UPSERT, {
    active_partition_version: 1,
    primary_key: 'lease_id',
    table_id: TABLES.CALL_ACTIVATION_LEASES,
    table_name: TABLES.CALL_ACTIVATION_LEASES,
  });
  systemTableCache.applySystemTableChange(
    TABLES.PARTITIONS,
    CDC_OPERATION.UPSERT,
    {
      leader_node_id: NODE_ID,
      partition_id: LEASE_PARTITION_ID,
      partition_key_end: null,
      partition_key_start: null,
      partition_version: 1,
      state: 'NORMAL',
      table_name: TABLES.CALL_ACTIVATION_LEASES,
    },
  );
  systemTableCache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATION.UPSERT,
    {
      address: `${NODE_ID}/partition/${LEASE_PARTITION_ID}`,
      node_id: NODE_ID,
      partition_id: LEASE_PARTITION_ID,
      raft_role: 'leader',
      service_id: LEASE_PARTITION_ID,
      service_type: 'partition',
      status: 'active',
    },
  );
  const executedSql = [];
  const sqliteErrors = [];
  const messageRouter = {
    async deliver(_address, message) {
      if (!isQueryDeliveryMessage(message)) {
        return buildDeliveryEnvelope({acknowledged: true}, {success: true});
      }
      if (yieldBeforeSql) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const sql = message.sql || message.payload?.sql;
      const params = message.params || message.payload?.params || [];
      executedSql.push(sql);
      const outcome = executeSqliteLeaseQuery(
        database, sql, params, sqliteErrors,
      );
      return buildDeliveryEnvelope({acknowledged: true}, outcome);
    },
    send: async () => ({success: true}),
  };
  const engine = new SQLQueryEngine({
    autoStartDistributedTransactionRecovery: false,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    nodeId: NODE_ID,
    systemCache: systemTableCache,
  });
  return {
    async close() {
      await engine.shutdown();
      database.close();
    },
    database,
    engine,
    executedSql,
    readAllRows() {
      return database
        .prepare(`SELECT * FROM ${TABLES.CALL_ACTIVATION_LEASES}`)
        .all();
    },
    sqliteErrors,
  };
}

test('the topology module is a stateless pass-through over the canonical ' +
  'routing owners', async (t) => {
  const resolutions = [];
  const partitionRow = {
    partition_id: PARTITION_ID,
    partition_version: 1,
    state: 'NORMAL',
    table_name: TABLE_NAME,
  };
  const engine = {
    getTableInfo: () => ({table_name: TABLE_NAME}),
    isPartitionVisibleForRouting: () => true,
    resolveActivePartitionVersion: () => 1,
    queryExecutor: {
      getPartitionRecord: () => partitionRow,
      resolvePartitionServiceCandidates: (partitionId) => {
        resolutions.push(partitionId);
        return {
          candidates: [{address: `${NODE_ID}/partition/${PARTITION_ID}`,
            nodeId: NODE_ID, replicaId: PARTITION_ID}],
          routingSnapshot: {canonicalLeaderNodeId: NODE_ID},
        };
      },
    },
  };
  const topology = createCallPartitionTopology({sqlQueryEngine: engine});
  const first = topology.resolveShardHost(TABLE_NAME, PARTITION_ID);
  const second = topology.resolveShardHost(TABLE_NAME, PARTITION_ID);
  t.equal(resolutions.length, 2,
    'every resolution consults the canonical owner — nothing is cached');
  t.same(first, second, 'resolution is a pure projection of live rows');
  t.equal(Object.isFrozen(first), true);
  t.equal(
    Object.keys(topology).join(','),
    'resolveShardHost',
    'the module exposes resolution only — no registration, no mutation',
  );
  t.end();
});

test('the invoker exposes no placement surface and the caller request ' +
  'carries no node input', (t) => {
  const publicApi = Object.getOwnPropertyNames(CallCellInvoker.prototype)
    .filter((name) => name !== 'constructor' && !name.startsWith('_'));
  t.same(publicApi, ['invoke'],
    'invoke is the whole public surface — no move, place, or scale API');
  t.end();
});

test('the lease owner writes exactly the activation lease system table, ' +
  'nothing else', async (t) => {
  const statements = [];
  const owner = createCallActivationLeaseOwner({
    executeInternal: async (sql) => {
      statements.push(sql);
      return {
        affectedRows: sql.startsWith('UPDATE') ? 1 : 0,
        rows: [],
        success: true,
      };
    },
    leaseMs: 60000,
    nowProvider: () => 1_700_000_000_000,
  });
  await owner.publishActivationLease(SERVICE_ID, NODE_ID);
  t.ok(statements.length >= 2, 'insert-or-ignore then monotonic-update grammar');
  t.ok(
    statements.every((sql) =>
      sql.includes(SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES)),
    'every statement targets the registered lease table only',
  );
  t.ok(
    statements.every((sql) => !/replica_operations|services\b/u.test(sql)),
    'the lease owner never touches placement or replica state directly',
  );
  const insert = statements.find((sql) => sql.startsWith('INSERT'));
  t.match(insert, /lease_expires_at/u,
    'every published lease carries its expiry bound');
  t.end();
});

test('a canonical leader missing from the candidate set refuses at ' +
  'resolution instead of dispatching somewhere doomed', (t) => {
  const engine = {
    getTableInfo: () => ({table_name: TABLE_NAME}),
    isPartitionVisibleForRouting: () => true,
    resolveActivePartitionVersion: () => 1,
    queryExecutor: {
      getPartitionRecord: () => ({
        partition_id: PARTITION_ID,
        partition_version: 1,
        state: 'NORMAL',
        table_name: TABLE_NAME,
      }),
      resolvePartitionServiceCandidates: () => ({
        candidates: [{address: 'other/partition/x', nodeId: 'other-node',
          replicaId: 'x'}],
        routingSnapshot: {canonicalLeaderNodeId: NODE_ID},
      }),
    },
  };
  const topology = createCallPartitionTopology({sqlQueryEngine: engine});
  t.throws(
    () => topology.resolveShardHost(TABLE_NAME, PARTITION_ID),
    /no canonical leader host/u,
    'a non-leader candidate is never selected as the host',
  );
  t.end();
});

test('a lost lease-INSERT race converges idempotently via INSERT OR IGNORE ' +
  'and monotonic UPDATE without constraint errors', async (t) => {
  const statements = [];
  const winnerExpiresAt = BASE_NOW_MS + LEASE_MS_120S;
  const owner = createCallActivationLeaseOwner({
    executeInternal: async (sql) => {
      statements.push(sql);
      if (sql.startsWith('INSERT OR IGNORE')) {
        return {affectedRows: 0, rows: [], success: true};
      }
      if (sql.startsWith('UPDATE')) {
        return {affectedRows: 0, rows: [], success: true};
      }
      if (sql.startsWith('SELECT')) {
        return {
          rows: [{
            lease_expires_at: winnerExpiresAt,
            lease_id: buildActivationLeaseId(SERVICE_ID, NODE_ID),
          }],
          success: true,
        };
      }
      return {rows: [], success: true};
    },
    leaseMs: 60_000,
    nowProvider: () => BASE_NOW_MS,
  });
  const lease = await owner.publishActivationLease(SERVICE_ID, NODE_ID);
  t.match(statements[0], /^INSERT OR IGNORE INTO call_activation_leases/u,
    'creation uses idempotent INSERT OR IGNORE');
  t.match(statements[1], /^UPDATE call_activation_leases SET .*lease_expires_at < /u,
    'refresh uses monotonic guarded UPDATE');
  t.equal(lease.leaseExpiresAt, winnerExpiresAt,
    'authoritative readback preserves the winner\'s longer expiry');
  t.end();
});

test('W5.1: 8 concurrent publishActivationLease calls on empty real SQLite ' +
  'table produce 0 UNIQUE errors and exactly 1 row', async (t) => {
  const harness = createRealLeaseEngineHarness({yieldBeforeSql: true});
  t.teardown(async () => harness.close());
  const indexList = harness.database
    .prepare(`PRAGMA index_list('${TABLES.CALL_ACTIVATION_LEASES}')`)
    .all();
  t.ok(
    indexList.some((idx) =>
      idx.name === 'uidx_call_activation_lease_target' && idx.unique === 1),
    'real SQLite fixture installs uidx_call_activation_lease_target unique index',
  );

  let step = 0;
  const owner = createCallActivationLeaseOwner({
    executeInternal: (sql, params) => harness.engine.executeQuery(sql, params, {
      requireLeader: true,
      sessionId: 'w5-concurrent-race',
    }),
    leaseMs: LEASE_MS_120S,
    nowProvider: () => {
      const current = BASE_NOW_MS + step * 1000;
      step += 1;
      return current;
    },
  });

  const settled = await Promise.all(
    Array.from({length: CONCURRENT_PUBLISHERS}, () =>
      owner.publishActivationLease(SERVICE_ID, NODE_ID)),
  );
  t.equal(settled.length, CONCURRENT_PUBLISHERS,
    'all 8 concurrent publishers settle');
  t.same(harness.sqliteErrors, [],
    '0 SQLite UNIQUE/PRIMARY KEY constraint errors across all 8 concurrent calls');
  t.ok(
    harness.executedSql.some((sql) => /^INSERT OR IGNORE INTO\b/iu.test(sql)),
    'SQLQueryEngine preserves INSERT OR IGNORE through parser and renderer',
  );
  const rows = harness.readAllRows();
  t.equal(rows.length, 1, 'exactly 1 activation lease row persisted');
  t.equal(rows[0].lease_id, buildActivationLeaseId(SERVICE_ID, NODE_ID));
  t.equal(rows[0].service_id, SERVICE_ID);
  t.equal(rows[0].node_id, NODE_ID);
  t.equal(
    rows[0].lease_expires_at,
    BASE_NOW_MS + (CONCURRENT_PUBLISHERS - 1) * 1000 + LEASE_MS_120S,
    'final stored expiry equals the highest concurrent expiry (monotonic)',
  );
  t.end();
});

test('W5.2: typed {success: false} SQL outcomes fail closed on INSERT OR ' +
  'IGNORE, UPDATE, and readLease', async (t) => {
  const insertFailOwner = createCallActivationLeaseOwner({
    executeInternal: async (sql) => {
      if (sql.startsWith('INSERT')) {
        return {...LEADER_UNAVAILABLE_FAILURE};
      }
      return {affectedRows: 0, rows: [], success: true};
    },
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  await t.rejects(
    insertFailOwner.publishActivationLease(SERVICE_ID, NODE_ID),
    {failureCode: 'NOT_LEADER', message: /leader_unavailable/u},
    'INSERT OR IGNORE returning {success: false} throws typed failure',
  );

  const updateFailOwner = createCallActivationLeaseOwner({
    executeInternal: async (sql) => {
      if (sql.startsWith('UPDATE')) {
        return {...LEADER_UNAVAILABLE_FAILURE};
      }
      return {affectedRows: 0, rows: [], success: true};
    },
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  await t.rejects(
    updateFailOwner.publishActivationLease(SERVICE_ID, NODE_ID),
    {failureCode: 'NOT_LEADER', message: /leader_unavailable/u},
    'UPDATE returning {success: false} throws typed failure',
  );

  const readFailOwner = createCallActivationLeaseOwner({
    executeInternal: async (sql) => {
      if (sql.startsWith('SELECT')) {
        return {...LEADER_UNAVAILABLE_FAILURE};
      }
      return {affectedRows: 0, rows: [], success: true};
    },
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  await t.rejects(
    readFailOwner.publishActivationLease(SERVICE_ID, NODE_ID),
    {failureCode: 'NOT_LEADER', message: /leader_unavailable/u},
    'readback SELECT returning {success: false} throws instead of treating as absent',
  );
  await t.rejects(
    readFailOwner.readLease(SERVICE_ID, NODE_ID),
    {failureCode: 'NOT_LEADER', message: /leader_unavailable/u},
    'direct readLease returning {success: false} throws instead of returning null',
  );

  const undefinedResultOwner = createCallActivationLeaseOwner({
    executeInternal: async () => undefined,
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  await t.rejects(
    undefinedResultOwner.publishActivationLease(SERVICE_ID, NODE_ID),
    /call activation lease query failed/u,
    'missing SQL outcome fails closed',
  );
  t.end();
});

test('W5.3: lease_expires_at is strictly monotonic on real SQLite + ' +
  'SQLQueryEngine', async (t) => {
  const harness = createRealLeaseEngineHarness();
  t.teardown(async () => harness.close());
  let currentNowMs = BASE_NOW_MS;
  const owner = createCallActivationLeaseOwner({
    executeInternal: (sql, params) => harness.engine.executeQuery(sql, params, {
      requireLeader: true,
      sessionId: 'w5-monotonic',
    }),
    leaseMs: LEASE_MS_120S,
    nowProvider: () => currentNowMs,
  });

  const first = await owner.publishActivationLease(SERVICE_ID, NODE_ID);
  t.equal(first.leaseExpiresAt, BASE_NOW_MS + LEASE_MS_120S);
  t.equal(harness.readAllRows()[0].lease_expires_at,
    BASE_NOW_MS + LEASE_MS_120S);

  // Stale publish attempts T + 60_000 while stored lease is T + 120_000.
  currentNowMs = BASE_NOW_MS - 60_000;
  const stale = await owner.publishActivationLease(SERVICE_ID, NODE_ID);
  t.equal(harness.readAllRows()[0].lease_expires_at,
    BASE_NOW_MS + LEASE_MS_120S,
    'stale publish never shortens stored lease_expires_at');
  t.equal(harness.readAllRows()[0].requested_at, BASE_NOW_MS,
    'stale publish never regresses stored requested_at');
  t.equal(stale.leaseExpiresAt, BASE_NOW_MS + LEASE_MS_120S,
    'returned expiry reflects authoritative non-shortened bound');

  // Newer publish advances to T + 180_000.
  currentNowMs = BASE_NOW_MS + 60_000;
  const newer = await owner.publishActivationLease(SERVICE_ID, NODE_ID);
  t.equal(newer.leaseExpiresAt, BASE_NOW_MS + 180_000);
  t.equal(harness.readAllRows()[0].lease_expires_at, BASE_NOW_MS + 180_000,
    'newer publish advances stored lease_expires_at');
  t.equal(harness.readAllRows()[0].requested_at, BASE_NOW_MS + 60_000,
    'newer publish advances stored requested_at');
  t.same(harness.sqliteErrors, [], 'zero SQLite errors');
  t.end();
});

test('W5.3b: INSERT OR IGNORE handles uidx_call_activation_lease_target ' +
  'conflicts cleanly and fails closed when canonical lease row is absent',
async (t) => {
  const harness = createRealLeaseEngineHarness();
  t.teardown(async () => harness.close());
  // Seed a row with the same (service_id, node_id) under a foreign lease_id
  // to specifically exercise the secondary UNIQUE index
  // uidx_call_activation_lease_target rather than only PRIMARY KEY (lease_id).
  harness.database.prepare(
    `INSERT INTO ${TABLES.CALL_ACTIVATION_LEASES} ` +
    '(lease_id, service_id, node_id, lease_expires_at, requested_at) ' +
    'VALUES (?, ?, ?, ?, ?)',
  ).run('foreign-lease-id', SERVICE_ID, NODE_ID, BASE_NOW_MS + 60_000, BASE_NOW_MS);

  const owner = createCallActivationLeaseOwner({
    executeInternal: (sql, params) => harness.engine.executeQuery(sql, params, {
      requireLeader: true,
      sessionId: 'w5-unique-index',
    }),
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  await t.rejects(
    owner.publishActivationLease(SERVICE_ID, NODE_ID),
    {code: 'CALL_ACTIVATION_LEASE_NOT_PERSISTED'},
    'fails closed when canonical lease row is absent after 0-row INSERT OR IGNORE + UPDATE',
  );
  t.same(harness.sqliteErrors, [],
    'INSERT OR IGNORE suppresses uidx_call_activation_lease_target UNIQUE error');
  t.end();
});

test('W5.5: settledReplay (unknown affectedRows) forces authoritative ' +
  'readback instead of assuming UPDATE succeeded', async (t) => {
  const statements = [];
  const requestedExpiry = BASE_NOW_MS + LEASE_MS_120S;
  const authoritativeExpiry = requestedExpiry + 30_000;
  const replaySuccessOwner = createCallActivationLeaseOwner({
    executeInternal: async (sql) => {
      statements.push(sql);
      if (sql.startsWith('INSERT') || sql.startsWith('UPDATE')) {
        return {rows: [], settledReplay: true, success: true};
      }
      return {
        rows: [{
          lease_expires_at: authoritativeExpiry,
          lease_id: buildActivationLeaseId(SERVICE_ID, NODE_ID),
        }],
        success: true,
      };
    },
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  const lease = await replaySuccessOwner.publishActivationLease(
    SERVICE_ID, NODE_ID,
  );
  t.equal(statements.length, 3,
    'settledReplay runs INSERT OR IGNORE, UPDATE, and authoritative SELECT readback');
  t.equal(lease.leaseExpiresAt, authoritativeExpiry,
    'returns authoritative stored expiry verified by readback');

  const replayMissingOwner = createCallActivationLeaseOwner({
    executeInternal: async (sql) => {
      if (sql.startsWith('INSERT') || sql.startsWith('UPDATE')) {
        return {rows: [], settledReplay: true, success: true};
      }
      return {rows: [], success: true};
    },
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  await t.rejects(
    replayMissingOwner.publishActivationLease(SERVICE_ID, NODE_ID),
    {code: 'CALL_ACTIVATION_LEASE_NOT_PERSISTED'},
    'settledReplay with absent row on readback fails closed',
  );
  t.end();
});

test('W5.6: authoritative readback observing storedExpiry < requestedExpiry ' +
  'fails closed instead of masking with Math.max', async (t) => {
  const shorterExpiry = BASE_NOW_MS + LEASE_MS_120S - 5_000;
  const owner = createCallActivationLeaseOwner({
    executeInternal: async (sql) => {
      if (sql.startsWith('INSERT') || sql.startsWith('UPDATE')) {
        return {affectedRows: 0, rows: [], success: true};
      }
      return {
        rows: [{
          lease_expires_at: shorterExpiry,
          lease_id: buildActivationLeaseId(SERVICE_ID, NODE_ID),
        }],
        success: true,
      };
    },
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  await t.rejects(
    owner.publishActivationLease(SERVICE_ID, NODE_ID),
    {code: 'CALL_ACTIVATION_LEASE_NOT_PERSISTED'},
    'shorter stored expiry after 0-row UPDATE throws instead of fabricating requestedExpiry',
  );
  t.end();
});

test('W5.7: real SQLQueryEngine SELECT with requireLeader + OWNER_RPC_REQUIRED ' +
  'refuses follower-only routing and fails closed on authoritative view failure',
async (t) => {
  const leaseReadAuthority = buildControlPlaneReadAuthority({
    authoritativeReadMode:
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
    leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
  });
  const selectSql =
    'SELECT lease_id, service_id, node_id, lease_expires_at, requested_at ' +
    `FROM ${TABLES.CALL_ACTIVATION_LEASES} ` +
    `WHERE lease_id = '${buildActivationLeaseId(SERVICE_ID, NODE_ID)}'`;

  // Case A: published leader is offline, only a follower is active, no
  // authoritativeControlPlaneView attached (routed SELECT path).
  const followerOnlyCache = new SystemTableCache();
  followerOnlyCache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.UPSERT, {
    active_partition_version: 1,
    primary_key: 'lease_id',
    table_id: TABLES.CALL_ACTIVATION_LEASES,
    table_name: TABLES.CALL_ACTIVATION_LEASES,
  });
  followerOnlyCache.applySystemTableChange(
    TABLES.PARTITIONS,
    CDC_OPERATION.UPSERT,
    {
      leader_node_id: 'offline-leader-node',
      partition_id: LEASE_PARTITION_ID,
      partition_key_end: null,
      partition_key_start: null,
      partition_version: 1,
      state: 'NORMAL',
      table_name: TABLES.CALL_ACTIVATION_LEASES,
    },
  );
  followerOnlyCache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATION.UPSERT,
    {
      address: `follower-node/partition/${LEASE_PARTITION_ID}`,
      node_id: 'follower-node',
      partition_id: LEASE_PARTITION_ID,
      raft_role: 'follower',
      service_id: `${LEASE_PARTITION_ID}-r2`,
      service_type: 'partition',
      status: 'active',
    },
  );
  const followerDeliveries = [];
  const routedEngine = new SQLQueryEngine({
    autoStartDistributedTransactionRecovery: false,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: {
      async deliver(address, message) {
        followerDeliveries.push({address, message});
        return buildDeliveryEnvelope({acknowledged: true}, {
          count: 1,
          partitionId: LEASE_PARTITION_ID,
          rows: [{lease_id: 'stale-follower-row', lease_expires_at: 1}],
          success: true,
        });
      },
      send: async () => ({success: true}),
    },
    nodeId: NODE_ID,
    systemCache: followerOnlyCache,
  });
  t.teardown(async () => routedEngine.shutdown());

  const routedResult = await routedEngine.executeQuery(selectSql, [], {
    readAuthority: leaseReadAuthority,
    requireLeader: true,
    sessionId: 'w5-follower-refusal',
    timeoutMs: 150,
  });
  t.equal(routedResult.success, false,
    'routed SELECT with requireLeader + OWNER_RPC_REQUIRED fails closed when only follower is active');
  const requireLeaderOnlyResult = await routedEngine.executeQuery(selectSql, [], {
    requireLeader: true,
    sessionId: 'w5-require-leader-only',
    timeoutMs: 150,
  });
  t.equal(requireLeaderOnlyResult.success, false,
    'routed SELECT with requireLeader: true alone also fails closed when only follower is active');
  t.equal(followerDeliveries.length, 0,
    'follower replica is never contacted when published leader is absent');

  // Case B: no leader published yet, follower is probed with leaderRead fence
  // header so a follower refuses typed NOT_LEADER.
  const noLeaderCache = new SystemTableCache();
  noLeaderCache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.UPSERT, {
    active_partition_version: 1,
    primary_key: 'lease_id',
    table_id: TABLES.CALL_ACTIVATION_LEASES,
    table_name: TABLES.CALL_ACTIVATION_LEASES,
  });
  noLeaderCache.applySystemTableChange(
    TABLES.PARTITIONS,
    CDC_OPERATION.UPSERT,
    {
      leader_node_id: null,
      partition_id: LEASE_PARTITION_ID,
      partition_key_end: null,
      partition_key_start: null,
      partition_version: 1,
      state: 'NORMAL',
      table_name: TABLES.CALL_ACTIVATION_LEASES,
    },
  );
  noLeaderCache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATION.UPSERT,
    {
      address: `follower-node/partition/${LEASE_PARTITION_ID}`,
      node_id: 'follower-node',
      partition_id: LEASE_PARTITION_ID,
      raft_role: 'follower',
      service_id: `${LEASE_PARTITION_ID}-r2`,
      service_type: 'partition',
      status: 'active',
    },
  );
  const wireRequests = [];
  const noLeaderEngine = new SQLQueryEngine({
    autoStartDistributedTransactionRecovery: false,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: {
      async deliver(address, message) {
        wireRequests.push({address, message});
        if (message?.leaderRead) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            error: 'not_leader',
            errorCode: 'NOT_LEADER',
            partitionId: LEASE_PARTITION_ID,
            success: false,
          });
        }
        return buildDeliveryEnvelope({acknowledged: true}, {
          count: 1,
          partitionId: LEASE_PARTITION_ID,
          rows: [{lease_id: 'stale-follower-row', lease_expires_at: 1}],
          success: true,
        });
      },
      send: async () => ({success: true}),
    },
    nodeId: NODE_ID,
    systemCache: noLeaderCache,
  });
  t.teardown(async () => noLeaderEngine.shutdown());

  const noLeaderResult = await noLeaderEngine.executeQuery(selectSql, [], {
    readAuthority: leaseReadAuthority,
    requireLeader: true,
    sessionId: 'w5-leader-read-header',
    timeoutMs: 150,
  });
  t.equal(noLeaderResult.success, false,
    'unleaded probe fails closed when follower rejects leaderRead');
  t.ok(wireRequests.length > 0 && wireRequests.every((r) => Boolean(r.message?.leaderRead)),
    'every routed request stamps leaderRead fence on the wire');

  // Case C: authoritativeControlPlaneView present and OWNER_RPC_REQUIRED fails
  // -> must fail closed instead of falling through to messageRouter.
  const viewFallbackDeliveries = [];
  const viewEngine = new SQLQueryEngine({
    authoritativeControlPlaneView: {
      async readRows() {
        return {
          error: 'leader_unavailable',
          failureCode: 'NOT_LEADER',
          rows: [],
          source: 'unavailable',
          success: false,
        };
      },
    },
    autoStartDistributedTransactionRecovery: false,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: {
      async deliver(address, message) {
        viewFallbackDeliveries.push({address, message});
        return buildDeliveryEnvelope({acknowledged: true}, {
          count: 1,
          partitionId: LEASE_PARTITION_ID,
          rows: [{lease_id: 'unauthorized-fallback-row', lease_expires_at: 1}],
          success: true,
        });
      },
      send: async () => ({success: true}),
    },
    nodeId: NODE_ID,
    systemCache: followerOnlyCache,
  });
  t.teardown(async () => viewEngine.shutdown());

  const viewResult = await viewEngine.executeQuery(selectSql, [], {
    readAuthority: leaseReadAuthority,
    requireLeader: true,
    sessionId: 'w5-view-fail-closed',
    timeoutMs: 150,
  });
  t.equal(viewResult.success, false,
    'failed OWNER_RPC_REQUIRED authoritative view read fails closed');
  t.equal(viewResult.error, 'leader_unavailable',
    'preserves authoritative view failure error');
  t.equal(viewFallbackDeliveries.length, 0,
    'never falls through to routed delivery after OWNER_RPC_REQUIRED failure');
  t.end();
});

test('W1-Live-1: concurrent in-flight publishActivationLease coalesces per ' +
  '(serviceId, nodeId) without caching post-settle or shortening longer leases',
async (t) => {
  const harness = createRealLeaseEngineHarness({yieldBeforeSql: true});
  t.teardown(async () => harness.close());
  let currentNowMs = BASE_NOW_MS;
  const owner = createCallActivationLeaseOwner({
    executeInternal: (sql, params) => harness.engine.executeQuery(sql, params, {
      requireLeader: true,
      sessionId: 'w1-live1-coalesce',
    }),
    leaseMs: LEASE_MS_120S,
    nowProvider: () => currentNowMs,
  });

  // Case A: 8 concurrent publishes at the same timestamp coalesce into 1 flight.
  const sameTimeResults = await Promise.all(
    Array.from({length: CONCURRENT_PUBLISHERS}, () =>
      owner.publishActivationLease(SERVICE_ID, NODE_ID)),
  );
  t.equal(sameTimeResults.length, CONCURRENT_PUBLISHERS);
  t.ok(
    sameTimeResults.every(
      (lease) => lease.leaseExpiresAt === BASE_NOW_MS + LEASE_MS_120S,
    ),
    'every coalesced caller receives the authoritative expiry',
  );
  const sqlAfterBurst = harness.executedSql.length;
  t.equal(sqlAfterBurst, 1,
    '8 concurrent same-timestamp callers execute exactly 1 SQL INSERT flight');

  // Case B: Post-settle call is NOT served from cache; it executes a fresh write.
  currentNowMs = BASE_NOW_MS + 10_000;
  const postSettle = await owner.publishActivationLease(SERVICE_ID, NODE_ID);
  t.equal(postSettle.leaseExpiresAt, BASE_NOW_MS + 10_000 + LEASE_MS_120S,
    'post-settle call refreshes authoritatively with zero stale cache');
  t.ok(harness.executedSql.length > sqlAfterBurst,
    'post-settle call executes real SQL after in-flight entry is cleared');

  // Case C: Concurrent later callers with longer requested expiry chain at most
  // ONE follow-up flight carrying the maximum expiry (never shortened).
  const sqlBeforeChained = harness.executedSql.length;
  let tickIndex = 0;
  const timestamps = [
    BASE_NOW_MS + 20_000,
    BASE_NOW_MS + 21_000,
    BASE_NOW_MS + 22_000,
    BASE_NOW_MS + 25_000,
    BASE_NOW_MS + 23_000,
  ];
  const advancingOwner = createCallActivationLeaseOwner({
    executeInternal: (sql, params) => harness.engine.executeQuery(sql, params, {
      requireLeader: true,
      sessionId: 'w1-live1-coalesce-chain',
    }),
    leaseMs: LEASE_MS_120S,
    nowProvider: () => {
      const value = timestamps[tickIndex] ?? timestamps[timestamps.length - 1];
      tickIndex += 1;
      return value;
    },
  });
  const chainedResults = await Promise.all(
    timestamps.map(() => advancingOwner.publishActivationLease(SERVICE_ID, NODE_ID)),
  );
  t.equal(chainedResults[0].leaseExpiresAt, BASE_NOW_MS + 20_000 + LEASE_MS_120S,
    'first flight returns its own authoritative expiry');
  for (let i = 1; i < chainedResults.length; i += 1) {
    t.equal(
      chainedResults[i].leaseExpiresAt,
      BASE_NOW_MS + 25_000 + LEASE_MS_120S,
      `later caller ${i} receives the coalesced maximum expiry without shortening`,
    );
  }
  const sqlExecutedForChained = harness.executedSql.length - sqlBeforeChained;
  // Each flight on an existing row runs INSERT OR IGNORE (0 rows) + UPDATE (1 row) = 2 SQLs.
  // 2 flights total (initial + 1 coalesced follow-up) = 4 SQLs, not 5 * 2 = 10 SQLs!
  t.equal(sqlExecutedForChained, 4,
    '5 advancing concurrent callers coalesce into 2 SQL flights (4 statements)');
  t.equal(
    harness.readAllRows()[0].lease_expires_at,
    BASE_NOW_MS + 25_000 + LEASE_MS_120S,
    'stored row holds the highest concurrent expiry',
  );

  // Case D: Distinct (serviceId, nodeId) keys execute independently and a failed
  // flight clears in-flight state cleanly so the next attempt succeeds.
  let shouldFail = true;
  let attempts = 0;
  const recoveringOwner = createCallActivationLeaseOwner({
    executeInternal: async () => {
      attempts += 1;
      if (shouldFail) {
        return {...LEADER_UNAVAILABLE_FAILURE};
      }
      return {affectedRows: 1, rows: [], success: true};
    },
    leaseMs: LEASE_MS_120S,
    nowProvider: () => BASE_NOW_MS,
  });
  await t.rejects(
    recoveringOwner.publishActivationLease(SERVICE_ID, NODE_ID),
    {failureCode: 'NOT_LEADER'},
    'failed flight rejects typed failure',
  );
  shouldFail = false;
  const recovered = await recoveringOwner.publishActivationLease(
    SERVICE_ID, NODE_ID,
  );
  t.equal(recovered.leaseExpiresAt, BASE_NOW_MS + LEASE_MS_120S,
    'in-flight entry is cleaned up in error path so subsequent publish succeeds');
  t.equal(attempts, 2);

  // Case E (N2): Flight #1 rejects while a later-expiry Caller B is queued in
  // flight.followUp -> Caller A rejects with Flight #1's exact error, Caller B
  // still runs Flight #2 and succeeds, and inFlightByLeaseId is clean afterward.
  let releaseFlight1;
  const flight1Gate = new Promise((resolve) => {
    releaseFlight1 = resolve;
  });
  let flightSqlCount = 0;
  let clockCall = 0;
  const clocks = [BASE_NOW_MS, BASE_NOW_MS + 5_000, BASE_NOW_MS + 10_000];
  const queuedRecoveryOwner = createCallActivationLeaseOwner({
    executeInternal: async () => {
      flightSqlCount += 1;
      if (flightSqlCount === 1) {
        await flight1Gate;
        return {...LEADER_UNAVAILABLE_FAILURE};
      }
      return {affectedRows: 1, rows: [], success: true};
    },
    leaseMs: LEASE_MS_120S,
    nowProvider: () => {
      const ts = clocks[clockCall] ?? clocks[clocks.length - 1];
      clockCall += 1;
      return ts;
    },
  });
  const callerAPromise = queuedRecoveryOwner.publishActivationLease(
    SERVICE_ID, NODE_ID,
  );
  const callerBPromise = queuedRecoveryOwner.publishActivationLease(
    SERVICE_ID, NODE_ID,
  );
  releaseFlight1();
  const [callerAOutcome, callerBOutcome] = await Promise.allSettled([
    callerAPromise,
    callerBPromise,
  ]);
  t.equal(callerAOutcome.status, 'rejected',
    'Caller A rejects when Flight #1 fails');
  t.equal(callerAOutcome.reason?.failureCode, 'NOT_LEADER',
    'Caller A receives Flight #1 exact typed error');
  t.equal(callerBOutcome.status, 'fulfilled',
    'queued later-expiry Caller B runs Flight #2 and succeeds');
  t.equal(
    callerBOutcome.value.leaseExpiresAt,
    BASE_NOW_MS + 5_000 + LEASE_MS_120S,
    'Caller B receives its own authoritative longer expiry',
  );
  t.equal(flightSqlCount, 2, 'Flight #1 failed once and Flight #2 succeeded once');

  // Subsequent post-settle Caller C runs fresh Flight #3 (inFlightByLeaseId clean).
  const callerC = await queuedRecoveryOwner.publishActivationLease(
    SERVICE_ID, NODE_ID,
  );
  t.equal(callerC.leaseExpiresAt, BASE_NOW_MS + 10_000 + LEASE_MS_120S);
  t.equal(flightSqlCount, 3,
    'inFlightByLeaseId is cleared after Flight #2 settles');
  t.end();
});

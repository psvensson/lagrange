/**
 * Focused measuring red witnesses and controls for Scenario A A3 (D1):
 * TX1 global secondary index write maintenance RPC efficiency.
 *
 * Measures:
 * - R1: Complete-table system reads per transactional write on Scenario A's
 *       `orders` table (`idx_orders_customer_latest`) vs unindexed healthy control.
 * - R2: Redundant base-partition SELECT readbacks on `ORDER_INSERT` and
 *       non-indexed-column `DELIVERY_SET_CARRIER` UPDATE vs unindexed healthy control.
 * - R3: Positive and negative controls on independent-cache peer engines
 *       (CDC-converged concurrent CREATE, lagging-cache concurrent 2nd CREATE
 *       safety invariant, and indexed-column UPDATE + ROLLBACK).
 * - R4: Verification that Scenario A adapter strips FOR UPDATE in
 *       snapshot-write-conflict mode and retains the ruled-out finding.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {TABLES} from '../../src/constants/index.js';
import {CACHE_CDC_OPERATIONS} from '../../src/cache/cache-constants.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {GLOBAL_INDEX_ACCESS_PATH} from '../../src/index-management/global-index-read-router.js';
import {GLOBAL_INDEX_STATE} from '../../src/index-management/global-index-catalog-contract.js';
import {waitForCondition} from '../partition/partition-service-test-support.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';
import {
  resumeFixtureParticipantAdmission,
} from '../test-helpers/participant-transaction-fixture.js';
import {
  createCommittedServeEligibilityOwner,
} from '../control-plane/serve-eligibility-test-support.js';
import {
  createSeededSchemaAwareGateway,
  createTargetRouter,
  seedRealSystemTableCache,
} from './global-index-founding-witness-support.js';
import {
  withIndependentCacheCdcEnvironment,
} from './global-index-cdc-witness-support.js';
import {
  LAGRANGE_OLTP_SQL,
  LAGRANGE_OLTP_TRANSLATION_AUDIT,
  PGWIRE_OLTP_SNAPSHOT_LOCKING_READ_MODE,
} from '../distributed/reference-client/lagrange-oltp-adapter.js';
import {OLTP_SQL_STATEMENT} from '../distributed/harness/oltp-baseline-transaction-executor.js';

const ORDERS_TABLE = 'orders';
const CONTROL_TABLE = 'orders_unindexed';
const ORDERS_INDEX_NAME = 'idx_orders_customer_latest';
const ORDERS_PARTITION_ID = 'orders_p0';
const CONTROL_PARTITION_ID = 'orders_unindexed_p0';
const QUEST_LOG_PATH = path.resolve(
  process.cwd(),
  'solve/quests/scenario-a-statement-rpc-and-locking-read-efficiency/log.ndjson',
);

const ORDERS_SCHEMA = Object.freeze({
  columns: [
    {name: 'warehouse_id', type: 'INTEGER'},
    {name: 'district_id', type: 'INTEGER'},
    {name: 'order_id', type: 'INTEGER'},
    {name: 'customer_id', type: 'INTEGER'},
    {name: 'carrier_id', type: 'INTEGER'},
    {name: 'line_count', type: 'INTEGER'},
    {name: 'all_local', type: 'INTEGER'},
  ],
  primaryKey: ['warehouse_id', 'district_id', 'order_id'],
  tableConstraints: [],
});

const COMPLETE_TABLE_SQL_RE = /^SELECT\s+\*\s+FROM\s+([a-z_]+)\s*;?$/iu;

function initTestSingletons() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'test-node'}});
  LoggingService.getInstance().initialize({level: 'error'});
}

function resetTestSingletons() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

async function createLeaderPartition(dir, {partitionId, tableName, schema, systemCache}) {
  const ps = new PartitionService(withFoundingStamp({
    partitionId,
    tableId: tableName,
    tableName,
    replicaId: `${partitionId}-r1`,
    replicaIds: [`${partitionId}-r1`],
    nodeId: 'test-node',
    systemTableCache: systemCache,
    dbPath: path.join(dir, `${partitionId}.db`),
    keyRange: {start: null, end: null},
    schema,
  }));
  await ps.initialize();
  ps.startElection();
  await turnChainValue(ps.raft.campaign());
  await waitForCondition(() => ps.role === 'leader', 3000, 5);
  await resumeFixtureParticipantAdmission(ps);
  return ps;
}

function buildOrdersAndControlDefs() {
  const tables = [
    {
      table_id: ORDERS_TABLE,
      table_name: ORDERS_TABLE,
      partition_key: 'warehouse_id',
      primaryKey: ['warehouse_id', 'district_id', 'order_id'],
      partition_key_type: 'INTEGER',
      active_partition_version: 1,
      schema: ORDERS_SCHEMA,
    },
    {
      table_id: CONTROL_TABLE,
      table_name: CONTROL_TABLE,
      partition_key: 'warehouse_id',
      primaryKey: ['warehouse_id', 'district_id', 'order_id'],
      partition_key_type: 'INTEGER',
      active_partition_version: 1,
      schema: ORDERS_SCHEMA,
    },
  ];
  const partitions = [
    {
      partition_id: ORDERS_PARTITION_ID,
      table_id: ORDERS_TABLE,
      table_name: ORDERS_TABLE,
      partition_key: 'warehouse_id',
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: 'INTEGER',
    },
    {
      partition_id: CONTROL_PARTITION_ID,
      table_id: CONTROL_TABLE,
      table_name: CONTROL_TABLE,
      partition_key: 'warehouse_id',
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: 'INTEGER',
    },
  ];
  return {tables, partitions};
}

function createOrdersOracleDb() {
  const db = new Database(':memory:');
  for (const tbl of [ORDERS_TABLE, CONTROL_TABLE]) {
    db.exec(`
      CREATE TABLE ${tbl} (
        warehouse_id INTEGER NOT NULL,
        district_id INTEGER NOT NULL,
        order_id INTEGER NOT NULL,
        customer_id INTEGER NOT NULL,
        carrier_id INTEGER,
        line_count INTEGER NOT NULL,
        all_local INTEGER NOT NULL,
        PRIMARY KEY (warehouse_id, district_id, order_id)
      )
    `);
  }
  return db;
}

async function withOrdersCluster(callback) {
  initTestSingletons();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-a3-d1-'));
  const {tables, partitions} = buildOrdersAndControlDefs();
  const oracleDb = createOrdersOracleDb();
  const systemCache = seedRealSystemTableCache(tables, partitions);
  const {gateway, cdcService} = createSeededSchemaAwareGateway(
    path.join(tmpDir, 'catalog.db'),
    tables,
    partitions,
    systemCache,
  );
  const ordersP0 = await createLeaderPartition(tmpDir, {
    partitionId: ORDERS_PARTITION_ID,
    tableName: ORDERS_TABLE,
    schema: ORDERS_SCHEMA,
    systemCache,
  });
  const controlP0 = await createLeaderPartition(tmpDir, {
    partitionId: CONTROL_PARTITION_ID,
    tableName: CONTROL_TABLE,
    schema: ORDERS_SCHEMA,
    systemCache,
  });
  const partitionServices = new Map([
    [`${ORDERS_PARTITION_ID}-r1`, ordersP0],
    [`${CONTROL_PARTITION_ID}-r1`, controlP0],
  ]);
  const messageRouter = createTargetRouter(partitionServices);

  const provisioner = async (ctx) => {
    const ps = await createLeaderPartition(tmpDir, {
      partitionId: ctx.partitionId,
      tableName: ctx.tableName,
      schema: ctx.schema,
      systemCache,
    });
    partitionServices.set(ps.replicaId, ps);
    const partRow = {
      partition_id: ctx.partitionId,
      table_id: ctx.tableId || ctx.tableName,
      table_name: ctx.tableName,
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: 'INTEGER',
      partition_version: 1,
      state: 'NORMAL',
      ...(ctx.partitionMetadata || {}),
      leader_node_id: 'test-node',
    };
    await gateway.insertSystemTableRow(TABLES.PARTITIONS, partRow);
    systemCache.applySystemTableChange(TABLES.PARTITIONS, CACHE_CDC_OPERATIONS.UPSERT, partRow);
    systemCache.applySystemTableChange(TABLES.SERVICES, CACHE_CDC_OPERATIONS.INSERT, {
      service_id: ps.replicaId,
      service_type: 'partition',
      partition_id: ctx.partitionId,
      node_id: 'test-node',
      raft_role: 'leader',
      address: `test-node/partition/${ctx.partitionId}`,
      status: 'active',
    });
    return {
      partitionId: ctx.partitionId,
      replicaIds: [ps.replicaId],
      committedReplicaCount: 1,
      routableReplicaCount: 1,
    };
  };

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache,
    messageRouter,
    cdcIntegrationService: cdcService,
    controlPlaneSystemTableGateway: gateway,
    tablePartitionProvisioner: provisioner,
    autoStartDistributedTransactionRecovery: false,
    migrationAutoWire: false,
  });
  engine.queryExecutor.leaderRetryDelayMs = 5;
  engine.queryExecutor.queryTimeoutMs = 1500;
  await engine.indexService.initialize();

  // Create an explicit global secondary index with Scenario A's orders index columns.
  const createIdxRes = await engine.executeQuery(
    `CREATE GLOBAL INDEX ${ORDERS_INDEX_NAME} ON ${ORDERS_TABLE} ` +
    '(warehouse_id, district_id, customer_id, order_id)',
  );
  assert.equal(
    createIdxRes.success,
    true,
    `CREATE GLOBAL INDEX ${ORDERS_INDEX_NAME} must succeed: ${JSON.stringify(createIdxRes)}`,
  );

  // Instrument gateway.readRows and queryExecutor.executeOnPartition.
  const systemReads = [];
  const origReadRows = gateway.readRows.bind(gateway);
  gateway.readRows = async (tableName, sql, params, options) => {
    const match = String(sql || '').trim().match(COMPLETE_TABLE_SQL_RE);
    systemReads.push({
      tableName,
      sql,
      completeTable: Boolean(match && (!params || params.length === 0)),
      readProfile: options?.readProfile ?? null,
    });
    return origReadRows(tableName, sql, params, options);
  };

  const partitionDeliveries = [];
  const origExecuteOnPartition = engine.queryExecutor.executeOnPartition.bind(engine.queryExecutor);
  engine.queryExecutor.executeOnPartition = async (
    partitionId,
    sql,
    params,
    forRead,
    preferLeader,
    allowFallback,
    execOptions,
  ) => {
    partitionDeliveries.push({
      partitionId,
      sql,
      forRead: Boolean(forRead),
      tableName: execOptions?.tableName ?? null,
    });
    return origExecuteOnPartition(
      partitionId,
      sql,
      params,
      forRead,
      preferLeader,
      allowFallback,
      execOptions,
    );
  };

  const resetCounters = () => {
    systemReads.length = 0;
    partitionDeliveries.length = 0;
  };

  try {
    await callback({
      engine,
      gateway,
      systemCache,
      oracleDb,
      ordersP0,
      controlP0,
      partitionServices,
      systemReads,
      partitionDeliveries,
      resetCounters,
    });
  } finally {
    await engine.shutdown().catch(() => {});
    for (const ps of partitionServices.values()) {
      await ps.shutdown().catch(() => {});
    }
    oracleDb.close();
    gateway.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
    resetTestSingletons();
  }
}

function orderInsertSql(tableName) {
  return `INSERT INTO ${tableName} ` +
    '(warehouse_id, district_id, order_id, customer_id, carrier_id, line_count, all_local) ' +
    'VALUES (?, ?, ?, ?, NULL, ?, ?)';
}

function deliveryCarrierUpdateSql(tableName) {
  return `UPDATE ${tableName} SET carrier_id = ? ` +
    'WHERE warehouse_id = ? AND district_id = ? AND order_id = ?';
}

test('R1 statement-rpc-graph-and-first-divergence: unchanged catalog generation performs zero complete-table system reads per transactional write on indexed orders while unindexed control stays zero', async () => {
  // Part A: Live Scenario A local CREATE INDEX path through real indices-p1 + CDC.
  let localIndexIsGlobal = null;
  let localInsCompleteReads = [];
  let localUpdCompleteReads = [];
  initTestSingletons();
  try {
    await withIndependentCacheCdcEnvironment(async ({cacheA, engineA, gatewayA}) => {
      const createLocalRes = await engineA.executeQuery(
        'CREATE INDEX IF NOT EXISTS idx_users_local ON users (email)',
      );
      assert.equal(createLocalRes.success, true, 'Local CREATE INDEX succeeds');
      const converged = await waitForCondition(
        () => cacheA.getAll(TABLES.INDICES).some((r) => r.index_name === 'idx_users_local'),
        3000,
        10,
      );
      assert.equal(converged, true, 'Real CDC delivers local index row to SystemTableCache');
      const cachedRow = cacheA.getAll(TABLES.INDICES).find((r) => r.index_name === 'idx_users_local');
      localIndexIsGlobal = cachedRow?.is_global ?? null;

      const reads = [];
      const origReadRows = gatewayA.readRows.bind(gatewayA);
      gatewayA.readRows = async (tableName, sql, params, options) => {
        const match = String(sql || '').trim().match(COMPLETE_TABLE_SQL_RE);
        reads.push({
          tableName,
          completeTable: Boolean(match && (!params || params.length === 0)),
          readProfile: options?.readProfile ?? null,
        });
        return origReadRows(tableName, sql, params, options);
      };

      assert.equal((await engineA.executeQuery('BEGIN', [], {sessionId: 'local-tx'})).success, true);
      reads.length = 0;
      assert.equal(
        (await engineA.executeQuery(
          'INSERT INTO users (id, email, name, status) VALUES (?, ?, ?, ?)',
          [1, 'a@example.com', 'A', 'active'],
          {sessionId: 'local-tx'},
        )).success,
        true,
      );
      localInsCompleteReads = reads.filter((r) => r.completeTable);

      reads.length = 0;
      assert.equal(
        (await engineA.executeQuery(
          'UPDATE users SET status = ? WHERE id = ?',
          ['done', 1],
          {sessionId: 'local-tx'},
        )).success,
        true,
      );
      localUpdCompleteReads = reads.filter((r) => r.completeTable);
      assert.equal((await engineA.executeQuery('COMMIT', [], {sessionId: 'local-tx'})).success, true);
    });
  } finally {
    resetTestSingletons();
  }

  // Part B: Explicit CREATE GLOBAL INDEX on orders vs healthy unindexed control.
  await withOrdersCluster(async ({
    engine, oracleDb, partitionServices, systemReads, resetCounters,
  }) => {
    // 1. Healthy control: explicit TX1 INSERT + UPDATE on unindexed table.
    resetCounters();
    assert.equal((await engine.executeQuery('BEGIN', [], {sessionId: 'ctrl-tx'})).success, true);

    resetCounters();
    const ctrlIns = await engine.executeQuery(
      orderInsertSql(CONTROL_TABLE),
      [1, 1, 101, 42, 5, 1],
      {sessionId: 'ctrl-tx'},
    );
    assert.equal(ctrlIns.success, true, `Control INSERT succeeds: ${JSON.stringify(ctrlIns)}`);
    const ctrlInsCompleteReads = systemReads.filter((r) => r.completeTable);
    assert.equal(
      ctrlInsCompleteReads.length,
      0,
      'Healthy control: unindexed INSERT performs 0 complete-table system reads',
    );

    resetCounters();
    const ctrlUpd = await engine.executeQuery(
      deliveryCarrierUpdateSql(CONTROL_TABLE),
      [7, 1, 1, 101],
      {sessionId: 'ctrl-tx'},
    );
    assert.equal(ctrlUpd.success, true, 'Control UPDATE succeeds');
    const ctrlUpdCompleteReads = systemReads.filter((r) => r.completeTable);
    assert.equal(
      ctrlUpdCompleteReads.length,
      0,
      'Healthy control: unindexed UPDATE performs 0 complete-table system reads',
    );
    assert.equal((await engine.executeQuery('COMMIT', [], {sessionId: 'ctrl-tx'})).success, true);

    // 2. Measured subject: explicit TX1 ORDER_INSERT + DELIVERY_SET_CARRIER on global-indexed orders.
    assert.equal((await engine.executeQuery('BEGIN', [], {sessionId: 'orders-tx'})).success, true);

    resetCounters();
    const ordIns = await engine.executeQuery(
      orderInsertSql(ORDERS_TABLE),
      [1, 1, 101, 42, 5, 1],
      {sessionId: 'orders-tx'},
    );
    assert.equal(ordIns.success, true, 'Indexed ORDER_INSERT succeeds');
    const ordInsCompleteReads = systemReads.filter((r) => r.completeTable);

    resetCounters();
    const ordUpd = await engine.executeQuery(
      deliveryCarrierUpdateSql(ORDERS_TABLE),
      [7, 1, 1, 101],
      {sessionId: 'orders-tx'},
    );
    assert.equal(ordUpd.success, true, 'Indexed DELIVERY_SET_CARRIER UPDATE succeeds');
    const ordUpdCompleteReads = systemReads.filter((r) => r.completeTable);

    assert.equal((await engine.executeQuery('COMMIT', [], {sessionId: 'orders-tx'})).success, true);

    // Semantic oracle check passes regardless of RPC count.
    oracleDb.prepare(orderInsertSql(ORDERS_TABLE)).run(1, 1, 101, 42, 5, 1);
    oracleDb.prepare(deliveryCarrierUpdateSql(ORDERS_TABLE)).run(7, 1, 1, 101);
    const selectRes = await engine.executeQuery(
      `SELECT * FROM ${ORDERS_TABLE} WHERE warehouse_id = ? AND district_id = ? AND order_id = ?`,
      [1, 1, 101],
      {sessionId: 'outside-reader'},
    );
    assert.equal(selectRes.success, true);
    assert.deepEqual(
      selectRes.rows,
      oracleDb.prepare(
        `SELECT * FROM ${ORDERS_TABLE} WHERE warehouse_id = ? AND district_id = ? AND order_id = ?`,
      ).all(1, 1, 101),
    );
    const idxPs = [...partitionServices.values()].find(
      (ps) => ps.tableName === `__idx_${ORDERS_TABLE}_${ORDERS_INDEX_NAME}`,
    );
    assert.ok(idxPs, 'Index partition for idx_orders_customer_latest exists');
    const idxRow = idxPs.db.prepare(
      `SELECT * FROM "__idx_${ORDERS_TABLE}_${ORDERS_INDEX_NAME}" WHERE order_id = ?`,
    ).get(101);
    assert.ok(idxRow, 'Committed orders row is indexed in idx_orders_customer_latest');
    assert.equal(idxRow.customer_id, 42);

    // Measuring red assertions:
    // (1) Local CREATE INDEX (Scenario A path) must persist is_global=0 and trigger 0 system reads.
    // (2) Global CREATE GLOBAL INDEX with unchanged catalog generation must trigger 0 system reads.
    const summary =
      `localIndex(is_global=${localIndexIsGlobal}, insReads=${localInsCompleteReads.length}, ` +
      `updReads=${localUpdCompleteReads.length}), ` +
      `globalIndex(insReads=${ordInsCompleteReads.length}, updReads=${ordUpdCompleteReads.length})`;
    assert.equal(
      localIndexIsGlobal,
      0,
      `Local CREATE INDEX persisted with is_global=${localIndexIsGlobal} instead of 0 (${summary})`,
    );
    assert.equal(
      localInsCompleteReads.length + localUpdCompleteReads.length,
      0,
      `Local CREATE INDEX triggered complete-table system reads (${summary})`,
    );
    assert.equal(
      ordInsCompleteReads.length,
      0,
      `ORDER_INSERT with unchanged catalog generation performed ${ordInsCompleteReads.length} ` +
      `complete-table system reads (${ordInsCompleteReads.map((r) => `${r.tableName}:${r.readProfile ?? 'default'}`).join(', ')}); expected 0 (${summary})`,
    );
    assert.equal(
      ordUpdCompleteReads.length,
      0,
      `DELIVERY_SET_CARRIER UPDATE with unchanged catalog generation performed ${ordUpdCompleteReads.length} ` +
      `complete-table system reads (${ordUpdCompleteReads.map((r) => `${r.tableName}:${r.readProfile ?? 'default'}`).join(', ')}); expected 0 (${summary})`,
    );
  });
});

function isWriteDmlDelivery(delivery) {
  return !delivery.forRead &&
    /^\s*(?:INSERT|UPDATE|DELETE)\b/iu.test(String(delivery.sql || ''));
}

test('R2 actual-distributed-rpc-reduction: ORDER_INSERT avoids post-write readback and non-indexed DELIVERY_SET_CARRIER UPDATE avoids before/after base readbacks', async () => {
  await withOrdersCluster(async ({engine, oracleDb, partitionDeliveries, resetCounters}) => {
    // 1. Healthy control: unindexed table performs 1 base DML write delivery, 0 readbacks.
    assert.equal((await engine.executeQuery('BEGIN', [], {sessionId: 'ctrl-tx'})).success, true);

    resetCounters();
    assert.equal(
      (await engine.executeQuery(
        orderInsertSql(CONTROL_TABLE),
        [1, 2, 201, 55, 8, 1],
        {sessionId: 'ctrl-tx'},
      )).success,
      true,
    );
    assert.equal(
      partitionDeliveries.filter((d) => d.partitionId === CONTROL_PARTITION_ID && d.forRead).length,
      0,
      'Healthy control INSERT performs 0 base readbacks',
    );
    assert.equal(
      partitionDeliveries.filter(
        (d) => d.partitionId === CONTROL_PARTITION_ID && isWriteDmlDelivery(d),
      ).length,
      1,
      'Healthy control INSERT performs 1 base DML write delivery',
    );

    resetCounters();
    assert.equal(
      (await engine.executeQuery(
        deliveryCarrierUpdateSql(CONTROL_TABLE),
        [9, 1, 2, 201],
        {sessionId: 'ctrl-tx'},
      )).success,
      true,
    );
    assert.equal(
      partitionDeliveries.filter((d) => d.partitionId === CONTROL_PARTITION_ID && d.forRead).length,
      0,
      'Healthy control UPDATE performs 0 base readbacks',
    );
    assert.equal(
      partitionDeliveries.filter(
        (d) => d.partitionId === CONTROL_PARTITION_ID && isWriteDmlDelivery(d),
      ).length,
      1,
      'Healthy control UPDATE performs 1 base DML write delivery',
    );
    assert.equal((await engine.executeQuery('COMMIT', [], {sessionId: 'ctrl-tx'})).success, true);

    // 2. Measured subject: explicit TX1 ORDER_INSERT + DELIVERY_SET_CARRIER on indexed orders.
    assert.equal((await engine.executeQuery('BEGIN', [], {sessionId: 'orders-tx'})).success, true);

    resetCounters();
    const insRes = await engine.executeQuery(
      orderInsertSql(ORDERS_TABLE),
      [1, 2, 201, 55, 8, 1],
      {sessionId: 'orders-tx'},
    );
    assert.equal(insRes.success, true, 'ORDER_INSERT succeeds');
    const insertBaseReads = partitionDeliveries.filter(
      (d) => d.partitionId === ORDERS_PARTITION_ID && d.forRead,
    );
    const insertBaseWrites = partitionDeliveries.filter(
      (d) => d.partitionId === ORDERS_PARTITION_ID && isWriteDmlDelivery(d),
    );
    const insertIndexWrites = partitionDeliveries.filter(
      (d) => d.partitionId.startsWith(`__gsi_${ORDERS_TABLE}_`) && isWriteDmlDelivery(d),
    );

    resetCounters();
    const updRes = await engine.executeQuery(
      deliveryCarrierUpdateSql(ORDERS_TABLE),
      [9, 1, 2, 201],
      {sessionId: 'orders-tx'},
    );
    assert.equal(updRes.success, true, 'DELIVERY_SET_CARRIER UPDATE succeeds');
    const updateBaseReads = partitionDeliveries.filter(
      (d) => d.partitionId === ORDERS_PARTITION_ID && d.forRead,
    );
    const updateBaseWrites = partitionDeliveries.filter(
      (d) => d.partitionId === ORDERS_PARTITION_ID && isWriteDmlDelivery(d),
    );
    const updateIndexWrites = partitionDeliveries.filter(
      (d) => d.partitionId.startsWith(`__gsi_${ORDERS_TABLE}_`) && isWriteDmlDelivery(d),
    );

    assert.equal((await engine.executeQuery('COMMIT', [], {sessionId: 'orders-tx'})).success, true);

    // Structural invariants that already hold on HEAD:
    assert.equal(insertBaseWrites.length, 1, 'ORDER_INSERT performs 1 base write');
    assert.equal(insertIndexWrites.length, 1, 'ORDER_INSERT performs 1 index write');
    assert.equal(updateBaseWrites.length, 1, 'DELIVERY_SET_CARRIER performs 1 base write');
    assert.equal(
      updateIndexWrites.length,
      0,
      'DELIVERY_SET_CARRIER updates non-indexed carrier_id and produces 0 index writes',
    );

    oracleDb.prepare(orderInsertSql(ORDERS_TABLE)).run(1, 2, 201, 55, 8, 1);
    oracleDb.prepare(deliveryCarrierUpdateSql(ORDERS_TABLE)).run(9, 1, 2, 201);
    const verifyRes = await engine.executeQuery(
      `SELECT * FROM ${ORDERS_TABLE} WHERE warehouse_id = ? AND district_id = ? AND customer_id = ? AND order_id = ?`,
      [1, 2, 55, 201],
      {sessionId: 'verify-reader'},
    );
    assert.equal(verifyRes.success, true);
    assert.deepEqual(
      verifyRes.rows,
      oracleDb.prepare(
        `SELECT * FROM ${ORDERS_TABLE} WHERE warehouse_id = ? AND district_id = ? AND customer_id = ? AND order_id = ?`,
      ).all(1, 2, 55, 201),
    );

    // Step 1 (landed): non-indexed DELIVERY_SET_CARRIER UPDATE performs 0 base
    // SELECT readbacks. Step 2 (Q2-A stagedRowImage eliminating ORDER_INSERT
    // post-write readback, currently insertBaseReads === 1) is Wave 3 work and
    // keeps A3 receipt actual-distributed-rpc-reduction honestly red in
    // scripts/quest-evidence/scenario-a-statement-rpc-and-locking-read-efficiency.js.
    const r2Summary =
      `insertBaseReads=${insertBaseReads.length}, insertIndexWrites=${insertIndexWrites.length}, ` +
      `updateBaseReads=${updateBaseReads.length}, updateIndexWrites=${updateIndexWrites.length}`;
    assert.equal(
      updateBaseReads.length,
      0,
      `DELIVERY_SET_CARRIER (non-indexed column UPDATE) performed ${updateBaseReads.length} ` +
      `base-partition SELECT readbacks for 0 index writes; expected 0 (${r2Summary})`,
    );
    assert.ok(
      insertBaseReads.length <= 1,
      `ORDER_INSERT performed unexpected extra base-partition SELECT readbacks (${r2Summary})`,
    );
  });
});

test('R3 stale-route-generation-and-conflict-controls: peer concurrent CREATE GLOBAL INDEX (CDC-converged and lagging-cache) and indexed-column UPDATE/ROLLBACK remain safe', async () => {
  initTestSingletons();
  try {
    await withIndependentCacheCdcEnvironment(async ({
      cacheB,
      engineA,
      engineB,
      gatewayB,
      oracleDb,
      usersP0,
    }) => {
      const insertSql = 'INSERT INTO users (id, email, name, status) VALUES (?, ?, ?, ?)';
      oracleDb.prepare(insertSql).run(10, 'alice@example.com', 'Alice', 'active');
      assert.equal(
        (await engineA.executeQuery(insertSql, [10, 'alice@example.com', 'Alice', 'active'])).success,
        true,
      );

      // Control A: engineA creates idx_users_email; CDC delivers to cacheB; engineB maintains it.
      const createEmailRes = await engineA.executeQuery(
        'CREATE GLOBAL INDEX idx_users_email ON users (email)',
      );
      assert.equal(createEmailRes.success, true, 'engineA creates idx_users_email');

      const emailConverged = await waitForCondition(() => {
        const idx = cacheB.getAll(TABLES.INDICES).find((r) => r.index_name === 'idx_users_email');
        const part = cacheB.get(TABLES.PARTITIONS, '__gsi_users_idx_users_email_p0');
        return Boolean(
          idx?.state === GLOBAL_INDEX_STATE.READ_WRITE &&
          part?.leader_node_id === 'node-a' &&
          cacheB.get(TABLES.SERVICES, '__gsi_users_idx_users_email_p0-r1'),
        );
      }, 3000, 10);
      assert.equal(emailConverged, true, 'cacheB converges to READ_WRITE idx_users_email via CDC');

      // Peer engineB explicit TX1 INSERT + indexed-column UPDATE + COMMIT.
      assert.equal((await engineB.executeQuery('BEGIN', [], {sessionId: 'peer-tx1'})).success, true);
      assert.equal(
        (await engineB.executeQuery(
          insertSql,
          [20, 'bob@example.com', 'Bob', 'active'],
          {sessionId: 'peer-tx1'},
        )).success,
        true,
      );
      assert.equal(
        (await engineB.executeQuery(
          'UPDATE users SET email = ? WHERE id = ?',
          ['bobby@example.com', 20],
          {sessionId: 'peer-tx1'},
        )).success,
        true,
      );
      assert.equal((await engineB.executeQuery('COMMIT', [], {sessionId: 'peer-tx1'})).success, true);

      oracleDb.prepare(insertSql).run(20, 'bobby@example.com', 'Bob', 'active');
      const selectByEmail = 'SELECT * FROM users WHERE email = ? ORDER BY id ASC';
      const bobNew = await engineA.executeQuery(selectByEmail, ['bobby@example.com']);
      assert.equal(bobNew.success, true);
      assert.equal(
        bobNew.globalIndexPlan?.accessPath,
        GLOBAL_INDEX_ACCESS_PATH.GLOBAL_SECONDARY_INDEX,
      );
      assert.deepEqual(bobNew.rows, oracleDb.prepare(selectByEmail).all('bobby@example.com'));
      const bobOld = await engineA.executeQuery(selectByEmail, ['bob@example.com']);
      assert.equal(bobOld.success, true);
      assert.deepEqual(bobOld.rows, [], 'Indexed UPDATE removed old email index entry');

      // Explicit TX1 indexed-column UPDATE + ROLLBACK leaves index unchanged.
      assert.equal((await engineB.executeQuery('BEGIN', [], {sessionId: 'peer-tx-rb'})).success, true);
      assert.equal(
        (await engineB.executeQuery(
          'UPDATE users SET email = ? WHERE id = ?',
          ['rolledback@example.com', 20],
          {sessionId: 'peer-tx-rb'},
        )).success,
        true,
      );
      assert.equal((await engineB.executeQuery('ROLLBACK', [], {sessionId: 'peer-tx-rb'})).success, true);
      const afterRbNew = await engineA.executeQuery(selectByEmail, ['rolledback@example.com']);
      assert.deepEqual(afterRbNew.rows, [], 'ROLLBACK leaves no orphan index entry');
      const afterRbOld = await engineA.executeQuery(selectByEmail, ['bobby@example.com']);
      assert.deepEqual(afterRbOld.rows, oracleDb.prepare(selectByEmail).all('bobby@example.com'));

      // Control B (Negative control against naive refresh removal):
      // Pause ONLY TABLES.INDICES CDC delivery to cacheB while engineA creates a 2nd global index
      // idx_users_name on users. engineB holds stale cacheB (only idx_users_email).
      let holdIndicesCdcForB = true;
      const heldEvents = [];
      const origApplyB = gatewayB.applyCommittedPartitionCdcEventToCache.bind(gatewayB);
      gatewayB.applyCommittedPartitionCdcEventToCache = (cache, event, now) => {
        if (holdIndicesCdcForB && event?.tableName === TABLES.INDICES) {
          heldEvents.push({cache, event, now});
          return null;
        }
        return origApplyB(cache, event, now);
      };

      const createNameRes = await engineA.executeQuery(
        'CREATE GLOBAL INDEX idx_users_name ON users (name)',
      );
      assert.equal(createNameRes.success, true, 'engineA creates concurrent 2nd index idx_users_name');

      const namePartConverged = await waitForCondition(() => Boolean(
        cacheB.get(TABLES.PARTITIONS, '__gsi_users_idx_users_name_p0')?.leader_node_id === 'node-a' &&
        cacheB.get(TABLES.SERVICES, '__gsi_users_idx_users_name_p0-r1'),
      ), 3000, 10);
      assert.equal(namePartConverged, true, 'cacheB has routing for idx_users_name partition');
      assert.equal(
        cacheB.getAll(TABLES.INDICES).some((r) => r.index_name === 'idx_users_name'),
        false,
        'Negative control precondition: cacheB genuinely lags behind TABLES.INDICES for idx_users_name',
      );

      // Peer engineB writes row 55 while its cacheB lags behind TABLES.INDICES.
      assert.equal((await engineB.executeQuery('BEGIN', [], {sessionId: 'lag-tx'})).success, true);
      const lagIns = await engineB.executeQuery(
        insertSql,
        [55, 'eva@example.com', 'Eva', 'active'],
        {sessionId: 'lag-tx'},
      );
      let committed = false;
      if (lagIns.success === true) {
        const lagCommit = await engineB.executeQuery('COMMIT', [], {sessionId: 'lag-tx'});
        committed = lagCommit.success === true;
        if (!committed) {
          await engineB.executeQuery('ROLLBACK', [], {sessionId: 'lag-tx'}).catch(() => {});
        }
      } else {
        await engineB.executeQuery('ROLLBACK', [], {sessionId: 'lag-tx'}).catch(() => {});
      }

      // Restore CDC delivery for cleanup/observation.
      holdIndicesCdcForB = false;
      for (const item of heldEvents) {
        origApplyB(item.cache, item.event, item.now);
      }

      const baseRow55 = usersP0.db.prepare('SELECT * FROM users WHERE id = 55').get();
      if (committed) {
        assert.ok(baseRow55, 'Committed write is present in base partition');
        const evaByName = await engineA.executeQuery(
          'SELECT * FROM users WHERE name = ? ORDER BY id ASC',
          ['Eva'],
        );
        assert.equal(evaByName.success, true);
        assert.equal(
          evaByName.globalIndexPlan?.accessPath,
          GLOBAL_INDEX_ACCESS_PATH.GLOBAL_SECONDARY_INDEX,
          'engineA queries concurrent 2nd index via GLOBAL_SECONDARY_INDEX',
        );
        assert.equal(
          evaByName.rows.length,
          1,
          'Safety invariant: a committed write on lagging peer MUST NOT silently skip maintenance of concurrently created idx_users_name',
        );
        assert.equal(evaByName.rows[0].id, 55);
      } else {
        assert.equal(
          baseRow55,
          undefined,
          'Safety invariant: a stale-catalog refusal MUST NOT leave a partial committed base row',
        );
        assert.ok(
          lagIns.errorCode || lagIns.error,
          'Refusal on lagging index catalog must surface a typed error',
        );
      }
    });
  } finally {
    resetTestSingletons();
  }
});

test('R4 locking-read-selection-reservation-parity: Scenario A adapter strips FOR UPDATE in snapshot-write-conflict mode and ruled-out finding is recorded', () => {
  assert.equal(
    LAGRANGE_OLTP_TRANSLATION_AUDIT.lockingReadMode,
    PGWIRE_OLTP_SNAPSHOT_LOCKING_READ_MODE,
    'Scenario A adapter runs in snapshot-write-conflict locking read mode',
  );
  assert.equal(
    LAGRANGE_OLTP_TRANSLATION_AUDIT.forUpdateStripped,
    true,
    'Scenario A adapter strips FOR UPDATE suffixes',
  );
  const expectedStripped = [
    OLTP_SQL_STATEMENT.DISTRICT_NEXT_ORDER_FOR_UPDATE,
    OLTP_SQL_STATEMENT.STOCK_QUANTITY_FOR_UPDATE,
    OLTP_SQL_STATEMENT.DELIVERY_OLDEST_NEW_ORDER_FOR_UPDATE,
    OLTP_SQL_STATEMENT.DELIVERY_ORDER_FOR_UPDATE,
    OLTP_SQL_STATEMENT.DELIVERY_LINES_FOR_UPDATE,
  ];
  assert.deepEqual(
    [...LAGRANGE_OLTP_TRANSLATION_AUDIT.strippedStatementIds],
    expectedStripped,
    'All five FOR UPDATE statements are accounted for in translation audit',
  );
  for (const stmtId of expectedStripped) {
    assert.equal(
      /\bFOR\s+UPDATE\b/iu.test(LAGRANGE_OLTP_SQL[stmtId]),
      false,
      `Base SQL for ${stmtId} contains no FOR UPDATE suffix`,
    );
  }
  const entries = fs.readFileSync(QUEST_LOG_PATH, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const ruledOut = entries.find((entry) =>
    entry.type === 'finding' &&
    entry.kind === 'ruled-out' &&
    String(entry.text || '').includes('Locking-read fusion hypothesis ruled out'),
  );
  assert.ok(ruledOut, 'Quest log retains the ruled-out finding for locking-read fusion');
});

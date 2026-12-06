/**
 * M21: CREATE INDEX & ALTER TABLE migration serialize on the canonical `tables`
 * transition record via `applyRecordChange` (`INDEX_BUILD_RECORD_STATE` /
 * `SCHEMA_MIGRATION_RECORD_STATE`), plus orphan recovery.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {TABLES} from '../../src/constants/index.js';
import {IndexService} from '../../src/index-management/index-service.js';
import {
  INDEX_BUILD_RECORD_STATE,
  SCHEMA_MIGRATION_RECORD_STATE,
  applyRecordChange,
  refuseRecordChange,
  RECORD_UNCHANGED,
} from '../../src/partition/managed-workflow-record-store.js';
import {
  recoverIndexBuildRecords,
} from '../../src/index-management/index-build-transition-record.js';
import {RecordProjectedWorkflowCoordinator} from
  '../../src/partition/managed-workflow-record-coordinator.js';
import {storedTransitionOf} from '../../src/partition/managed-workflow-record-bytes.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';

function createTablesGateway() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE tables (
      table_id TEXT PRIMARY KEY,
      table_name TEXT,
      partition_transition_state TEXT,
      partition_transition_metadata TEXT,
      partition_transition_generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER
    );
    CREATE TABLE indices (
      index_id TEXT PRIMARY KEY,
      table_id TEXT,
      table_name TEXT,
      index_name TEXT,
      column_names TEXT,
      index_type TEXT,
      is_unique INTEGER,
      state TEXT,
      created_at INTEGER
    );
  `);
  db.prepare('INSERT INTO tables (table_id, table_name) VALUES (?, ?)').run('users', 'users');

  const gateway = {
    db,
    async readRows(_tableName, sql, params = []) {
      const rows = db.prepare(sql).all(...params);
      return {success: true, rows, outcome: 'AUTHORITATIVE'};
    },
    async insertSystemTableRow(tableName, data) {
      if (tableName === TABLES.INDICES) {
        db.prepare(`
          INSERT INTO indices (index_id, table_id, table_name, index_name, column_names,
            index_type, is_unique, state, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          data.index_id, data.table_id, data.table_name, data.index_name,
          data.column_names, data.index_type, data.is_unique, data.state, data.created_at,
        );
      }
      return {success: true, affectedRows: 1};
    },
    async updateSystemTableRow(tableName, whereClause = {}, data = {}) {
      const setEntries = Object.entries(data);
      const whereEntries = Object.entries(whereClause);
      const setSql = setEntries.map(([col]) => `${col} = ?`).join(', ');
      const whereParts = [];
      const params = setEntries.map(([, val]) => val);
      for (const [col, val] of whereEntries) {
        if (val === null) {
          whereParts.push(`${col} IS NULL`);
        } else {
          whereParts.push(`${col} = ?`);
          params.push(val);
        }
      }
      const sql = `UPDATE ${tableName} SET ${setSql}` +
        (whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '');
      const info = db.prepare(sql).run(...params);
      return {success: true, affectedRows: info.changes};
    },
    async deleteSystemTableRow() {
      return {success: true, affectedRows: 1};
    },
    resolveCdcIntegrationService: () => ({}),
    supportsMutationSubmission: () => true,
  };
  return gateway;
}

function initEnv() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'node-m21'}});
  LoggingService.getInstance().initialize({level: 'error'});
}

test('M21: active SCHEMA_MIGRATION_RECORD_STATE refuses CREATE INDEX before touching partitions or indices', async () => {
  initEnv();
  const gateway = createTablesGateway();
  try {
    gateway.db.prepare(
      'UPDATE tables SET partition_transition_state = ?, partition_transition_metadata = ? WHERE table_id = ?',
    ).run(SCHEMA_MIGRATION_RECORD_STATE, JSON.stringify({workflowId: 'mig-1'}), 'users');

    let sqliteIndexCalls = 0;
    const indexService = new IndexService({
      controlPlaneSystemTableGateway: gateway,
      systemTableCache: {},
    });
    indexService.createSQLiteIndex = async () => {
      sqliteIndexCalls += 1;
    };

    await assert.rejects(
      () => indexService.createIndex({tableId: 'users', tableName: 'users', indexName: 'idx_email', columnNames: ['email']}),
      (err) => err.code === QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE &&
        err.retryable === true &&
        err.activeTransitionState === SCHEMA_MIGRATION_RECORD_STATE,
    );
    assert.equal(sqliteIndexCalls, 0);
    assert.equal(gateway.db.prepare('SELECT COUNT(*) AS c FROM indices').get().c, 0);
    const row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, SCHEMA_MIGRATION_RECORD_STATE);
  } finally {
    gateway.db.close();
  }
});

test('M21: active CREATE INDEX holds INDEX_BUILD_RECORD_STATE (blocking concurrent migration CAS) and releases on completion', async () => {
  initEnv();
  const gateway = createTablesGateway();
  try {
    const indexService = new IndexService({
      controlPlaneSystemTableGateway: gateway,
      systemTableCache: {},
    });

    let observedStateDuringBuild = null;
    let migrationWriteDuringBuild = null;
    indexService.createSQLiteIndex = async () => {
      const row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
      observedStateDuringBuild = row.partition_transition_state;

      // Simulate MigrationCoordinator attempting applyRecordChange while CREATE INDEX is active.
      const migOwner = {
        workflowOwnerId: 'schema-migration',
        now: () => Date.now(),
        listTableInfos: () => [],
        getControlPlaneSystemTableGateway: () => gateway,
        decodeWorkflowRecord(wfId, r) {
          const tr = storedTransitionOf(r);
          if (tr?.state !== SCHEMA_MIGRATION_RECORD_STATE ||
              String(tr.metadata?.workflowId) !== String(wfId)) return null;
          return {
            workflowId: wfId, ownerKey: wfId, tableId: r.table_id,
            status: tr.state, step: tr.state, metadata: tr.metadata, participants: new Map(),
          };
        },
        encodeWorkflowRecord(next) {
          return {
            data: {
              partition_transition_state: SCHEMA_MIGRATION_RECORD_STATE,
              partition_transition_metadata: JSON.stringify({workflowId: next.workflowId}),
              updated_at: Date.now(),
            },
          };
        },
        encodeWorkflowRecordClear() {
          return {
            data: {
              partition_transition_state: null,
              partition_transition_metadata: null,
              updated_at: Date.now(),
            },
          };
        },
      };
      migOwner.workflowCoordinator = new RecordProjectedWorkflowCoordinator({
        owner: migOwner, now: migOwner.now,
      });
      migrationWriteDuringBuild = await applyRecordChange(
        migOwner,
        'mig-racing',
        (wf, stored) => (wf ? RECORD_UNCHANGED :
          (stored.state !== null || stored.metadata !== null) ?
            refuseRecordChange('record-occupied', {state: stored.state}) :
            {workflowId: 'mig-racing', status: SCHEMA_MIGRATION_RECORD_STATE, metadata: {workflowId: 'mig-racing'}, participants: new Map()}),
        {tableId: 'users', readBase: row},
      );
    };

    await indexService.createIndex({
      tableId: 'users',
      tableName: 'users',
      indexName: 'idx_users_name',
      columnNames: ['name'],
    });

    assert.equal(observedStateDuringBuild, INDEX_BUILD_RECORD_STATE);
    assert.equal(migrationWriteDuringBuild.accepted, false);
    assert.equal(migrationWriteDuringBuild.refusal?.details?.state, INDEX_BUILD_RECORD_STATE);

    // Record released after completion.
    const rowAfter = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(rowAfter.partition_transition_state, null);
    assert.equal(rowAfter.partition_transition_metadata, null);
  } finally {
    gateway.db.close();
  }
});

test('M21: recoverIndexBuildRecords reclaims orphaned index_build occupancy from a crashed build', async () => {
  initEnv();
  const gateway = createTablesGateway();
  try {
    gateway.db.prepare(
      'UPDATE tables SET partition_transition_state = ?, partition_transition_metadata = ? WHERE table_id = ?',
    ).run(
      INDEX_BUILD_RECORD_STATE,
      JSON.stringify({
        workflowId: 'index-build:users',
        indexName: 'idx_orphan',
        isGlobal: false,
        builds: [{workflowId: 'idx-crashed-1', indexName: 'idx_orphan', isGlobal: false}],
      }),
      'users',
    );
    const indexService = new IndexService({
      controlPlaneSystemTableGateway: gateway,
      systemTableCache: {},
    });
    const recovered = await recoverIndexBuildRecords(indexService);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].workflowId, 'idx-crashed-1');
    const rowAfter = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(rowAfter.partition_transition_state, null);
    assert.equal(rowAfter.partition_transition_metadata, null);
  } finally {
    gateway.db.close();
  }
});

test('M21: concurrent index builds on the same table share INDEX_BUILD_RECORD_STATE until all release', async () => {
  initEnv();
  const gateway = createTablesGateway();
  try {
    const indexService = new IndexService({
      controlPlaneSystemTableGateway: gateway,
      systemTableCache: {},
    });
    const {
      acquireIndexBuildTransitionRecord,
      releaseIndexBuildTransitionRecord,
    } = await import('../../src/index-management/index-build-transition-record.js');
    await acquireIndexBuildTransitionRecord(indexService, {
      tableId: 'users', workflowId: 'idx-a', indexName: 'idx_a', isGlobal: true,
    });
    await acquireIndexBuildTransitionRecord(indexService, {
      tableId: 'users', workflowId: 'idx-b', indexName: 'idx_b', isGlobal: true,
    });
    let row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, INDEX_BUILD_RECORD_STATE);
    assert.equal(JSON.parse(row.partition_transition_metadata).builds.length, 2);

    await releaseIndexBuildTransitionRecord(indexService, {tableId: 'users', workflowId: 'idx-a'});
    row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, INDEX_BUILD_RECORD_STATE);
    assert.deepEqual(JSON.parse(row.partition_transition_metadata).builds.map((b) => b.workflowId),
      ['idx-b']);

    await releaseIndexBuildTransitionRecord(indexService, {tableId: 'users', workflowId: 'idx-b'});
    row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, null);
    assert.equal(row.partition_transition_metadata, null);
  } finally {
    gateway.db.close();
  }
});

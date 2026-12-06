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
import {INITIAL_PARTITION_IDS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {IndexService} from '../../src/index-management/index-service.js';
import {
  INDEX_BUILD_RECORD_STATE,
  RECORD_CHANGE_OUTCOME,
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
import {PG_ERROR_CODE} from '../../src/runtime/pgwire-protocol-constants.js';
import {resolveFailureSqlState} from '../../src/runtime/pgwire-result-mapper.js';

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
    async readRows(tableName, sql, params = [], options = {}) {
      const rows = db.prepare(sql).all(...params);
      const partitionId = INITIAL_PARTITION_IDS[tableName] || `${tableName}-p1`;
      return {
        success: true,
        rows,
        rowSetComplete: true,
        outcome: 'AUTHORITATIVE',
        readAuthorityWitness: {
          state: 'observed',
          role: 'leader',
          partitionId,
          servingNodeId: 'node-leader',
          servingReplicaId: `${partitionId}-r1`,
          term: 1,
          commitIndex: 1,
          appliedIndex: 1,
          currentTermApplied: true,
          observedAtMs: Date.now(),
          ...(options?.ownerFactFloor ? {
            leaderRead: {kind: 'owner_fact', floor: options.ownerFactFloor},
          } : {}),
        },
      };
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

    assert.equal(QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE, 'TOPOLOGY_TRANSITION_ACTIVE');
    let occupiedErr = null;
    await assert.rejects(
      () => indexService.createIndex({
        tableId: 'users', tableName: 'users', indexName: 'idx_email', columnNames: ['email'],
      }),
      (err) => {
        occupiedErr = err;
        return typeof err?.code === 'string' &&
          err.code === QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE &&
          err.retryable === true &&
          err.activeTransitionState === SCHEMA_MIGRATION_RECORD_STATE;
      },
    );
    assert.equal(resolveFailureSqlState(occupiedErr), PG_ERROR_CODE.LOCK_NOT_AVAILABLE);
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

test('M21: recoverIndexBuildRecords reclaims orphaned index_build occupancy from a crashed prior incarnation or expired lease, but NEVER releases a live remote node build', async () => {
  initEnv();
  const gateway = createTablesGateway();
  gateway.db.exec(`CREATE TABLE IF NOT EXISTS indices (
    index_id TEXT PRIMARY KEY,
    table_id TEXT,
    index_name TEXT,
    state TEXT
  )`);
  try {
    let nowMs = 100_000;
    const timeSource = {now: () => nowMs};
    const nodeA = new IndexService({
      nodeId: 'node-A',
      timeSource,
      controlPlaneSystemTableGateway: gateway,
      systemTableCache: {},
    });
    const nodeB = new IndexService({
      nodeId: 'node-B',
      timeSource,
      controlPlaneSystemTableGateway: gateway,
      systemTableCache: {},
    });
    const {
      acquireIndexBuildTransitionRecord,
      releaseIndexBuildTransitionRecord,
    } = await import('../../src/index-management/index-build-transition-record.js');
    const {RECORD_CHANGE_OUTCOME} = await import('../../src/partition/managed-workflow-record-store.js');

    // Node A acquires a local index build occupancy with an active lease.
    await acquireIndexBuildTransitionRecord(nodeA, {
      tableId: 'users',
      workflowId: 'idx-live-remote-1',
      indexName: 'idx_remote_local',
      isGlobal: false,
    });

    // Peer Node B runs recovery while Node A's build lease is live -> MUST NOT release!
    const recoveredWhileLive = await recoverIndexBuildRecords(nodeB);
    assert.deepEqual(recoveredWhileLive, []);
    let row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, INDEX_BUILD_RECORD_STATE);

    // Same-node restart (new Node A incarnation) reclaims its own crashed prior incarnation immediately.
    const nodeARestarted = new IndexService({
      nodeId: 'node-A',
      timeSource,
      controlPlaneSystemTableGateway: gateway,
      systemTableCache: {},
    });
    const recoveredOnSameNodeRestart = await recoverIndexBuildRecords(nodeARestarted);
    assert.equal(recoveredOnSameNodeRestart.length, 1);
    assert.equal(recoveredOnSameNodeRestart[0].workflowId, 'idx-live-remote-1');
    row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, null);

    // Remote GSI build: even after lease expiry, authoritative BACKFILLING row in TABLES.INDICES retains occupancy!
    await acquireIndexBuildTransitionRecord(nodeA, {
      tableId: 'users',
      workflowId: 'gsi-idx_email',
      indexName: 'idx_email',
      isGlobal: true,
    });
    gateway.db.prepare(
      'INSERT INTO indices (index_id, table_id, index_name, state) VALUES (?, ?, ?, ?)',
    ).run('idx_email-gen1', 'users', 'idx_email', 'BACKFILLING');
    nowMs += 60_000; // exceed 30s lease
    assert.deepEqual(await recoverIndexBuildRecords(nodeB), []);
    row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, INDEX_BUILD_RECORD_STATE);

    // Deferred/recovered GSI release matches by (isGlobal: true, indexName: 'idx_email') even when workflowId differs!
    const gsiRelOutcome = await releaseIndexBuildTransitionRecord(nodeB, {
      tableId: 'users',
      workflowId: 'idx_email-gen1',
      indexName: 'idx_email',
      isGlobal: true,
    });
    assert.equal(gsiRelOutcome, RECORD_CHANGE_OUTCOME.ACCEPTED);
    row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, null);

    // Expired remote local build without active GSI row IS reclaimed by Node B.
    await acquireIndexBuildTransitionRecord(nodeA, {
      tableId: 'users',
      workflowId: 'idx-expired-remote-2',
      indexName: 'idx_expired',
      isGlobal: false,
    });
    nowMs += 60_000;
    const recoveredExpired = await recoverIndexBuildRecords(nodeB);
    assert.equal(recoveredExpired.length, 1);
    assert.equal(recoveredExpired[0].workflowId, 'idx-expired-remote-2');
    row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(row.partition_transition_state, null);

    // Unavailable authority during release returns UNCONFIRMED (never ALREADY_APPLIED).
    const unavailableSvc = new IndexService({
      nodeId: 'node-C',
      controlPlaneSystemTableGateway: {
        readRows: async () => ({success: false, error: 'authority unavailable'}),
      },
      systemTableCache: {},
    });
    const unconfirmed = await releaseIndexBuildTransitionRecord(unavailableSvc, {
      tableId: 'users',
      workflowId: 'idx-any',
    });
    assert.equal(unconfirmed, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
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

test('M21: multi-writer stale lineage never bypasses active migration or leaks cross-node recovery, and GSI reads enforce authoritative leader mode', async () => {
  initEnv();
  const gateway = createTablesGateway();
  const readCalls = [];
  const baseReadRows = gateway.readRows.bind(gateway);
  gateway.readRows = async (tableName, sql, params = [], options = {}) => {
    readCalls.push({tableName, sql, params, options});
    return baseReadRows(tableName, sql, params, options);
  };
  try {
    let nowMs = 2_000_000;
    const timeSource = {now: () => nowMs};
    const nodeA = new IndexService({
      nodeId: 'node-A', timeSource, controlPlaneSystemTableGateway: gateway, systemTableCache: {},
    });
    const nodeB = new IndexService({
      nodeId: 'node-B', timeSource, controlPlaneSystemTableGateway: gateway, systemTableCache: {},
    });
    const {
      acquireIndexBuildTransitionRecord,
      releaseIndexBuildTransitionRecord,
    } = await import('../../src/index-management/index-build-transition-record.js');

    // Failure 1 regression: Node A acquires gsi-idx_email (caches lineage), Node B releases it,
    // migration writes SCHEMA_MIGRATION_RECORD_STATE, Node A retries acquire -> MUST refuse.
    await acquireIndexBuildTransitionRecord(nodeA, {
      tableId: 'users', workflowId: 'gsi-idx_email', indexName: 'idx_email', isGlobal: true,
    });
    await releaseIndexBuildTransitionRecord(nodeB, {
      tableId: 'users', workflowId: 'gsi-idx_email', indexName: 'idx_email', isGlobal: true,
    });
    gateway.db.prepare(
      'UPDATE tables SET partition_transition_state = ?, partition_transition_metadata = ?, ' +
      'partition_transition_generation = partition_transition_generation + 1 WHERE table_id = ?',
    ).run(
      SCHEMA_MIGRATION_RECORD_STATE,
      JSON.stringify({workflowId: 'mig-99'}),
      'users',
    );
    await assert.rejects(
      () => acquireIndexBuildTransitionRecord(nodeA, {
        tableId: 'users', workflowId: 'gsi-idx_email', indexName: 'idx_email', isGlobal: true,
      }),
      (err) => typeof err?.code === 'string' &&
        err.code === QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE &&
        err.retryable === true &&
        err.activeTransitionState === SCHEMA_MIGRATION_RECORD_STATE,
      'stale cached lineage must NEVER bypass active SCHEMA_MIGRATION_RECORD_STATE',
    );

    // Clear migration and test Failure 2 regression: Node A holds idx-a1 (caches [idx-a1]),
    // Node B adds idx-b1, Node B lease expires -> Node A recovery MUST reclaim idx-b1!
    gateway.db.prepare(
      'UPDATE tables SET partition_transition_state = NULL, partition_transition_metadata = NULL, ' +
      'partition_transition_generation = partition_transition_generation + 1 WHERE table_id = ?',
    ).run('users');
    await acquireIndexBuildTransitionRecord(nodeA, {
      tableId: 'users', workflowId: 'idx-a1', indexName: 'idx_a1', isGlobal: false,
    });
    await acquireIndexBuildTransitionRecord(nodeB, {
      tableId: 'users', workflowId: 'idx-b1', indexName: 'idx_b1', isGlobal: false,
    });
    nowMs += 60_000;
    const recovered = await recoverIndexBuildRecords(nodeA);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].workflowId, 'idx-b1');
    assert.equal(recovered[0].outcome, RECORD_CHANGE_OUTCOME.ACCEPTED);
    const row = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.deepEqual(
      JSON.parse(row.partition_transition_metadata).builds.map((b) => b.workflowId),
      ['idx-a1'],
      'Node A recovery must remove expired idx-b1 despite stale cached lineage [idx-a1]',
    );
    await releaseIndexBuildTransitionRecord(nodeA, {tableId: 'users', workflowId: 'idx-a1'});

    // Authoritative TABLES.INDICES check uses canonical readOwnerFact (enforcing
    // OWNER_RPC_REQUIRED + LEADER_MODE.REQUIRED + ownerFactFloor) and retains occupancy on
    // malformed/non-success readback (e.g. {outcome: 'DEFERRED'}) or fresh leader behind commit.
    await acquireIndexBuildTransitionRecord(nodeA, {
      tableId: 'users', workflowId: 'gsi-malformed-1', indexName: 'idx_m', isGlobal: true,
    });
    nowMs += 60_000;
    readCalls.length = 0;
    const gsiRead = await recoverIndexBuildRecords(nodeB);
    assert.equal(gsiRead.length, 1, 'terminal GSI with authoritative empty rows reclaims');
    const indicesCall = readCalls.find((c) => c.tableName === TABLES.INDICES);
    assert.equal(indicesCall?.options?.authoritativeReadMode, 'owner_rpc_required');
    assert.equal(indicesCall?.options?.leaderMode, 'required');
    assert.equal(
      indicesCall?.options?.ownerFactFloor?.partitionId,
      INITIAL_PARTITION_IDS[TABLES.INDICES],
    );

    await acquireIndexBuildTransitionRecord(nodeA, {
      tableId: 'users', workflowId: 'gsi-deferred-resp', indexName: 'idx_d', isGlobal: true,
    });
    nowMs += 60_000;
    const deferredGateway = {
      ...gateway,
      async readRows(tableName, sql, params = [], options = {}) {
        if (tableName === TABLES.INDICES) return {outcome: 'DEFERRED'};
        return baseReadRows(tableName, sql, params, options);
      },
    };
    const nodeDeferred = new IndexService({
      nodeId: 'node-D',
      timeSource,
      controlPlaneSystemTableGateway: deferredGateway,
      systemTableCache: {},
    });
    const skippedDeferred = await recoverIndexBuildRecords(nodeDeferred);
    assert.equal(skippedDeferred.length, 0, 'non-success {outcome: DEFERRED} must retain occupancy');

    // Fresh leader with currentTermApplied: false (election log not applied) retains occupancy!
    const freshLeaderGateway = {
      ...gateway,
      async readRows(tableName, sql, params = [], options = {}) {
        const res = await baseReadRows(tableName, sql, params, options);
        if (tableName === TABLES.INDICES) {
          return {
            ...res,
            readAuthorityWitness: {...res.readAuthorityWitness, currentTermApplied: false},
          };
        }
        return res;
      },
    };
    const nodeFreshLeader = new IndexService({
      nodeId: 'node-E',
      timeSource,
      controlPlaneSystemTableGateway: freshLeaderGateway,
      systemTableCache: {},
    });
    const skippedFresh = await recoverIndexBuildRecords(nodeFreshLeader);
    assert.equal(
      skippedFresh.length,
      0,
      'fresh leader with unapplied election log must retain occupancy via readOwnerFact',
    );
    await releaseIndexBuildTransitionRecord(nodeA, {
      tableId: 'users', workflowId: 'gsi-deferred-resp',
    });

    // B4 + B6: duplicate concurrent CREATE GLOBAL INDEX cannot hijack live occupancy; drop without
    // cached indexMetadata/tableId still releases via pre-drop catalog record.
    let deferredCalls = 0;
    const fakeCoord = {
      catalog: new Map(),
      getCatalogRecord(name) {
        return this.catalog.get(name) || null;
      },
      async createGlobalIndex(_input) {
        deferredCalls += 1;
        if (deferredCalls === 1) {
          this.catalog.set('idx_dup', {
            indexId: 'idx_dup-1', tableId: 'users', tableName: 'users', indexName: 'idx_dup',
          });
          return {indexId: 'idx_dup-1', indexName: 'idx_dup', deferred: true, state: 'CREATING'};
        }
        throw new Error('Index idx_dup already exists');
      },
      async dropGlobalIndex(name) {
        this.catalog.delete(name);
        return {dropped: true};
      },
    };
    nodeA.setGlobalIndexCoordinator(fakeCoord);
    await nodeA._createGlobalIndexEntry({tableName: 'users', indexName: 'idx_dup', isGlobal: true});
    await assert.rejects(
      () => nodeA._createGlobalIndexEntry(
        {tableName: 'users', indexName: 'idx_dup', isGlobal: true},
      ),
      /already exists/u,
    );
    const afterDup = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(
      afterDup.partition_transition_state,
      INDEX_BUILD_RECORD_STATE,
      'failed duplicate CREATE GLOBAL INDEX must NEVER release the live deferred GSI occupancy',
    );
    await nodeA._dropGlobalIndexEntry('idx_dup', null, null, {ifExists: true});
    const afterDrop = gateway.db.prepare('SELECT * FROM tables WHERE table_id = ?').get('users');
    assert.equal(
      afterDrop.partition_transition_state,
      null,
      '_dropGlobalIndexEntry must release occupancy even when indexMetadata and tableId are null',
    );
  } finally {
    gateway.db.close();
  }
});

import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {
  MIGRATION_SQL,
  MigrationCoordinator,
} from '../../src/migration/migration-coordinator.js';
import {
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_STATUS,
  MIGRATION_TYPE,
} from '../../src/migration/migration-constants.js';
import {TABLES} from '../../src/constants/tables.js';

function createInitialSchema() {
  return {
    columns: [
      {name: 'id', type: 'INTEGER', primaryKey: true},
      {name: 'name', type: 'TEXT'},
    ],
  };
}

function createAddColumnSpec(defaultValue = 7) {
  return {
    migrationType: MIGRATION_TYPE.ADD_COLUMN,
    columnName: 'age',
    dataType: 'INTEGER',
    defaultValue,
    sql: `ALTER TABLE users ADD COLUMN age INTEGER DEFAULT ${defaultValue}`,
  };
}

function createSqlitePartitionExecution(rowCount = 6) {
  const database = new Database(':memory:');
  database.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
  for (let id = 1; id <= rowCount; id++) {
    database.prepare(
      'INSERT INTO users (id, name) VALUES (?, ?)',
    ).run(id, `user_${id}`);
  }

  return {
    database,
    async executeOnPartition(_partitionId, sql, params = [], forRead = false) {
      const statement = database.prepare(sql);
      if (forRead || /^\s*SELECT\b/i.test(sql)) {
        return {
          success: true,
          rows: statement.all(...params),
        };
      }
      const info = statement.run(...params);
      return {
        success: true,
        rows: [],
        changes: info.changes,
        lastInsertRowid: info.lastInsertRowid,
      };
    },
    close() {
      database.close();
    },
  };
}

function createIntegrationHarness(options = {}) {
  const sqlite = createSqlitePartitionExecution(options.rowCount || 6);
  const state = {
    tables: [{
      table_id: 'table-1',
      table_name: 'users',
      schema_definition: JSON.stringify(createInitialSchema()),
    }],
    partitions: [{
      partition_id: 'table-1-p1',
      table_id: 'table-1',
    }],
    migrations: [],
    partitionMigrations: [],
    catalogUpdateCount: 0,
    catalogRefusalsRemaining: options.catalogRefusals || 0,
  };

  const sqlCore = {
    queryExecutor: {
      executeOnPartition: async (...args) => sqlite.executeOnPartition(...args),
    },
    async executeQuery(sql, params = []) {
      if (sql === MIGRATION_SQL.SELECT_TABLE_BY_ID) {
        return {success: true, rows: state.tables.filter((row) => row.table_id === params[0])};
      }
      if (sql === MIGRATION_SQL.SELECT_TABLE_BY_NAME) {
        return {success: true, rows: state.tables.filter((row) => row.table_name === params[0])};
      }
      if (sql === MIGRATION_SQL.SELECT_MIGRATIONS_BY_TABLE) {
        return {
          success: true,
          rows: state.migrations
            .filter((row) => row.table_id === params[0])
            .map((row) => ({
              migration_id: row.migration_id,
              status: row.status,
              current_stage: row.current_stage,
            })),
        };
      }
      if (sql === MIGRATION_SQL.SELECT_MIGRATION_BY_ID) {
        return {
          success: true,
          rows: state.migrations.filter((row) => row.migration_id === params[0]),
        };
      }
      if (sql === MIGRATION_SQL.SELECT_PARTITIONS_BY_TABLE) {
        return {
          success: true,
          rows: state.partitions
            .filter((row) => row.table_id === params[0])
            .map((row) => ({partition_id: row.partition_id})),
        };
      }
      if (sql === MIGRATION_SQL.SELECT_PARTITION_MIGRATIONS) {
        return {
          success: true,
          rows: state.partitionMigrations
            .filter((row) => row.migration_id === params[0])
            .map((row) => ({...row})),
        };
      }
      if (sql === MIGRATION_SQL.SELECT_NON_TERMINAL_MIGRATIONS) {
        const terminal = new Set(params.map((value) => String(value || '')));
        return {
          success: true,
          rows: state.migrations
            .filter((row) => !terminal.has(String(row.status || '')))
            .map((row) => ({...row})),
        };
      }
      if (sql === MIGRATION_SQL.INSERT_MIGRATION) {
        state.migrations.push({
          migration_id: params[0],
          table_id: params[1],
          table_name: params[2],
          migration_type: params[3],
          source_schema: params[4],
          target_schema: params[5],
          status: params[6],
          current_stage: params[7],
          error_message: params[8],
          created_at: params[9],
          updated_at: params[10],
          completed_at: params[11],
        });
        return {success: true, changes: 1};
      }
      if (sql === MIGRATION_SQL.INSERT_PARTITION_MIGRATION) {
        state.partitionMigrations.push({
          migration_id: params[0],
          partition_id: params[1],
          status: params[2],
          backfill_cursor: params[3],
          retry_count: params[4],
          error_message: params[5],
          updated_at: params[6],
        });
        return {success: true, changes: 1};
      }
      if (sql === MIGRATION_SQL.UPDATE_MIGRATION_BY_ID) {
        // The engine's answer to `... WHERE migration_id = ? AND status = ?`.
        const row = state.migrations.find((entry) =>
          entry.migration_id === params[5] && entry.status === params[6]);
        if (!row) {
          return {success: true, affectedRows: 0};
        }
        row.status = params[0];
        row.current_stage = params[1];
        row.error_message = params[2];
        row.updated_at = params[3];
        row.completed_at = params[4];
        return {success: true, affectedRows: 1};
      }
      if (sql === MIGRATION_SQL.UPDATE_PARTITION_MIGRATION_BY_PK) {
        // The engine's answer to `... WHERE migration_id = ? AND partition_id
        // = ? AND status = ?`.
        const row = state.partitionMigrations.find((entry) =>
          entry.migration_id === params[4] && entry.partition_id === params[5] &&
          entry.status === params[6]);
        if (!row) {
          return {success: true, affectedRows: 0};
        }
        row.status = params[0];
        row.retry_count = params[1];
        row.error_message = params[2];
        row.updated_at = params[3];
        return {success: true, affectedRows: 1};
      }
      if (sql === MIGRATION_SQL.UPDATE_TABLE_SCHEMA_FROM_SOURCE) {
        // The engine's answer to `... WHERE table_id = ? AND schema_definition = ?`.
        state.catalogUpdateCount += 1;
        if (state.catalogRefusalsRemaining > 0) {
          state.catalogRefusalsRemaining -= 1;
          return {success: false, error: 'catalog write refused'};
        }
        const row = state.tables.find((entry) =>
          entry.table_id === params[2] && entry.schema_definition === params[3]);
        if (row) {
          row.schema_definition = params[0];
        }
        return {success: true, affectedRows: row ? 1 : 0};
      }
      return {success: false, error: `Unhandled SQL: ${sql}`};
    },
  };

  const systemTableCache = {
    filter(tableNameArg, predicate) {
      if (tableNameArg === TABLES.PARTITIONS) {
        return state.partitions.filter(predicate).map((row) => ({...row}));
      }
      return [];
    },
  };

  const coordinator = new MigrationCoordinator({
    sqlCore,
    systemTableCache,
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
    now: () => Date.now(),
  });

  return {
    coordinator,
    sqlite,
    state,
  };
}

test('single-partition migration completes end-to-end', async (t) => {
  const harness = createIntegrationHarness({rowCount: 10});
  try {
    const migrationId = await harness.coordinator.initiateMigration(
      'table-1',
      createAddColumnSpec(11),
    );
    await harness.coordinator.advanceMigration(migrationId);

    const migrationRow = harness.state.migrations.find(
      (row) => row.migration_id === migrationId,
    );
    t.equal(migrationRow.status, MIGRATION_STATUS.COMPLETED);
    // supersedes-sealed-properties: the cutover no longer writes COMPLETED
    // into the partition rows; a partition row records the step that took
    // effect on its partition (the ALTER), and the catalog is the decision.
    t.equal(
      harness.state.partitionMigrations[0].status,
      MIGRATION_STATUS.DUAL_WRITE,
    );
    const catalog = JSON.parse(harness.state.tables[0].schema_definition);
    t.same(catalog.columns.map((column) => column.name), ['id', 'name', 'age']);
    t.equal(catalog[MIGRATION_CATALOG_STAMP_KEY], migrationId);

    const rows = harness.sqlite.database.prepare(
      'SELECT age FROM users ORDER BY id',
    ).all();
    t.equal(rows.length, 10);
    t.equal(rows.every((row) => row.age === 11), true);
  } finally {
    harness.sqlite.close();
  }
});

test('concurrent migration on same table is rejected with conflict', async (t) => {
  const harness = createIntegrationHarness({rowCount: 4});
  try {
    await harness.coordinator.initiateMigration(
      'table-1',
      createAddColumnSpec(5),
    );
    await t.rejects(
      harness.coordinator.initiateMigration(
        'table-1',
        createAddColumnSpec(8),
      ),
    );
  } finally {
    harness.sqlite.close();
  }
});

// supersedes-sealed-properties: this test pinned a failed cutover COMMIT
// rolled back and committed again. The cutover is one catalog
// compare-and-set: a refused write is retried within the bound.
test('a refused cutover catalog write retries and eventually completes', async (t) => {
  const harness = createIntegrationHarness({
    rowCount: 3,
    catalogRefusals: 1,
  });
  try {
    const migrationId = await harness.coordinator.initiateMigration(
      'table-1',
      createAddColumnSpec(13),
    );
    await harness.coordinator.advanceMigration(migrationId);

    const migrationRow = harness.state.migrations.find(
      (row) => row.migration_id === migrationId,
    );
    t.equal(migrationRow.status, MIGRATION_STATUS.COMPLETED);
    t.equal(harness.state.catalogUpdateCount, 2, 'refused once, then applied');
  } finally {
    harness.sqlite.close();
  }
});

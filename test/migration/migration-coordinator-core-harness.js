import Database from 'better-sqlite3';
import {
  MIGRATION_SQL,
  MigrationCoordinator,
} from '../../src/migration/migration-coordinator.js';
import {
  MIGRATION_STAGE_ORDER,
  MIGRATION_STATUS,
  MIGRATION_TERMINAL_STATUSES,
  MIGRATION_TYPE,
} from '../../src/migration/migration-constants.js';
import {TABLES} from '../../src/constants/tables.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {attachOwnStateReads} from './migration-own-state-read-double.js';

export function createInitialSchema() {
  return {
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'name', type: 'TEXT'},
    ],
  };
}

// The coordinator's own spec for an ALTER statement: the ALTER parse and
// MigrationPipeline.buildAlterSpec.
export function alterSpecOf(sql) {
  return new MigrationPipeline({migrationCoordinator: {}})
    .buildAlterSpec(new SQLParser(sql).parse());
}

export function createAlterSpec(migrationType, index = 1) {
  const columnName = `col_${index}`;
  if (migrationType === MIGRATION_TYPE.ADD_COLUMN) {
    return alterSpecOf(`ALTER TABLE users ADD COLUMN ${columnName} TEXT`);
  }
  if (migrationType === MIGRATION_TYPE.DROP_COLUMN) {
    return {
      migrationType,
      columnName: 'name',
      sql: 'ALTER TABLE users DROP COLUMN name',
    };
  }
  if (migrationType === MIGRATION_TYPE.RENAME_COLUMN) {
    return {
      migrationType,
      columnName: 'name',
      newColumnName: `renamed_${index}`,
      sql: `ALTER TABLE users RENAME COLUMN name TO renamed_${index}`,
    };
  }
  return {
    migrationType,
    columnName: 'name',
    dataType: 'INTEGER',
    sql: 'ALTER TABLE users ALTER COLUMN name TYPE INTEGER',
  };
}

export function createSqlitePartitionExecution(options = {}) {
  const database = new Database(':memory:');
  const tableName = options.tableName || 'users';
  database.exec(
    `CREATE TABLE ${tableName} (` +
      'id INTEGER PRIMARY KEY, ' +
      'name TEXT' +
      ')',
  );

  const executeOnPartition = async (
    _partitionId,
    sql,
    params = [],
    forRead = false,
  ) => {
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
  };

  return {
    database,
    executeOnPartition,
    close: () => database.close(),
  };
}

// The engine's answer to `UPDATE schema_migrations ... WHERE migration_id = ?
// AND status = ?`: the applied row count as affectedRows, 0 when the status
// moved; the lane is written with the status. `beforeUpdate` is a schedule's
// seam: another advancer's write that lands before this one applies.
function applyMigrationStatusUpdate(state, params, beforeUpdate) {
  beforeUpdate?.(state, params);
  const row = state.migrations.find(
    (entry) => entry.migration_id === params[6] && entry.status === params[7],
  );
  if (!row) {
    return {success: true, affectedRows: 0};
  }
  row.status = params[0];
  row.current_stage = params[1];
  row.error_message = params[2];
  row.updated_at = params[3];
  row.completed_at = params[4];
  row.active_lane_key = params[5];
  return {success: true, affectedRows: 1};
}

// The engine's answer to the admission's `INSERT OR IGNORE INTO
// schema_migrations`: the row is skipped (affectedRows 0) when its primary
// key or its non-null lane (the UNIQUE active_lane_key) is already held.
function applyMigrationClaim(state, params) {
  const lane = params[12];
  if (state.migrations.some((entry) => entry.migration_id === params[0] ||
      (lane !== null && entry.active_lane_key === lane))) {
    return {success: true, affectedRows: 0};
  }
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
    active_lane_key: lane,
  });
  return {success: true, affectedRows: 1};
}

// The engine's answer to the coordinator's `INSERT OR IGNORE INTO
// schema_migration_partitions`: the row is skipped (affectedRows 0) when its
// (migration_id, partition_id) identity is already held.
function applyPartitionMigrationInsert(state, params) {
  if (state.partitionMigrations.some((row) => row.migration_id === params[0] &&
      row.partition_id === params[1])) {
    return {success: true, affectedRows: 0};
  }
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

// The admission lane's statements, answered as the engine answers them: the
// claim-or-holder read, the claim (INSERT OR IGNORE of the migration row) and
// the partition-row insert. Null for any other statement. Shared by every
// control-plane double of the coordinator.
export function answerLaneSql(state, sql, params) {
  if (sql === MIGRATION_SQL.SELECT_CLAIM_OR_LANE_HOLDER) {
    const rows = state.migrations
      .filter((row) => row.migration_id === params[0] ||
        row.active_lane_key === params[1])
      .map((row) => ({...row}));
    return {success: true, rows};
  }
  if (sql === MIGRATION_SQL.INSERT_MIGRATION) {
    return applyMigrationClaim(state, params);
  }
  if (sql === MIGRATION_SQL.INSERT_PARTITION_MIGRATION) {
    return applyPartitionMigrationInsert(state, params);
  }
  return null;
}

// A seeded migration row holds its table's lane while it is not terminal.
function seededMigrationRow(row) {
  return {active_lane_key: MIGRATION_TERMINAL_STATUSES.has(row.status) ?
    null : row.table_id, ...row};
}

// The engine's answer to a partition row's step, `UPDATE
// schema_migration_partitions ... WHERE migration_id = ? AND partition_id = ?
// AND status = ?`: the applied row count as affectedRows, 0 when the row no
// longer holds the decided-from status.
function applyPartitionStepUpdate(state, params) {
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

// The engine's answer to the cutover's `UPDATE tables SET schema_definition
// = ?, partition_key = ?, ... WHERE table_id = ? AND schema_definition = ?`
// (the WHERE's two values are the last two): the applied row count as
// affectedRows, 0 when the catalog no longer holds the source bytes. `catalog.beforeUpdate` is a
// schedule's seam; `catalog.refusals` answers that many writes refused
// without applying them; `catalog.lostAnswers` applies that many and loses
// their answers.
function applyCatalogUpdate(state, params, catalog) {
  state.catalogUpdateCount += 1;
  catalog.beforeUpdate?.(state, params);
  if (catalog.refusals > 0) {
    catalog.refusals -= 1;
    return {success: false, error: 'catalog write refused'};
  }
  const row = state.tables.find(
    (entry) => entry.table_id === params.at(-2) && entry.schema_definition === params.at(-1),
  );
  if (row) {
    row.schema_definition = params[0];
    row.partition_key = params[1];
  }
  if (catalog.lostAnswers > 0) {
    catalog.lostAnswers -= 1;
    return {success: false, error: 'catalog write answer lost'};
  }
  return {success: true, affectedRows: row ? 1 : 0};
}

// The record columns a `tables` row compares (absent: null/null/0).
function recordColumnsOf(row) {
  return [row.partition_transition_metadata ?? null,
    row.partition_transition_state ?? null,
    Number(row.partition_transition_generation ?? 0)];
}

// The control-plane gateway's answer to the record store's compare-and-swap
// `UPDATE tables SET ... WHERE table_id = ? AND <record columns> = ?`:
// applied only to the row still holding exactly the compared record.
export function createTablesGateway(state) {
  return {
    async updateSystemTableRow(tableName, where, data) {
      const row = tableName === TABLES.TABLES ? state.tables.find((entry) =>
        entry.table_id === where.table_id &&
        JSON.stringify(recordColumnsOf(entry)) === JSON.stringify(recordColumnsOf(where))) :
        null;
      if (row) Object.assign(row, data);
      return {success: true, affectedRows: row ? 1 : 0};
    },
  };
}

// The engine's answer to the bind's certification `UPDATE tables SET
// updated_at = updated_at WHERE table_id = ? AND schema_definition = ?`.
function applyCertification(state, params) {
  const row = state.tables.find((entry) => entry.table_id === params[0] &&
    entry.schema_definition === params[1]);
  return {success: true, affectedRows: row ? 1 : 0};
}

// The authoritative read of a table's record: the double's own row.
export function readRecordsFrom(coordinator, state) {
  coordinator.migrationRecordOwner().readAuthoritativeWorkflowRecord =
    async (recordTableId) => {
      const row = state.tables.find((entry) => entry.table_id === recordTableId);
      return row ? {...row} : null;
    };
}

// The double's answers to the bind's and recovery's `tables` reads, the
// certification and the admission's read of the table's index rows
// (`state.indices`, none when absent), or null for any other statement.
export function answerTableRecordSql(state, sql, params) {
  if (sql === MIGRATION_SQL.SELECT_TABLE_INDEX_COLUMNS) {
    return {success: true, rows: (state.indices || [])
      .filter((row) => row.table_id === params[0]).map((row) => ({...row}))};
  }
  if (sql === MIGRATION_SQL.SELECT_TABLE_RECORD) {
    const table = state.tables.find((row) => row.table_id === params[0]);
    return {success: true, rows: table ? [{...table}] : []};
  }
  if (sql === MIGRATION_SQL.SELECT_MIGRATION_OCCUPIED_TABLES) {
    return {success: true, rows: state.tables
      .filter((row) => row.partition_transition_state === params[0])
      .map((row) => ({...row}))};
  }
  if (sql === MIGRATION_SQL.CERTIFY_TABLE_SOURCE) {
    return applyCertification(state, params);
  }
  return null;
}

export function createCoordinatorHarness(options = {}) {
  const initialSchema = options.initialSchema || createInitialSchema();
  const tableId = options.tableId || 'table-1';
  const tableName = options.tableName || 'users';
  const partitions = options.partitions || [
    {partition_id: `${tableId}-p1`, table_id: tableId},
  ];
  const nowValues = Array.isArray(options.nowValues) ? options.nowValues : null;
  let nowCallCount = 0;
  const now = () => {
    if (nowValues && nowCallCount < nowValues.length) {
      return nowValues[nowCallCount++];
    }
    return 1000 + nowCallCount++;
  };

  const state = {
    tables: options.tables || [
      {
        table_id: tableId,
        table_name: tableName,
        schema_definition: JSON.stringify(initialSchema),
      },
    ],
    migrations: options.migrations ?
      options.migrations.map(seededMigrationRow) :
      [],
    partitionMigrations: options.partitionMigrations ?
      options.partitionMigrations.map((row) => ({...row})) :
      [],
    partitions: partitions.map((row) => ({...row})),
    // Defaulted and copied per read by answerTableRecordSql.
    indices: options.indices,
    catalogUpdateCount: 0,
  };
  const catalog = {
    beforeUpdate: options.beforeCatalogUpdate || null,
    lostAnswers: options.lostCatalogAnswers || 0,
    refusals: options.catalogRefusals || 0,
  };
  const partitionExecution =
    typeof options.executeOnPartition === 'function' ?
      options.executeOnPartition :
      async () => ({success: true, rows: []});

  const gateway = createTablesGateway(state);
  const sqlCore = {
    getControlPlaneSystemTableGateway: () => gateway,
    queryExecutor: {
      executeOnPartition: (...args) => partitionExecution(...args),
    },
    async executeQuery(sql, params = []) {
      if (sql === MIGRATION_SQL.SELECT_TABLE_BY_ID) {
        const table =
          state.tables.find((row) => row.table_id === params[0]) || null;
        return {success: true, rows: table ? [{...table}] : []};
      }
      if (sql === MIGRATION_SQL.SELECT_TABLE_BY_NAME) {
        const table =
          state.tables.find((row) => row.table_name === params[0]) || null;
        return {success: true, rows: table ? [{...table}] : []};
      }
      const tableRecordAnswer = answerTableRecordSql(state, sql, params);
      if (tableRecordAnswer) {
        return tableRecordAnswer;
      }
      const laneAnswer = answerLaneSql(state, sql, params);
      if (laneAnswer) {
        return laneAnswer;
      }
      if (sql === MIGRATION_SQL.SELECT_MIGRATION_BY_ID) {
        const row = state.migrations.find(
          (entry) => entry.migration_id === params[0],
        );
        return {success: true, rows: row ? [{...row}] : []};
      }
      if (sql === MIGRATION_SQL.SELECT_PARTITIONS_BY_TABLE) {
        const rows = state.partitions
          .filter((row) => row.table_id === params[0])
          .map((row) => ({partition_id: row.partition_id}));
        return {success: true, rows};
      }
      if (sql === MIGRATION_SQL.SELECT_PARTITION_MIGRATIONS) {
        const rows = state.partitionMigrations
          .filter((row) => row.migration_id === params[0])
          .sort((a, b) => (a.partition_id < b.partition_id ? -1 : 1))
          .map((row) => ({...row}));
        return {success: true, rows};
      }
      if (sql === MIGRATION_SQL.SELECT_NON_TERMINAL_MIGRATIONS) {
        const terminal = new Set(params.map((value) => String(value || '')));
        const rows = state.migrations
          .filter((row) => !terminal.has(String(row.status || '')))
          .map((row) => ({...row}));
        return {success: true, rows};
      }
      if (sql === MIGRATION_SQL.UPDATE_MIGRATION_BY_ID) {
        return applyMigrationStatusUpdate(state, params, options.beforeMigrationUpdate);
      }
      if (sql === MIGRATION_SQL.UPDATE_PARTITION_MIGRATION_BY_PK) {
        return applyPartitionStepUpdate(state, params);
      }
      if (sql === MIGRATION_SQL.UPDATE_TABLE_SCHEMA_FROM_SOURCE) {
        return applyCatalogUpdate(state, params, catalog);
      }
      return {success: false, error: `Unhandled SQL in test harness: ${sql}`};
    },
  };

  // The coordinator reads its own state through the gateway's committed read.
  const ownStateReplica = attachOwnStateReads(sqlCore);

  const systemTableCache = {
    filter(tableNameArg, predicate) {
      if (tableNameArg === TABLES.PARTITIONS) {
        return state.partitions.filter(predicate).map((row) => ({...row}));
      }
      return [];
    },
  };

  const logger = options.logger || {
    info() {},
    warn() {},
    error() {},
    debug() {},
  };

  const coordinator = new MigrationCoordinator({
    sqlCore,
    systemTableCache,
    logger,
    now,
  });
  readRecordsFrom(coordinator, state);

  return {
    coordinator,
    ownStateReplica,
    state,
    tableId,
    tableName,
    now,
  };
}

export function expectedTransitionAllowed(fromStage, toStage) {
  if (fromStage === toStage) {
    return true;
  }
  // FAILED only from PENDING: from DUAL_WRITE on the migration is recovered
  // forward.
  if (toStage === MIGRATION_STATUS.FAILED) {
    return fromStage === MIGRATION_STATUS.PENDING;
  }
  const fromIndex = MIGRATION_STAGE_ORDER.indexOf(fromStage);
  const toIndex = MIGRATION_STAGE_ORDER.indexOf(toStage);
  if (fromIndex < 0 || toIndex < 0) {
    return false;
  }
  return toIndex > fromIndex;
}


// Partition state-table bootstrap: schema-driven CREATE TABLE and index
// creation, extracted verbatim from partition-service-raft-init-base.js (S4
// file-size relief). The service owns the open database handle and schema;
// this module owns only the DDL.

import {isDeepStrictEqual} from 'node:util';
import {BOOTSTRAP_MEMBERSHIP_SOURCE} from '../raft/raft-committed-membership-constants.js';
import {PARTITION_SERVICE_LOG_MSG, PARTITION_SERVICE_SQL_FRAGMENT} from './partition-service-constants.js';
import {COLUMN} from '../constants/columns.js';
import {RaftRsDurableStore} from '../raft/raft-rs-durable-store.js';
import {
  generateCreateIndexSQL,
} from '../bootstrap/system-table-schema-sql.js';
import {
  NODES_SCHEMA_UNSUPPORTED, PARTITIONS_SCHEMA_UNSUPPORTED, SCHEMA_MIGRATIONS_SCHEMA_UNSUPPORTED,
  SYSTEM_TABLE_SCHEMA_REFUSAL_SOURCE,
} from '../bootstrap/system-table-schema-shared-constants.js';
import {
  SYSTEM_TABLE_NAME, PARTITIONS_SCHEMA, getSchemaByTableName,
} from '../bootstrap/system-table-schemas-constants.js';
import {
  renderTableDefinitionSql,
  renderTableDefinitionSqlIfAbsent,
} from '../query/sql-table-definition.js';

const PARTITION_TABLE_OBSERVATION = Object.freeze({
  COMPLETE: 'complete', UNAVAILABLE: 'unavailable', CONTRARY: 'contrary',
});
const IDEMPOTENT_SQL = ' IF NOT EXISTS';
const NAMED_SCHEMA_OBJECT_SQL = 'SELECT 1 FROM sqlite_schema WHERE name = ? COLLATE NOCASE';
const SCHEMA_OBJECTS_SQL =
  'SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? ORDER BY type, name';

// Read the original physical creator's shape, even when the table has no
// rows. This does not call its open/migration functions. Exact owned CREATE
// bytes also exclude added CHECK/FK/STRICT constraints invisible in rows.
// SQLite's schema record omits IF NOT EXISTS from these producer statements.
function readPartitionServiceTableSchemaIn(db, schema) {
  const objects = db.prepare(SCHEMA_OBJECTS_SQL).all(schema.tableName);
  const table = objects.find(({type}) => type === 'table');
  // A reserved application name occupied by a view is readable contrary
  // schema, even if evaluating that view (including table_info) would fail.
  if (objects.some((object) => object.name === schema.tableName && object !== table)) {
    return {objects, state: PARTITION_TABLE_OBSERVATION.CONTRARY};
  } else {
    return readPartitionTableDefinitionIn(db, schema, objects, table);
  }
}

function readPartitionTableDefinitionIn(db, schema, objects, table) {
  const columns = db.prepare(`PRAGMA table_info(${quoteSqliteIdentifier(schema.tableName)})`).all();
  const missingColumns = schema.columns.filter(({name}) =>
    !columns.some((column) => column.name === name)).map(({name}) => name);
  const observation = {columns, objects, missingColumns};
  const expectedIndexes = generateCreateIndexSQL(schema).map((sql) =>
    sql.replace(IDEMPOTENT_SQL, ''));
  const indexes = objects.filter(({type, sql}) => type === 'index' && sql !== null);
  // Only the SQL transaction origin owner installs a trigger. Its exact
  // contents/position are assessed by that owner in the same caller snapshot.
  const triggers = objects.filter(({type}) => type === 'trigger');
  if (!table || missingColumns.length > 0) {
    return {...observation, state: PARTITION_TABLE_OBSERVATION.UNAVAILABLE};
  } else if (columns.length !== schema.columns.length ||
      table.sql !== renderTableDefinitionSql(schema.tableName, schema)) {
    return {...observation, state: PARTITION_TABLE_OBSERVATION.CONTRARY};
  } else if (indexes.some(({sql}) => !expectedIndexes.includes(sql))) {
    return {...observation, state: PARTITION_TABLE_OBSERVATION.CONTRARY};
  } else if (indexes.length !== expectedIndexes.length) {
    return {...observation, state: PARTITION_TABLE_OBSERVATION.UNAVAILABLE};
  } else if (schema.tableName !== SYSTEM_TABLE_NAME.SQL_TRANSACTIONS && triggers.length > 0) {
    return {...observation, state: PARTITION_TABLE_OBSERVATION.CONTRARY};
  } else {
    return {...observation, state: PARTITION_TABLE_OBSERVATION.COMPLETE};
  }
}

function quoteSqliteIdentifier(identifier) {
  return PARTITION_SERVICE_SQL_FRAGMENT.DOUBLE_QUOTE +
    String(identifier).replaceAll(
      PARTITION_SERVICE_SQL_FRAGMENT.DOUBLE_QUOTE,
      PARTITION_SERVICE_SQL_FRAGMENT.DOUBLE_QUOTE.repeat(2),
    ) +
    PARTITION_SERVICE_SQL_FRAGMENT.DOUBLE_QUOTE;
}

const attemptDomain = PARTITIONS_SCHEMA.columns.find(({name}) =>
  name === COLUMN.SPLIT_DESCRIPTOR_ATTEMPT).checkSql;

// The declared format includes the domain of every retained attempt. Check data as
// well as DDL: SQLite can read an image written with ignore_check_constraints.
export function partitionDescriptorsAreCurrentIn(db) {
  return readPartitionServiceTableSchemaIn(db, PARTITIONS_SCHEMA).state ===
    PARTITION_TABLE_OBSERVATION.COMPLETE &&
    !db.prepare(`SELECT 1 FROM partitions WHERE NOT (${attemptDomain}) LIMIT 1`).get();
}

// The system tables opened only in their exact current shape (no in-place
// upgrade): each one's typed refusal, and what that shape requires.
const EXACT_SHAPE_SYSTEM_TABLES = new Map([
  [SYSTEM_TABLE_NAME.NODES, Object.freeze({code: NODES_SCHEMA_UNSUPPORTED,
    label: 'NODES', requires: ''})],
  [SYSTEM_TABLE_NAME.PARTITIONS, Object.freeze({code: PARTITIONS_SCHEMA_UNSUPPORTED,
    label: 'PARTITIONS', requires: ''})],
  [SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS, Object.freeze({
    code: SCHEMA_MIGRATIONS_SCHEMA_UNSUPPORTED, label: SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS,
    requires: ' (the current shape holds the migration lane active_lane_key under ' +
      'the unique idx_schema_migrations_active_lane)'})],
]);

function refuseSystemTableSchema(tableName, source) {
  const {code, label, requires} = EXACT_SHAPE_SYSTEM_TABLES.get(tableName);
  throw Object.assign(new Error(`${code}: unsupported ${label} schema in ${source}${requires}`), {
    code, source,
  });
}

function openCurrentSystemTable(service) {
  const current = getSchemaByTableName(service.tableName);
  const descriptorTable = current === PARTITIONS_SCHEMA;
  const refuse = (source) => refuseSystemTableSchema(current.tableName, source);
  const declared = service.schema;
  if (!isDeepStrictEqual(declared, current)) refuse(SYSTEM_TABLE_SCHEMA_REFUSAL_SOURCE.CATALOG);

  service.db.transaction(() => {
    const existing = service.db.prepare(NAMED_SCHEMA_OBJECT_SQL)
      .get(current.tableName);
    if (!existing) {
      if (service.bootstrapMembership?.kind === BOOTSTRAP_MEMBERSHIP_SOURCE.DURABLE_RECORD ||
          (descriptorTable &&
          RaftRsDurableStore.hasDurableRecordIn(service.db, service.partitionId))) {
        refuse(SYSTEM_TABLE_SCHEMA_REFUSAL_SOURCE.SQLITE);
      }
      createTableAndIndexes(service);
    }
    const valid = descriptorTable ? partitionDescriptorsAreCurrentIn(service.db) :
      readPartitionServiceTableSchemaIn(service.db,
        current).state === PARTITION_TABLE_OBSERVATION.COMPLETE;
    if (!valid) refuse(SYSTEM_TABLE_SCHEMA_REFUSAL_SOURCE.SQLITE);
  }).immediate();
}

// Whether a table opens only in its exact current shape: the one set every
// open and replacement path consults.
function isExactShapeSystemTable(tableName) {
  return EXACT_SHAPE_SYSTEM_TABLES.has(tableName);
}

function createPartitionServiceTable(service) {
  if (isExactShapeSystemTable(service.tableName)) {
    openCurrentSystemTable(service);
  } else {
    createTableAndIndexes(service);
  }
}

function createTableAndIndexes(service) {
  if (!service.schema || !service.schema.columns) {
    return;
  }
  const sql = renderTableDefinitionSqlIfAbsent(service.tableName, service.schema);
  service.db.exec(sql);
  const indexSchema =
    service.tableName === SYSTEM_TABLE_NAME.WASM_OPERATIONS ?
      getSchemaByTableName(service.tableName) || service.schema :
      service.schema;
  for (const indexSql of generateCreateIndexSQL(indexSchema)) {
    service.db.exec(indexSql);
  }
  service.logger.debug(PARTITION_SERVICE_LOG_MSG.CREATED_TABLE, {
    tableName: service.tableName,
    partitionId: service.partitionId,
  });
}

export {createPartitionServiceTable, isExactShapeSystemTable,
  readPartitionServiceTableSchemaIn, PARTITION_TABLE_OBSERVATION};

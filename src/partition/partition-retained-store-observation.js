// Read-only SQLite mechanics shared by the existing retained application
// stores. Each caller supplies its own complete projection and owned DDL;
// this module defines no bootstrap eligibility or application schema.
import {
  PARTITION_COMMITTED_STATEMENT_FORMAT,
  PARTITION_COMMITTED_STATEMENT_OUTCOME_SQL,
} from './partition-committed-statement-outcome-constants.js';

const RETAINED_STORE_ERROR = Object.freeze({
  SCHEMA_UNAVAILABLE: 'partition_retained_store_schema_unavailable',
  SCHEMA_CONTRARY: 'partition_retained_store_schema_contrary',
  ROW_CONTRARY: 'partition_retained_store_row_contrary',
});
const SCHEMA_OBJECTS =
  'SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? ORDER BY type, name';
const NAMED_SCHEMA_OBJECT = 'SELECT type FROM sqlite_schema WHERE name = ?';
const SCHEMA_KIND = Object.freeze({TABLE: 'table', INDEX: 'index', TRIGGER: 'trigger'});
const SQL_FORMAT = Object.freeze({IDEMPOTENT: ' IF NOT EXISTS', SPACE: ' ', CAPTURE: '$1'});

function retainedStoreError(code, table) {
  return Object.assign(new Error(code), {code, table});
}

function retainedStoreTableExistsIn(db, table) {
  if (!db.inTransaction) {
    throw retainedStoreError(RETAINED_STORE_ERROR.SCHEMA_UNAVAILABLE, table);
  }
  const object = db.prepare(NAMED_SCHEMA_OBJECT).get(table);
  if (object === undefined) return false;
  if (object.type !== SCHEMA_KIND.TABLE) {
    throw retainedStoreError(RETAINED_STORE_ERROR.SCHEMA_CONTRARY, table);
  }
  return true;
}

// These internal owners use unquoted identifiers and no string literals in
// their DDL. Normalize only formatting and SQLite's removal of IF NOT EXISTS;
// keep every constraint, type, default, column and index in the comparison.
// ALTER ADD COLUMN from an older owner produces the same normalized shape.
function normalizedOwnerSql(sql) {
  return sql.replace(SQL_FORMAT.IDEMPOTENT, '').replace(/\s+/gu, SQL_FORMAT.SPACE)
    .replace(/\s*([(),=])\s*/gu, SQL_FORMAT.CAPTURE).trim();
}

// The stored definition of a retained store table, its indexes and its
// triggers against the owner's DDL: SCHEMA_UNAVAILABLE when the table or an
// owned index is missing, SCHEMA_CONTRARY when any of them differs. It reads
// only the schema, so a table SQLite cannot compile (an unknown collation or
// module) is still refused typed.
function assertRetainedStoreDefinitionIn(db, {table, create, indexes = []}) {
  const objects = db.prepare(SCHEMA_OBJECTS).all(table);
  const definition = objects.find(({type}) => type === SCHEMA_KIND.TABLE);
  if (!definition) throw retainedStoreError(RETAINED_STORE_ERROR.SCHEMA_UNAVAILABLE, table);
  const actualIndexes = objects.filter(({type, sql}) => type === SCHEMA_KIND.INDEX && sql !== null);
  const expectedIndexes = indexes.map(normalizedOwnerSql);
  if (normalizedOwnerSql(definition.sql) !== normalizedOwnerSql(create) ||
      objects.some(({type}) => type === SCHEMA_KIND.TRIGGER) ||
      actualIndexes.some(({sql}) => !expectedIndexes.includes(normalizedOwnerSql(sql)))) {
    throw retainedStoreError(RETAINED_STORE_ERROR.SCHEMA_CONTRARY, table);
  }
  if (actualIndexes.length !== expectedIndexes.length) {
    throw retainedStoreError(RETAINED_STORE_ERROR.SCHEMA_UNAVAILABLE, table);
  }
}

function readRetainedStoreRowsIn(db, {table, select, create, indexes = []}) {
  if (!retainedStoreTableExistsIn(db, table)) {
    throw retainedStoreError(RETAINED_STORE_ERROR.SCHEMA_UNAVAILABLE, table);
  }
  // A complete explicit projection proves required columns exist even when
  // the table is empty. A failed prepare is unavailable, never empty evidence.
  const statement = db.prepare(select).safeIntegers(true);
  assertRetainedStoreDefinitionIn(db, {table, create, indexes});
  return statement.all();
}

function isStoredInteger(value, minimum = null) {
  return typeof value === 'bigint' && (minimum === null || value >= minimum);
}

function isStoredNullableText(value) {
  return value === null || typeof value === 'string';
}

function isStoredNullableInteger(value, minimum = null) {
  return value === null || isStoredInteger(value, minimum);
}

const RETAINED_STORE_FORMAT_REFUSALS = Object.freeze(new Set(
  Object.values(RETAINED_STORE_ERROR)));

function outcomeTableFormatIn(db) {
  const sql = PARTITION_COMMITTED_STATEMENT_OUTCOME_SQL;
  try {
    if (!retainedStoreTableExistsIn(db, sql.TABLE)) {
      return PARTITION_COMMITTED_STATEMENT_FORMAT.ABSENT;
    }
    readRetainedStoreRowsIn(db, {table: sql.TABLE, select: sql.FORMAT_PROBE,
      create: sql.CREATE_TABLE});
    return PARTITION_COMMITTED_STATEMENT_FORMAT.CURRENT;
  } catch (error) {
    if (RETAINED_STORE_FORMAT_REFUSALS.has(error?.code)) {
      return PARTITION_COMMITTED_STATEMENT_FORMAT.UNSUPPORTED;
    }
    throw error;
  }
}

function detectCommittedStatementOutcomeFormat(db) {
  const outcome = db.transaction(() => outcomeTableFormatIn(db))();
  const columns = Object.freeze(db
    .prepare(PARTITION_COMMITTED_STATEMENT_OUTCOME_SQL.TABLE_COLUMNS)
    .all().map((column) => column.name));
  return Object.freeze({outcome, columns});
}

export {RETAINED_STORE_ERROR, assertRetainedStoreDefinitionIn, retainedStoreError,
  retainedStoreTableExistsIn,
  readRetainedStoreRowsIn, detectCommittedStatementOutcomeFormat,
  isStoredInteger, isStoredNullableText, isStoredNullableInteger};

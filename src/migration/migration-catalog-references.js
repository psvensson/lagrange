// The catalog references a RENAME or DROP can leave naming the old column
// (census of 2026-12-06, Quest renamed-column-catalog-references), and the
// RENAME rewrite of the names the target schema keeps. Not an owner: the
// migration's target-schema builder, its admission check and its cutover
// (migration-coordinator.js, the only importer, which hands the cutover's one
// helper to its stage methods) call these helpers; they decide nothing on
// their own. The coordinator passes its own typed admission
// error and JSON reader, so each exists once.
import {resolveDeclaredPrimaryKeyColumns} from '../partition/partition-boundary-representation.js';
import {derivePartitionKey} from '../query/table-creation-service-schema-derivation.js';
import {
  MIGRATION_CATALOG_REFERENCE,
  MIGRATION_ERROR_CODE,
  MIGRATION_ERROR_MSG,
  MIGRATION_TABLE_CONSTRAINT_TYPE,
  MIGRATION_TYPE,
} from './migration-constants.js';

const LOCAL_STR_STRING = 'string';
const LOCAL_NUM_ZERO = 0;
const LOCAL_NUM_ONE = 1;
const ASCII_UPPERCASE = /[A-Z]/gu;

/**
 * The census and rewrite helpers over the coordinator's admission error and
 * JSON reader.
 * @param {Object} deps - {admissionError, parseJsonSafe}.
 * @return {Object} The helpers the builder and admission call.
 */
function createMigrationCatalogReferences({admissionError, parseJsonSafe}) {
  // The catalog's references to a column (census of 2026-12-06, Quest
  // renamed-column-catalog-references). Identifiers compare as SQLite compares
  // them: folding ASCII A to Z only (every comparison here goes through it).
  function foldIdentifier(name) {
    return String(name).replace(ASCII_UPPERCASE, (letter) => letter.toLowerCase());
  }

  function sameIdentifier(left, right) {
    return foldIdentifier(left) === foldIdentifier(right);
  }

  function namesColumn(names, columnName) {
    return Array.isArray(names) && names.some((name) => sameIdentifier(name, columnName));
  }

  function constraintsOfType(schema, type) {
    return (Array.isArray(schema?.tableConstraints) ? schema.tableConstraints : [])
      .filter((constraint) => String(constraint?.type).toUpperCase() === type);
  }

  // The key columns, read by the one owner every router reads them with.
  function keyColumnsOf(schema) {
    return resolveDeclaredPrimaryKeyColumns({schema});
  }

  function isKeyColumn(schema, columnName) {
    return namesColumn(keyColumnsOf(schema), columnName) ||
      constraintsOfType(schema, MIGRATION_TABLE_CONSTRAINT_TYPE.PRIMARY_KEY)
        .some((constraint) => namesColumn(constraint.columns, columnName));
  }

  function isUniqueColumn(schema, columnName) {
    return (schema.columns || []).some((column) =>
      column?.unique === true && sameIdentifier(column.name, columnName)) ||
      constraintsOfType(schema, MIGRATION_TABLE_CONSTRAINT_TYPE.UNIQUE)
        .some((constraint) => namesColumn(constraint.columns, columnName));
  }

  // A CHECK text names a column when the name occurs in it (case-insensitively)
  // with no identifier character on either side: bare, "quoted", `quoted` or
  // [quoted]. Conservative: an occurrence inside a string literal counts too,
  // a refusal the user can act on rather than a missed reference.
  const IDENTIFIER_CHARACTER = /[A-Za-z0-9_$]/u;
  function checkTextNames(checkSql, columnName) {
    const text = foldIdentifier(checkSql);
    const name = foldIdentifier(columnName);
    for (let at = text.indexOf(name); at >= LOCAL_NUM_ZERO;
      at = text.indexOf(name, at + LOCAL_NUM_ONE)) {
      const before = text.charAt(at - LOCAL_NUM_ONE);
      const after = text.charAt(at + name.length);
      if (!IDENTIFIER_CHARACTER.test(before) && !IDENTIFIER_CHARACTER.test(after)) {
        return true;
      }
    }
    return false;
  }

  // Every CHECK text of the schema; a DROP leaves out the dropped column's own
  // (it goes with the column).
  function checkTextsOf(schema, operation) {
    const dropped = operation.migrationType === MIGRATION_TYPE.DROP_COLUMN ?
      operation.columnName : null;
    const columnChecks = (schema.columns || [])
      .filter((column) => column?.checkSql && !(dropped && sameIdentifier(column.name, dropped)))
      .map((column) => column.checkSql);
    const tableChecks = constraintsOfType(schema, MIGRATION_TABLE_CONSTRAINT_TYPE.CHECK)
      .map((constraint) => constraint.checkSql).filter(Boolean);
    return [...columnChecks, ...tableChecks];
  }

  // The source-bytes part that blocks the change (the reason text), or null.
  function sourceReferenceBlocking(schema, operation) {
    if (typeof schema.baseTableName === LOCAL_STR_STRING) {
      return MIGRATION_CATALOG_REFERENCE.GLOBAL_INDEX_DATASET;
    }
    const drops = operation.migrationType === MIGRATION_TYPE.DROP_COLUMN;
    if (!drops && operation.migrationType !== MIGRATION_TYPE.RENAME_COLUMN) {
      return null;
    }
    const checks = checkTextsOf(schema, operation);
    if (checks.some((text) => checkTextNames(text, operation.columnName))) {
      return MIGRATION_CATALOG_REFERENCE.CHECK;
    }
    if (drops && isKeyColumn(schema, operation.columnName)) {
      return MIGRATION_CATALOG_REFERENCE.KEY;
    }
    return drops && isUniqueColumn(schema, operation.columnName) ?
      MIGRATION_CATALOG_REFERENCE.UNIQUE :
      null;
  }

  // The index row that names the column (the reason text), or null. A global
  // index also records the base key (its own row's basePrimaryKeyColumns). A
  // row whose column list cannot be read is taken as naming it.
  function indexReferenceBlocking(indexRows, schema, operation) {
    for (const row of indexRows) {
      const columnNames = parseJsonSafe(row.column_names, null);
      const named = !Array.isArray(columnNames) ||
        namesColumn(columnNames, operation.columnName) ||
        (Number(row.is_global) === LOCAL_NUM_ONE && isKeyColumn(schema, operation.columnName));
      if (named) {
        return `${MIGRATION_CATALOG_REFERENCE.INDEX_PREFIX}${row.index_name}` +
          MIGRATION_CATALOG_REFERENCE.INDEX_REMEDY;
      }
    }
    return null;
  }

  function catalogReferenceRefusal(operation, reason) {
    return admissionError(MIGRATION_ERROR_CODE.SPEC_INVALID_FOR_SOURCE,
      `${MIGRATION_ERROR_MSG.SPEC_INVALID_FOR_SOURCE_PREFIX}` +
      `${operation.migrationType} ${operation.columnName}: ${reason}`,
      {retryable: false});
  }

  // A RENAME's rewrite of a list of column names.
  function renamedNames(names, operation) {
    return names.map((name) => (sameIdentifier(name, operation.columnName) ?
      operation.newColumnName :
      name));
  }

  function renamedConstraints(constraints, operation) {
    return constraints.map((constraint) => (Array.isArray(constraint?.columns) ?
      {...constraint, columns: renamedNames(constraint.columns, operation)} :
      constraint));
  }

  // The partition key of a target schema, derived as CREATE TABLE derives it
  // from the key columns; throws for a schema without key columns. The one
  // rule: admission refuses a target with it, and the cutover derives the key
  // it writes with it (the stored target carries no copy).
  function derivedPartitionKey(targetSchema) {
    return derivePartitionKey(keyColumnsOf(targetSchema));
  }

  // A target without key columns is refused at admission.
  function targetPartitionKey(targetSchema, operation) {
    try {
      return derivedPartitionKey(targetSchema);
    } catch (error) {
      throw admissionError(MIGRATION_ERROR_CODE.SPEC_INVALID_FOR_SOURCE,
        `${MIGRATION_ERROR_MSG.SPEC_INVALID_FOR_SOURCE_PREFIX}` +
        `${operation.migrationType} ${operation.columnName}: ${error.message}`,
        {cause: error, retryable: false});
    }
  }

  return {
    catalogReferenceRefusal,
    derivedPartitionKey,
    indexReferenceBlocking,
    renamedConstraints,
    renamedNames,
    sourceReferenceBlocking,
    targetPartitionKey,
  };
}

export {createMigrationCatalogReferences};

/**
 * Quest column-identifier-equality-is-sqlites: two column names are the same
 * column exactly when SQLite says so (ASCII A-Z fold to one case; every other
 * character compares exact code unit).
 *
 * Covers receipts:
 * - w-rename-non-ascii-case-keeps-constraint-column
 * - w-create-key-flag-non-ascii
 * - w-rename-old-name-any-ascii-case
 * - w-rename-onto-ascii-case-variant-refused-at-admission
 * - one-identifier-equality
 *
 * REAL: SQLParser, TableCreationService schema derivation
 * (buildSchemaDefinition, requireBinaryKeyColumns, derivePartitionKey),
 * renderTableDefinitionSql, resolveDeclaredPartitionKeyType
 * (resolveColumnTypeFromSchema), MigrationPipeline, MigrationCoordinator
 * (assertSpecAgainstSource, buildTargetSchema, cutover), and better-sqlite3
 * executing both the altered partition's ALTER and the founded table's DDL.
 * SUBSTITUTED: the control-plane SQL executor (migration-coordinator-core-harness.js).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  MIGRATION_ERROR_CODE,
  MIGRATION_STATUS,
  MIGRATION_TYPE,
} from '../../src/migration/migration-constants.js';
import {MigrationCoordinator} from '../../src/migration/migration-coordinator.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {
  PARTITION_BOUNDARY_KEY_TYPE,
  resolveDeclaredPartitionKeyType,
} from '../../src/partition/partition-boundary-representation.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import * as sqliteIdentifier from '../../src/query/sqlite-identifier.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {renderTableDefinitionSql} from '../../src/query/sql-table-definition.js';
import {
  buildSchemaDefinition,
  derivePartitionKey,
} from '../../src/query/table-creation-service-schema-derivation.js';
import {createCoordinatorHarness} from './migration-coordinator-core-harness.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) config.initialize();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TABLE = 'items';
const ADVANCES = 12;
const KELVIN_SIGN = '\u212A';
const LATIN_LONG_S = '\u017F';
const TURKISH_DOTTED_I = '\u0130';
const CALLER_SOURCE_PATHS = Object.freeze([
  'src/migration/migration-coordinator.js',
  'src/migration/migration-catalog-references.js',
  'src/query/sql-parser-schema-mutation-methods.js',
  'src/query/table-creation-service-schema-derivation.js',
  'src/partition/partition-boundary-representation.js',
]);

function schemaOf(createSql) {
  const ast = new SQLParser(createSql).parse();
  return {tableName: TABLE, ...buildSchemaDefinition(ast.columns, ast)};
}

function outcomeOf(promise) {
  return promise.then((answer) => ({answer}), (thrown) => ({thrown}));
}

function sqliteTableDeclaration(db) {
  const columns = db.prepare(`PRAGMA table_info(${TABLE})`).all().map((column) => ({
    name: column.name,
    type: column.type,
    pk: column.pk,
  }));
  const unique = db.prepare(`PRAGMA index_list(${TABLE})`).all()
    .filter((index) => index.unique)
    .map((index) => ({
      origin: index.origin,
      columns: db.prepare(`PRAGMA index_info("${index.name}")`).all()
        .map((column) => column.name),
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return {columns, unique};
}

function foundedDeclarationOf(schema) {
  const db = new Database(':memory:');
  try {
    db.exec(renderTableDefinitionSql(TABLE, schema));
    return sqliteTableDeclaration(db);
  } finally {
    db.close();
  }
}

async function alterOverCoreHarness(sourceSchema, sql) {
  const partitionId = `${TABLE}-p1`;
  const db = new Database(':memory:');
  db.exec(renderTableDefinitionSql(TABLE, sourceSchema));
  const deliveries = [];
  const harness = createCoordinatorHarness({
    tableId: TABLE,
    tableName: TABLE,
    initialSchema: sourceSchema,
    partitions: [{partition_id: partitionId, table_id: TABLE}],
    logger: {info() {}, warn() {}, debug() {}, error() {}},
    executeOnPartition: async (targetPartitionId, stepSql) => {
      deliveries.push(targetPartitionId);
      try {
        db.exec(stepSql);
        return {success: true, rows: []};
      } catch (error) {
        return {success: false, error: error.message, rows: []};
      }
    },
  });
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  const catalogBefore = structuredClone(harness.state.tables);
  const pipeline = new MigrationPipeline({migrationCoordinator: harness.coordinator});
  const admission = await outcomeOf(pipeline.handleAlterTable(new SQLParser(sql).parse()));
  const statusOf = () => harness.state.migrations[0]?.status ?? null;
  for (let advance = 0; admission.answer && advance < ADVANCES &&
      statusOf() !== MIGRATION_STATUS.COMPLETED; advance += 1) {
    await harness.coordinator.advanceMigration(admission.answer.migrationId);
  }
  const partitionDecl = sqliteTableDeclaration(db);
  const catalogRow = harness.state.tables[0];
  const catalogSchema = JSON.parse(catalogRow.schema_definition);
  db.close();
  return {
    admission,
    catalogBefore,
    catalogRow,
    catalogSchema,
    deliveries,
    harness,
    partitionDecl,
    status: statusOf(),
  };
}

function assertRefusedAtAdmission(run, label) {
  assert.deepEqual({
    code: run.admission.thrown?.code,
    retryable: run.admission.thrown?.retryable,
    deliveries: run.deliveries.length,
    migrations: run.harness.state.migrations.length,
    catalog: run.harness.state.tables,
  }, {
    code: MIGRATION_ERROR_CODE.SPEC_INVALID_FOR_SOURCE,
    retryable: false,
    deliveries: 0,
    migrations: 0,
    catalog: run.catalogBefore,
  }, `${label}: ${run.admission.thrown?.message ?? `admitted (${run.status})`}`);
}

function sqliteTreatsColumnsAsSame(left, right) {
  const db = new Database(':memory:');
  try {
    const q = sqliteIdentifier.renderSqliteIdentifier;
    db.exec(`CREATE TABLE probe (${q(left)} TEXT, ${q(right)} TEXT)`);
    return false;
  } catch (error) {
    if (/duplicate column name/iu.test(error.message)) {
      return true;
    }
    throw error;
  } finally {
    db.close();
  }
}

test('w-rename-non-ascii-case-keeps-constraint-column: RENAME "ä" TO x keeps UNIQUE ("Ä") ' +
  'in both catalog and founded table, matching the altered SQLite partition', async (t) => {
  const createSql = `CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, "ä" TEXT, "Ä" TEXT, ` +
    'UNIQUE ("Ä"))';
  const renameRun = await alterOverCoreHarness(schemaOf(createSql),
    `ALTER TABLE ${TABLE} RENAME COLUMN "ä" TO x`);
  const dropRun = await alterOverCoreHarness(schemaOf(createSql),
    `ALTER TABLE ${TABLE} DROP COLUMN "ä"`);
  t.diagnostic(`MEASURED rename=${renameRun.status} constraints=` +
    `${JSON.stringify(renameRun.catalogSchema.tableConstraints)} drop=${dropRun.status}`);
  assert.equal(renameRun.status, MIGRATION_STATUS.COMPLETED);
  assert.equal(dropRun.status, MIGRATION_STATUS.COMPLETED);
  assert.deepEqual(renameRun.catalogSchema.columns.map((c) => c.name), ['id', 'x', 'Ä']);
  assert.deepEqual(renameRun.catalogSchema.tableConstraints, [{type: 'UNIQUE', columns: ['Ä']}]);
  assert.deepEqual(foundedDeclarationOf(renameRun.catalogSchema), renameRun.partitionDecl);
  assert.deepEqual(foundedDeclarationOf(dropRun.catalogSchema), dropRun.partitionDecl);

  // Founded table enforces UNIQUE ("Ä") and allows duplicate x.
  const foundedDb = new Database(':memory:');
  try {
    foundedDb.exec(renderTableDefinitionSql(TABLE, renameRun.catalogSchema));
    foundedDb.exec(`INSERT INTO ${TABLE} (id, x, "Ä") VALUES (1, 'dup', 'u1')`);
    foundedDb.exec(`INSERT INTO ${TABLE} (id, x, "Ä") VALUES (2, 'dup', 'u2')`);
    assert.throws(
      () => foundedDb.exec(`INSERT INTO ${TABLE} (id, x, "Ä") VALUES (3, 'other', 'u1')`),
      /UNIQUE constraint failed/u,
    );
  } finally {
    foundedDb.close();
  }
});

test('w-create-key-flag-non-ascii: PRIMARY KEY (KELVIN SIGN) flags the Kelvin column, not k, ' +
  'for parser key flag, rendered table, key collation check and key type lookup', (t) => {
  const createSql = `CREATE TABLE ${TABLE} ("k" INTEGER, "${KELVIN_SIGN}" TEXT, note TEXT, ` +
    `PRIMARY KEY ("${KELVIN_SIGN}"))`;
  const ast = new SQLParser(createSql).parse();
  const schema = buildSchemaDefinition(ast.columns, ast);
  const partitionKey = derivePartitionKey(schema.primaryKey);
  const keyType = resolveDeclaredPartitionKeyType({schema, partition_key: partitionKey});
  const founded = foundedDeclarationOf(schema);
  t.diagnostic(`MEASURED flags=${JSON.stringify(schema.columns.map((c) => [c.name, c.primaryKey]))}` +
    ` partition_key=${partitionKey} keyType=${keyType}`);

  assert.equal(partitionKey, KELVIN_SIGN);
  assert.deepEqual(
    schema.columns.map((c) => ({name: c.name, primaryKey: c.primaryKey})),
    [
      {name: 'k', primaryKey: false},
      {name: KELVIN_SIGN, primaryKey: true},
      {name: 'note', primaryKey: false},
    ],
  );
  assert.deepEqual(
    founded.columns.map((c) => ({name: c.name, pk: c.pk})),
    [
      {name: 'k', pk: 0},
      {name: KELVIN_SIGN, pk: 1},
      {name: 'note', pk: 0},
    ],
  );
  assert.equal(keyType, PARTITION_BOUNDARY_KEY_TYPE.TEXT);

  // requireBinaryKeyColumns: NOCASE on k does NOT reject PRIMARY KEY (KELVIN SIGN),
  // but DOES reject ASCII case-variant PRIMARY KEY ("K").
  const nonAsciiNocaseAst = new SQLParser(
    `CREATE TABLE ${TABLE} ("k" TEXT COLLATE NOCASE, "${KELVIN_SIGN}" TEXT, ` +
    `PRIMARY KEY ("${KELVIN_SIGN}"))`,
  ).parse();
  assert.doesNotThrow(() => buildSchemaDefinition(nonAsciiNocaseAst.columns, nonAsciiNocaseAst));

  const asciiNocaseAst = new SQLParser(
    `CREATE TABLE ${TABLE} ("k" TEXT COLLATE NOCASE, "${KELVIN_SIGN}" TEXT, PRIMARY KEY ("K"))`,
  ).parse();
  assert.throws(
    () => buildSchemaDefinition(asciiNocaseAst.columns, asciiNocaseAst),
    (error) => error?.code === QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE,
  );

  // ASCII case-variant PRIMARY KEY ("K") matches k, flags k, and resolves INTEGER.
  const asciiKeyAst = new SQLParser(
    `CREATE TABLE ${TABLE} ("k" INTEGER, "${KELVIN_SIGN}" TEXT, PRIMARY KEY ("K"))`,
  ).parse();
  const asciiSchema = buildSchemaDefinition(asciiKeyAst.columns, asciiKeyAst);
  assert.deepEqual(
    asciiSchema.columns.map((c) => ({name: c.name, primaryKey: c.primaryKey})),
    [
      {name: 'k', primaryKey: true},
      {name: KELVIN_SIGN, primaryKey: false},
    ],
  );
  assert.equal(
    resolveDeclaredPartitionKeyType({schema: asciiSchema, partition_key: 'K'}),
    PARTITION_BOUNDARY_KEY_TYPE.INTEGER,
  );
});

test('w-rename-old-name-any-ascii-case: RENAME and DROP with any ASCII case variant of the ' +
  'declared column complete with catalog and founded table matching the altered partition',
async (t) => {
  const keyedSql = `CREATE TABLE ${TABLE} (id INTEGER, tenant TEXT, email TEXT, note TEXT, ` +
    'PRIMARY KEY (id, tenant), UNIQUE (email))';
  const singleKeySql = `CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, note TEXT)`;

  const noteRename = await alterOverCoreHarness(schemaOf(singleKeySql),
    `ALTER TABLE ${TABLE} RENAME COLUMN NOTE TO x`);
  const keyRename = await alterOverCoreHarness(schemaOf(keyedSql),
    `ALTER TABLE ${TABLE} RENAME COLUMN TENANT TO org`);
  const uniqueRename = await alterOverCoreHarness(schemaOf(keyedSql),
    `ALTER TABLE ${TABLE} RENAME COLUMN EMAIL TO mail`);
  const singlePkRename = await alterOverCoreHarness(schemaOf(singleKeySql),
    `ALTER TABLE ${TABLE} RENAME COLUMN ID TO uid`);
  const noteDrop = await alterOverCoreHarness(schemaOf(singleKeySql),
    `ALTER TABLE ${TABLE} DROP COLUMN NOTE`);

  t.diagnostic(`MEASURED noteRename=${noteRename.status} keyRename=${keyRename.status} ` +
    `uniqueRename=${uniqueRename.status} singlePkRename=${singlePkRename.status} ` +
    `noteDrop=${noteDrop.status}`);

  for (const [label, run, expected] of [
    ['RENAME NOTE TO x', noteRename, {
      columns: ['id', 'x'], primaryKey: ['id'], tableConstraints: [], partitionKey: 'id',
    }],
    ['RENAME TENANT TO org', keyRename, {
      columns: ['id', 'org', 'email', 'note'],
      primaryKey: ['id', 'org'],
      tableConstraints: [
        {type: 'PRIMARY_KEY', columns: ['id', 'org']},
        {type: 'UNIQUE', columns: ['email']},
      ],
      partitionKey: 'id,org',
    }],
    ['RENAME EMAIL TO mail', uniqueRename, {
      columns: ['id', 'tenant', 'mail', 'note'],
      primaryKey: ['id', 'tenant'],
      tableConstraints: [
        {type: 'PRIMARY_KEY', columns: ['id', 'tenant']},
        {type: 'UNIQUE', columns: ['mail']},
      ],
      partitionKey: 'id,tenant',
    }],
    ['RENAME ID TO uid', singlePkRename, {
      columns: ['uid', 'note'], primaryKey: ['uid'], tableConstraints: [], partitionKey: 'uid',
    }],
    ['DROP NOTE', noteDrop, {
      columns: ['id'], primaryKey: ['id'], tableConstraints: [], partitionKey: 'id',
    }],
  ]) {
    assert.equal(run.status, MIGRATION_STATUS.COMPLETED,
      `${label}: ${run.admission.thrown?.message ?? run.status}`);
    assert.deepEqual({
      columns: run.catalogSchema.columns.map((c) => c.name),
      primaryKey: run.catalogSchema.primaryKey,
      tableConstraints: run.catalogSchema.tableConstraints,
      partitionKey: run.catalogRow.partition_key,
    }, expected, label);
    assert.deepEqual(foundedDeclarationOf(run.catalogSchema), run.partitionDecl,
      `${label}: founded table matches altered partition`);
  }

  // ALTER_COLUMN_TYPE in buildTargetSchema also uses SQLite's ASCII fold.
  const builtType = MigrationCoordinator.prototype.buildTargetSchema.call(
    {},
    JSON.stringify(schemaOf(singleKeySql)),
    {
      migrationType: MIGRATION_TYPE.ALTER_COLUMN_TYPE,
      columnName: 'NOTE',
      dataType: 'INTEGER',
    },
    'mig-type-case',
  );
  assert.deepEqual(
    builtType.schema.columns.map((c) => ({name: c.name, type: c.type})),
    [{name: 'id', type: 'INTEGER'}, {name: 'note', type: 'INTEGER'}],
  );
});

test('w-rename-onto-ascii-case-variant-refused-at-admission: RENAME a TO B and ADD ID are ' +
  'refused at admission with 0 deliveries, while non-ASCII case variants are admitted',
async (t) => {
  const asciiTable = schemaOf(`CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, a TEXT, b TEXT)`);
  const renameOntoB = await alterOverCoreHarness(asciiTable,
    `ALTER TABLE ${TABLE} RENAME COLUMN a TO B`);
  const addId = await alterOverCoreHarness(asciiTable,
    `ALTER TABLE ${TABLE} ADD COLUMN ID TEXT`);
  t.diagnostic(`MEASURED renameOntoB=${renameOntoB.admission.thrown?.code ?? renameOntoB.status} ` +
    `addId=${addId.admission.thrown?.code ?? addId.status}`);
  assertRefusedAtAdmission(renameOntoB, 'RENAME a TO B over b');
  assertRefusedAtAdmission(addId, 'ADD COLUMN ID over id');

  // Non-ASCII case variants are distinct columns in SQLite and are admitted.
  const nonAsciiTable = schemaOf(`CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, a TEXT, "ä" TEXT)`);
  const addUpperAe = await alterOverCoreHarness(nonAsciiTable,
    `ALTER TABLE ${TABLE} ADD COLUMN "Ä" TEXT`);
  const renameToUpperAe = await alterOverCoreHarness(nonAsciiTable,
    `ALTER TABLE ${TABLE} RENAME COLUMN a TO "Ä"`);
  assert.equal(addUpperAe.status, MIGRATION_STATUS.COMPLETED);
  assert.deepEqual(foundedDeclarationOf(addUpperAe.catalogSchema), addUpperAe.partitionDecl);
  assert.equal(renameToUpperAe.status, MIGRATION_STATUS.COMPLETED);
  assert.deepEqual(foundedDeclarationOf(renameToUpperAe.catalogSchema),
    renameToUpperAe.partitionDecl);
});

test('one-identifier-equality: sameSqliteIdentifier in sqlite-identifier.js matches SQLite ' +
  'exactly and is the single equality owner across all unified caller modules', () => {
  assert.equal(typeof sqliteIdentifier.sameSqliteIdentifier, 'function',
    'sqlite-identifier.js exports sameSqliteIdentifier');
  const pairs = [
    ['a', 'A'],
    ['k', 'K'],
    ['note', 'NOTE'],
    ['a_Z0', 'A_z0'],
    ['ä', 'Ä'],
    ['k', KELVIN_SIGN],
    ['s', LATIN_LONG_S],
    ['i', TURKISH_DOTTED_I],
    ['é', 'É'],
    ['Ω', 'ω'],
  ];
  for (const [left, right] of pairs) {
    assert.equal(
      sqliteIdentifier.sameSqliteIdentifier(left, right),
      sqliteTreatsColumnsAsSame(left, right),
      `SQLite column equality for (${JSON.stringify(left)}, ${JSON.stringify(right)})`,
    );
  }
  for (const relativePath of CALLER_SOURCE_PATHS) {
    const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
    assert.match(source, /sameSqliteIdentifier/u,
      `${relativePath} imports and calls sameSqliteIdentifier`);
    assert.doesNotMatch(source, /ASCII_UPPERCASE|foldIdentifier/u,
      `${relativePath} has no duplicate ASCII fold helper`);
  }
});

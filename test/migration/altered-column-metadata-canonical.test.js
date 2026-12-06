/**
 * Quest altered-column-metadata-canonical (owner direction 2026-12-05 set 7:
 * reliable migration behaviour; item 17, demonstrated defects only).
 *
 * A migration's catalog target schema describes an added column with exactly
 * the column metadata CREATE TABLE writes for the same column definition, so
 * a partition founded from the post-cutover tables row declares the column as
 * the partitions that applied the ALTER do.
 *
 * REAL: the ALTER parse (SQLParser), MigrationPipeline admission, the
 * MigrationCoordinator from admission to COMPLETED (its control plane is the
 * harness double), the partition's migration ALTER step under its exact step
 * key on a PartitionService on raft-rs, ReplicaHandler.resolveReplicaContext
 * over the post-cutover tables row and the founded PartitionService.
 * On main 4bf95cbab the target column was {name, type, default} with the bare
 * value under `default` and without notNull: the founded partition declared
 * `status TEXT` and `n INTEGER`, stored NULL for an omitted column and
 * accepted an explicit NULL into n.
 *
 * What this file witnesses:
 * - four named ADD definitions (TEXT DEFAULT 'new', INTEGER NOT NULL
 *   DEFAULT 7, BOOLEAN DEFAULT TRUE, BOOLEAN DEFAULT FALSE) through a
 *   two-arm helper that does not name the arm a definition takes: either
 *   refused at admission with nothing written, or completed with a founded
 *   partition equal to the altered one. BOOLEAN DEFAULT TRUE/FALSE broke this
 *   on the first candidate (admitted and completed; the post-cutover row could
 *   no longer be opened);
 * - the builder cases: the added column equals CREATE TABLE's column metadata
 *   for the same definition;
 * - the refusal of a generated column at the ALTER parse (an explicit
 *   decision: the catalog cannot carry the generation).
 * It does not claim the property for every ADD definition. Two exceptions
 * were measured:
 * - "declares identically" holds only up to CREATE's declared-type
 *   normalisation (VARCHAR(n) to TEXT, BOOLEAN to INTEGER, DEFAULT NULL
 *   omitted, DEFAULT +3 to 3), with equal affinity, answers, rows and typeof;
 * - a definition SQLite refuses at the partition step (UNIQUE, PRIMARY KEY)
 *   is admitted and settles FAILED with the catalog unchanged: a third
 *   outcome the two-arm helper does not cover.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import Database from 'better-sqlite3';

import {AddressManager} from '../../src/address/address-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {NodeService} from '../../src/node/node-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {TABLES} from '../../src/constants/index.js';
import {seedPartitionRow, seedTableRow} from '../../src/bootstrap/seed-foundation-rows.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {MigrationCoordinator} from '../../src/migration/migration-coordinator.js';
import {
  MIGRATION_ERROR_CODE,
  MIGRATION_STATUS,
} from '../../src/migration/migration-constants.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {buildSchemaDefinition} from
  '../../src/query/table-creation-service-schema-derivation.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {attachPartitionReleaseOwners} from '../partition/partition-release-fixture.js';
import {createCoordinatorHarness} from './migration-coordinator-core-harness.js';

const TABLE = 'items';
const NODE_ID = '550e8400-e29b-41d4-a716-446655440f12';
const MIGRATION_ID = 'mig-altered-column';
const SCHEMA = Object.freeze({tableName: TABLE, columns: [
  {name: 'id', type: 'INTEGER', primaryKey: true}, {name: 'payload', type: 'TEXT'}]});

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID},
    raft: {heartbeatIntervalMs: 20, electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300}});
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
});

// The coordinator's own path: the ALTER parse and buildAlterSpec.
function alterSpecOf(sql) {
  const pipeline = new MigrationPipeline({migrationCoordinator: {}});
  return pipeline.buildAlterSpec(new SQLParser(sql).parse());
}

function targetSchemaOf(sql) {
  return MigrationCoordinator.prototype.buildTargetSchema.call({},
    JSON.stringify(SCHEMA), alterSpecOf(sql), MIGRATION_ID).schema;
}

// The schema replica create opens a new partition with, read by the real
// resolveReplicaContext from the post-cutover tables row.
function openingSchemaFromCatalog(targetSchema, partitionId) {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.INSERT,
    {...seedTableRow(SCHEMA, 1), schema_definition: JSON.stringify(targetSchema)});
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT,
    {...seedPartitionRow(SCHEMA, NODE_ID, 1), partition_id: partitionId});
  const handler = Object.create(ReplicaHandler.prototype);
  handler.systemTableCache = cache;
  handler.hydratedMetadataByPartitionId = new Map();
  const replicaId = `${partitionId}-r1`;
  return handler.resolveReplicaContext(partitionId, replicaId, {
    bootstrapMembership: genesisStamp([replicaId], {[replicaId]: NODE_ID}),
  }).schema;
}

async function withPartition(partitionId, schema, run) {
  const member = [`${partitionId}-r1`, 'node-1'];
  const group = await formAdmittedGroup({partitionId, members: [member],
    tempPrefix: 'altered-column-', budgetMs: 8000,
    serviceOptions: {tableId: TABLE, tableName: TABLE, schema}});
  let owners = null;
  try {
    owners = await attachPartitionReleaseOwners(group.services,
      {directory: path.dirname(group.dbFileOf(member)), budgetMs: 8000});
    await owners.release(partitionId);
    return await run(group.services[0], group.dbFileOf(member));
  } finally {
    await owners?.dispose();
    await group.dispose();
  }
}

// A partition's whole table declaration, the answers of the two INSERTs and
// its rows.
async function snapshotOf(service, file, column) {
  const answers = await writes(service, column);
  const db = new Database(file, {readonly: true});
  try {
    return {answers, declaration: db.prepare(`PRAGMA table_info(${TABLE})`).all(),
      rows: db.prepare(`SELECT * FROM ${TABLE} ORDER BY id`).all()};
  } finally {
    db.close();
  }
}

// The same two INSERTs on each partition: one omits the added column, one
// writes an explicit NULL into it.
async function writes(service, column) {
  const answers = [];
  for (const [entryId, sql, params] of [
    ['omit', `INSERT INTO ${TABLE} (id, payload) VALUES (?, ?)`, [10, 'omits the column']],
    ['null', `INSERT INTO ${TABLE} (id, payload, ${column}) VALUES (?, ?, NULL)`,
      [11, 'explicit null']],
  ]) {
    // A statement naming a column the table lacks is refused by a throw.
    const accepted = await Promise.resolve()
      .then(() => service.executeQuery(sql, params, {entryId}))
      .then((answer) => answer.success === true, () => false);
    answers.push(`${entryId}:${accepted ? 'ok' : 'refused'}`);
  }
  return answers;
}

const ADVANCES = 12;

// One ALTER through the real pipeline and coordinator (the harness's control
// plane), whose partition steps the real partition items-p1 applies under
// their step keys; advanced until COMPLETED if admitted.
async function alterOnExistingPartition(sql, column) {
  return withPartition('items-p1', SCHEMA, async (service, file) => {
    const deliveries = [];
    const harness = createCoordinatorHarness({tableId: TABLE, tableName: TABLE,
      initialSchema: SCHEMA, partitions: [{partition_id: 'items-p1', table_id: TABLE}],
      executeOnPartition: async (partitionId, stepSql, params, ...rest) => {
        deliveries.push(partitionId);
        const {entryId, migrationId} = rest.at(-1) || {};
        return service.executeMigrationAlterQuery(stepSql, params, {entryId, migrationId});
      }});
    harness.coordinator.buildExponentialBackoffDelay = () => 0;
    const catalogBefore = structuredClone(harness.state.tables);
    const pipeline = new MigrationPipeline({migrationCoordinator: harness.coordinator});
    const admission = await pipeline.handleAlterTable(new SQLParser(sql).parse()).then(
      ({migrationId}) => ({migrationId}), (error) => ({error}));
    const statusOf = () => harness.state.migrations[0]?.status ?? null;
    for (let advance = 0; admission.migrationId && advance < ADVANCES &&
      statusOf() !== MIGRATION_STATUS.COMPLETED; advance += 1) {
      await harness.coordinator.advanceMigration(admission.migrationId);
    }
    return {admission, catalogBefore, deliveries, harness, status: statusOf(),
      existing: await snapshotOf(service, file, column)};
  });
}

// The property, for any ADD COLUMN definition; exactly one arm holds, wholly:
// REFUSED at admission: no partition delivery, no migration row (lane), the
//   catalog row and its record unchanged, and a partition founded from that
//   unchanged row opens and equals the existing partition;
// ADMITTED: the migration completes, and a partition founded from the
//   post-cutover row opens and declares, answers and holds what the partition
//   that applied the ALTER does.
// A refusal that left a row, or an admission whose founded partition does not
// open or differs, is red. Returns the refusal, if that arm was taken.
async function assertExactlyOneArmHolds(sql, column) {
  const run = await alterOnExistingPartition(sql, column);
  const catalog = JSON.parse(run.harness.state.tables[0].schema_definition);
  const founded = await withPartition('items-p2', openingSchemaFromCatalog(catalog, 'items-p2'),
    (service, file) => snapshotOf(service, file, column))
    .catch((error) => ({opens: false, error: error.message}));
  if (run.admission.error) {
    assert.deepEqual({deliveries: run.deliveries.length,
      migrations: run.harness.state.migrations.length, catalog: run.harness.state.tables,
      founded}, {deliveries: 0, migrations: 0, catalog: run.catalogBefore,
      founded: run.existing}, `refused arm: ${run.admission.error.message}`);
    return run.admission.error;
  }
  assert.deepEqual({status: run.status, founded},
    {status: MIGRATION_STATUS.COMPLETED, founded: run.existing},
    'admitted arm: completed, and the founded partition equals the altered one');
  return null;
}

const ADDED = [
  ['text-default', `ALTER TABLE ${TABLE} ADD COLUMN status TEXT DEFAULT 'new'`, 'status'],
  ['integer-not-null-default', `ALTER TABLE ${TABLE} ADD COLUMN n INTEGER NOT NULL DEFAULT 7`,
    'n'],
  ['boolean-default-true', `ALTER TABLE ${TABLE} ADD COLUMN c BOOLEAN DEFAULT TRUE`, 'c'],
  ['boolean-default-false', `ALTER TABLE ${TABLE} ADD COLUMN c BOOLEAN DEFAULT FALSE`, 'c'],
];

for (const [label, sql, column] of ADDED) {
  test(`w-founded-after-cutover-matches-altered (${label}): the ALTER is either refused at ` +
    'admission with nothing written, or completes with a founded partition that declares ' +
    'and answers as the altered one', {timeout: 60000}, async () => {
    const refusal = await assertExactlyOneArmHolds(sql, column);
    if (refusal) {
      assert.deepEqual({code: refusal.code, retryable: refusal.retryable},
        {code: MIGRATION_ERROR_CODE.SPEC_INVALID_FOR_SOURCE, retryable: false},
        'a refusal is typed and final');
    }
  });
}

// CREATE TABLE's metadata for the same column definition.
function createMetadataOf(definition) {
  const ast = new SQLParser(`CREATE TABLE t (id INTEGER PRIMARY KEY, ${definition})`).parse();
  return buildSchemaDefinition(ast.columns, ast).columns[1];
}

test('w-one-column-metadata-builder: the target schema\'s added column is CREATE TABLE\'s ' +
  'column metadata for the same definition, with no `default` key', () => {
  const definitions = [
    'status TEXT DEFAULT \'new\'',
    'n INTEGER NOT NULL DEFAULT 7',
    'r REAL DEFAULT 2.0',
    'neg INTEGER DEFAULT -5',
    'flag INTEGER DEFAULT NULL',
    'label TEXT COLLATE NOCASE DEFAULT \'x\'',
    'v VARCHAR(20)',
    'plain TEXT',
    'score INTEGER CHECK (score >= 0)',
  ];
  for (const definition of definitions) {
    const target = targetSchemaOf(`ALTER TABLE ${TABLE} ADD COLUMN ${definition}`);
    const added = target.columns.at(-1);
    assert.deepEqual(added, createMetadataOf(definition), definition);
    assert.equal(Object.hasOwn(added, 'default'), false, `${definition}: no \`default\` key`);
    assert.deepEqual(target.columns.slice(0, -1), SCHEMA.columns,
      `${definition}: the source columns are kept`);
  }
});

test('w-one-column-metadata-builder (generated): an added generated column, which the ' +
  'column metadata cannot represent, is refused at the ALTER parse, typed', () => {
  const refusals = [
    'g INTEGER GENERATED ALWAYS AS (id * 2) VIRTUAL',
    'g INTEGER GENERATED ALWAYS AS (id * 2) STORED',
    'g INTEGER AS (id * 2)',
  ].map((definition) => {
    try {
      new SQLParser(`ALTER TABLE ${TABLE} ADD COLUMN ${definition}`).parse();
      return 'parsed';
    } catch (error) {
      return error.code;
    }
  });
  assert.deepEqual(refusals, Array(3).fill(QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE));
});

/**
 * Quest renamed-column-catalog-references (owner direction 2026-12-05 set 7:
 * reliable migration behaviour; item 17, demonstrated defects only):
 * w-founded-after-rename-matches-altered.
 *
 * After a completed RENAME COLUMN, a partition founded from the post-cutover
 * tables row opens (its rendered CREATE TABLE is executed by the founded
 * PartitionService) and declares and answers what the partition that applied
 * the ALTER does: for a composite-primary-key member, a UNIQUE-constrained
 * column and a single-column primary key.
 *
 * REAL: the ALTER parse (SQLParser), MigrationPipeline admission, the
 * MigrationCoordinator from admission to COMPLETED (its control plane is the
 * harness double, whose catalog row takes the cutover's SET values), the
 * partition's migration ALTER step under its exact step key on a
 * PartitionService on raft-rs, ReplicaHandler.resolveReplicaContext over the
 * post-cutover tables row and the founded PartitionService (its table
 * bootstrap executes the rendered DDL).
 * On the local base (main 4bf95cbab plus the altered-column-metadata-canonical
 * candidate) the target kept primaryKey and tableConstraints unchanged: the
 * composite and UNIQUE cases are founded from a row the founder cannot open
 * ('no such column'); the single-column case opens.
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
import {MIGRATION_STATUS} from '../../src/migration/migration-constants.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {buildSchemaDefinition} from
  '../../src/query/table-creation-service-schema-derivation.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {attachPartitionReleaseOwners} from '../partition/partition-release-fixture.js';
import {createCoordinatorHarness} from './migration-coordinator-core-harness.js';

const TABLE = 'items';
const NODE_ID = '550e8400-e29b-41d4-a716-446655440f13';
const ADVANCES = 12;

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

// CREATE TABLE's catalog schema for the statement.
function schemaOf(createSql) {
  const ast = new SQLParser(createSql).parse();
  return {tableName: TABLE, ...buildSchemaDefinition(ast.columns, ast)};
}

// The schema replica create opens a new partition with, read by the real
// resolveReplicaContext from the post-cutover tables row.
function openingSchemaFromCatalog(sourceSchema, catalogRow, partitionId) {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.INSERT,
    {...seedTableRow(sourceSchema, 1), ...catalogRow});
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT,
    {...seedPartitionRow(sourceSchema, NODE_ID, 1), partition_id: partitionId});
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
    tempPrefix: 'renamed-column-', budgetMs: 8000,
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

// A partition's declaration (columns with their key positions, and its
// unique and primary-key indexes with their columns), the answers of the
// case's INSERTs, and its rows.
async function snapshotOf(service, file, inserts) {
  const answers = [];
  for (const [entryId, sql, params] of inserts) {
    // A statement the table refuses (a missing column, a constraint) throws.
    const accepted = await Promise.resolve()
      .then(() => service.executeQuery(sql, params, {entryId}))
      .then((answer) => answer.success === true, () => false);
    answers.push(`${entryId}:${accepted ? 'ok' : 'refused'}`);
  }
  const db = new Database(file, {readonly: true});
  try {
    const indexes = db.prepare(`PRAGMA index_list(${TABLE})`).all()
      .map((index) => ({origin: index.origin, unique: index.unique,
        columns: db.prepare(`PRAGMA index_info("${index.name}")`).all()
          .map((column) => column.name)}))
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    return {answers, columns: db.prepare(`PRAGMA table_info(${TABLE})`).all(), indexes,
      rows: db.prepare(`SELECT * FROM ${TABLE} ORDER BY 1, 2`).all()};
  } finally {
    db.close();
  }
}

// One RENAME through the real pipeline and coordinator, whose partition step
// the real partition items-p1 applies under its step key; advanced until
// COMPLETED.
async function renameOnExistingPartition(sourceSchema, sql, inserts) {
  return withPartition('items-p1', sourceSchema, async (service, file) => {
    const harness = createCoordinatorHarness({tableId: TABLE, tableName: TABLE,
      initialSchema: sourceSchema, partitions: [{partition_id: 'items-p1', table_id: TABLE}],
      executeOnPartition: async (_partitionId, stepSql, params, ...rest) => {
        const {entryId, migrationId} = rest.at(-1) || {};
        return service.executeMigrationAlterQuery(stepSql, params, {entryId, migrationId});
      }});
    harness.coordinator.buildExponentialBackoffDelay = () => 0;
    const pipeline = new MigrationPipeline({migrationCoordinator: harness.coordinator});
    const {migrationId} = await pipeline.handleAlterTable(new SQLParser(sql).parse());
    const statusOf = () => harness.state.migrations[0]?.status ?? null;
    for (let advance = 0; advance < ADVANCES &&
      statusOf() !== MIGRATION_STATUS.COMPLETED; advance += 1) {
      await harness.coordinator.advanceMigration(migrationId);
    }
    return {catalogRow: {...harness.state.tables[0]}, status: statusOf(),
      altered: await snapshotOf(service, file, inserts)};
  });
}

const COMPOSITE = `CREATE TABLE ${TABLE} (id INTEGER, tenant TEXT, email TEXT, ` +
  'PRIMARY KEY (id, tenant), UNIQUE (email))';

const CASES = [
  ['composite-primary-key member', COMPOSITE,
    `ALTER TABLE ${TABLE} RENAME COLUMN tenant TO org`, [
      ['first', `INSERT INTO ${TABLE} (id, org, email) VALUES (?, ?, ?)`, [1, 'a', 'a@x']],
      ['key-duplicate', `INSERT INTO ${TABLE} (id, org, email) VALUES (?, ?, ?)`, [1, 'a', 'b@x']],
      ['other-org', `INSERT INTO ${TABLE} (id, org, email) VALUES (?, ?, ?)`, [1, 'b', 'c@x']],
    ]],
  ['UNIQUE-constrained column', COMPOSITE,
    `ALTER TABLE ${TABLE} RENAME COLUMN email TO mail`, [
      ['first', `INSERT INTO ${TABLE} (id, tenant, mail) VALUES (?, ?, ?)`, [1, 'a', 'a@x']],
      ['unique-duplicate', `INSERT INTO ${TABLE} (id, tenant, mail) VALUES (?, ?, ?)`,
        [2, 'a', 'a@x']],
    ]],
  ['single-column primary key', `CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, payload TEXT)`,
    `ALTER TABLE ${TABLE} RENAME COLUMN id TO uid`, [
      ['first', `INSERT INTO ${TABLE} (uid, payload) VALUES (?, ?)`, [1, 'x']],
      ['key-duplicate', `INSERT INTO ${TABLE} (uid, payload) VALUES (?, ?)`, [1, 'y']],
    ]],
];

for (const [label, createSql, renameSql, inserts] of CASES) {
  test(`w-founded-after-rename-matches-altered (${label}): the RENAME completes and a ` +
    'partition founded from the post-cutover row opens and declares and answers as the ' +
    'altered one', {timeout: 60000}, async (t) => {
    const sourceSchema = schemaOf(createSql);
    const run = await renameOnExistingPartition(sourceSchema, renameSql, inserts);
    const catalog = JSON.parse(run.catalogRow.schema_definition);
    t.diagnostic(`MEASURED post-cutover row: partition_key=${run.catalogRow.partition_key} ` +
      `primaryKey=${JSON.stringify(catalog.primaryKey)} ` +
      `tableConstraints=${JSON.stringify(catalog.tableConstraints)}`);
    const founded = await withPartition('items-p2',
      openingSchemaFromCatalog(sourceSchema, run.catalogRow, 'items-p2'),
      (service, file) => snapshotOf(service, file, inserts))
      .catch((error) => ({opens: false, error: error.message}));
    t.diagnostic(`MEASURED founded: ${JSON.stringify(founded.error ?? 'opens')}`);
    assert.equal(run.status, MIGRATION_STATUS.COMPLETED, 'the RENAME completes');
    assert.deepEqual(founded, run.altered,
      'the founded partition declares, answers and holds what the altered one does');
  });
}

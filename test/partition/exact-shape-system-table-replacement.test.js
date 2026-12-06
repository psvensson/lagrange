/**
 * Quest exact-shape-check-on-replica-replacement (owner direction 2026-12-05
 * set 7, item 9: "Apply the same exact system-schema compatibility check to
 * snapshot-installed replicas"; "Use the same canonical compatibility
 * check").
 *
 * The exact-shape system tables (nodes, partitions, schema_migrations) open
 * only in their exact current shape, decided by the one check
 * openCurrentSystemTable over the one set EXACT_SHAPE_SYSTEM_TABLES. Every
 * path that makes such a table usable reaches that check:
 *  - a replacement of a replica (the options snapshot catch-up recreates
 *    with, buildReplacementServiceOptions) carries the schema and is refused
 *    typed over a non-current image; a current image reopens with its rows;
 *  - a replica opened without a schema is refused typed, never opened;
 *  - every production producer of the options of such an open (seed,
 *    replica-handler create, durable-rejoin restore, recovery learner)
 *    carries the schema;
 *  - the typed refusal at snapshot install reaches the node log through the
 *    offer router's route-outcome hook, and the replica does not serve.
 * On cfc0daf6f the replacement and the schema-less open of schema_migrations
 * opened a pre-lane image (its first lane claim then failed untyped) and no
 * install outcome was logged.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';
import {AddressManager} from '../../src/address/address-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {NodeService} from '../../src/node/node-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {COLUMN, SERVICE_TYPE, TABLES} from '../../src/constants/index.js';
import {
  INITIAL_PARTITION_IDS,
  NODES_SCHEMA,
  PARTITIONS_SCHEMA,
  SYSTEM_TABLE_NAME,
  getSchemaByTableName,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {SCHEMA_MIGRATIONS_SCHEMA} from
  '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {
  NODES_SCHEMA_UNSUPPORTED,
  PARTITIONS_SCHEMA_UNSUPPORTED,
  SCHEMA_MIGRATIONS_SCHEMA_UNSUPPORTED,
} from '../../src/bootstrap/system-table-schema-shared-constants.js';
import * as tableBootstrap from '../../src/partition/partition-service-table-bootstrap.js';
import {renderTableDefinitionSql} from '../../src/query/sql-table-definition.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {buildReplacementServiceOptions} from '../../src/partition/partition-reopen-options.js';
import {withFoundingStamp} from './partition-founding-stamp.js';
import {seedPartitionRow, seedTableRow} from '../../src/bootstrap/seed-foundation-rows.js';
import {SeedPartitionsPhase} from '../../src/bootstrap/phases/seed-partitions-phase.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {buildDurableRejoinPartitionRestorePlans} from
  '../../src/bootstrap/shared/durable-rejoin-partition-restore-planner.js';
import {handleMaterializeRecoveryLearner} from
  '../../src/node/replica-handler-membership-recovery-decision.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {ReplicaHandlerSetup} from '../../src/bootstrap/shared/replica-handler-setup.js';
import {attachSnapshotCatchupDispatcher} from
  '../../src/bootstrap/shared/snapshot-catchup-wiring.js';
import {bulkConnectionTransferSocket} from '../../src/raft/bulk-connection-transfer-socket.js';
import {RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID} from '../../src/raft/snapshot-catchup-constants.js';
import {RAFT_SNAPSHOT_TRANSFER_OUTCOME} from '../../src/raft/snapshot-transfer-constants.js';
import {serveSnapshotTransfer} from '../../src/raft/snapshot-transfer.js';
import {createBulkTransferChannelRegistry} from '../../src/transport/bulk-transfer-channel.js';
import {createInProcWebSocketPair} from '../../src/transport/inproc-transport.js';
import {createSealedSourceGeneration, seedEstablishedFollowerReceiver} from
  '../raft/snapshot-catchup-fixture.js';
import {waitForCondition} from '../raft/bulk-transfer-socket-fixture.js';
import {
  createLifecycleCdcServiceForCache,
  createLifecycleServiceRow,
} from '../test-helpers/lifecycle-state-store.js';
import {completePartitionConstructionFixture} from
  '../test-helpers/replica-handler-identity-fixture.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440e01';
const QUIET = Object.freeze({debug() {}, info() {}, warn() {}, error() {}});

// The pre-lane schema_migrations table (copied from the sealed lane file,
// W-LANE-SCHEMA): what an image written by a pre-lane build holds.
const PRE_LANE_SCHEMA_MIGRATIONS_DDL = [
  'CREATE TABLE schema_migrations (migration_id TEXT PRIMARY KEY, ' +
    'table_id TEXT NOT NULL, table_name TEXT NOT NULL, migration_type TEXT NOT NULL, ' +
    'source_schema TEXT NOT NULL, target_schema TEXT NOT NULL, status TEXT NOT NULL, ' +
    'current_stage TEXT NOT NULL, error_message TEXT, created_at INTEGER NOT NULL, ' +
    'updated_at INTEGER NOT NULL, completed_at INTEGER)',
  'CREATE INDEX idx_schema_migrations_table ON schema_migrations(table_id)',
  'CREATE INDEX idx_schema_migrations_status ON schema_migrations(status)',
];

function withoutColumn(schema, columnName) {
  return renderTableDefinitionSql(schema.tableName, {...schema,
    columns: schema.columns.filter(({name}) => name !== columnName)});
}

// Each exact-shape table: its declared schema, its typed refusal, and the
// image of a previous shape (a column the current shape requires is absent).
const EXACT_SHAPE_TABLES = Object.freeze([
  {schema: NODES_SCHEMA, code: NODES_SCHEMA_UNSUPPORTED,
    previousImage: [withoutColumn(NODES_SCHEMA, COLUMN.HOST_ID)]},
  {schema: PARTITIONS_SCHEMA, code: PARTITIONS_SCHEMA_UNSUPPORTED,
    previousImage: [withoutColumn(PARTITIONS_SCHEMA, COLUMN.SPLIT_DESCRIPTOR_ATTEMPT)]},
  {schema: SCHEMA_MIGRATIONS_SCHEMA, code: SCHEMA_MIGRATIONS_SCHEMA_UNSUPPORTED,
    previousImage: PRE_LANE_SCHEMA_MIGRATIONS_DDL},
]);

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID}, logging: {level: 'error'}});
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
});

const VALUE_BY_TYPE = Object.freeze({INTEGER: 1, REAL: 1});

// One row of the declared shape: the key and every NOT NULL column without a
// default.
function rowOf(schema) {
  const row = {};
  for (const column of schema.columns) {
    if (column.primaryKey || (column.notNull && column.defaultValue === undefined)) {
      row[column.name] = VALUE_BY_TYPE[column.type] ?? `${column.name}-1`;
    }
  }
  return row;
}

function writeRow(db, schema) {
  const row = rowOf(schema);
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${schema.tableName} (${names.join(', ')}) VALUES ` +
    `(${names.map(() => '?').join(', ')})`).run(...Object.values(row));
  return row;
}

function columnsIn(dbPath, tableName) {
  const db = new Database(dbPath, {readonly: true});
  try {
    return db.pragma(`table_info(${tableName})`).map(({name}) => name);
  } finally {
    db.close();
  }
}

function replaceTableImage(dbPath, tableName, ddl) {
  const db = new Database(dbPath);
  try {
    db.exec(`DROP TABLE ${tableName}`);
    for (const sql of ddl) db.exec(sql);
  } finally {
    db.close();
  }
}

// A real replica of the table founded on a real file, one row written, shut
// down; `opened` keeps every service of the scenario for the final shutdown.
async function withFoundedReplica(entry, run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'exact-shape-'));
  const opened = [];
  const open = async (options) => {
    const service = new PartitionService({...options, systemTableCache: new SystemTableCache()});
    opened.push(service);
    await service.initialize();
    return service;
  };
  const {tableName} = entry.schema;
  try {
    const first = await open(withFoundingStamp({
      partitionId: INITIAL_PARTITION_IDS[tableName], tableId: tableName, tableName,
      replicaId: `${INITIAL_PARTITION_IDS[tableName]}-r1`, nodeId: NODE_ID,
      dbPath: path.join(directory, `${tableName}.sqlite`), schema: entry.schema}));
    const row = writeRow(first.db, entry.schema);
    const replacement = buildReplacementServiceOptions(first);
    await first.shutdown();
    await run({open, opened, replacement, row});
  } finally {
    for (const service of opened) {
      try {
        await service.shutdown();
      } catch {
        // A refused opening has nothing left to shut down.
      }
    }
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

async function refusalOf(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

test('w-replacement-exact-shape-refused-typed: the replacement of every exact-shape ' +
  'replica carries its schema and is refused typed over a previous-shape image', async (t) => {
  for (const entry of EXACT_SHAPE_TABLES) {
    const {tableName} = entry.schema;
    await withFoundedReplica(entry, async ({open, opened, replacement}) => {
      t.same(replacement.schema, entry.schema, `${tableName}: the replacement carries the schema`);
      replaceTableImage(replacement.dbPath, tableName, entry.previousImage);
      const before = columnsIn(replacement.dbPath, tableName);
      const refusal = await refusalOf(open(replacement));
      t.comment(`MEASURED ${tableName} replacement: ${JSON.stringify(refusal ?
        {code: refusal.code, source: refusal.source} : 'opened')}`);
      t.equal(refusal?.code, entry.code, `${tableName}: refused with its typed code`);
      t.equal(refusal?.source, 'sqlite', `${tableName}: refused on the image`);
      t.equal(opened.at(-1).db, null, `${tableName}: the refused opening closed its handle`);
      t.same(columnsIn(replacement.dbPath, tableName), before,
        `${tableName}: the refused image is not altered`);
    });
  }
  t.end();
});

test('w-replacement-current-image-opens: the replacement of every exact-shape replica ' +
  'over its current image opens and reads the row written before shutdown', async (t) => {
  for (const entry of EXACT_SHAPE_TABLES) {
    const {tableName} = entry.schema;
    await withFoundedReplica(entry, async ({open, replacement, row}) => {
      const reopened = await open(replacement);
      const key = entry.schema.columns.find((column) => column.primaryKey).name;
      const read = reopened.db.prepare(`SELECT * FROM ${tableName} WHERE ${key} = ?`)
        .get(row[key]);
      t.equal(read?.[key], row[key], `${tableName}: the row written before shutdown is read`);
    });
  }
  t.end();
});

test('w-open-without-schema-refused-typed: an exact-shape replica opened without a ' +
  'schema is refused typed, never opened', async (t) => {
  t.equal(typeof tableBootstrap.isExactShapeSystemTable, 'function',
    'the one predicate over the exact-shape set is exported');
  for (const entry of EXACT_SHAPE_TABLES) {
    const {tableName} = entry.schema;
    t.equal(tableBootstrap.isExactShapeSystemTable?.(tableName), true,
      `${tableName} is in the exact-shape set`);
    await withFoundedReplica(entry, async ({open, opened, replacement}) => {
      replaceTableImage(replacement.dbPath, tableName, entry.previousImage);
      const before = columnsIn(replacement.dbPath, tableName);
      const withoutSchema = {...replacement};
      delete withoutSchema.schema;
      const refusal = await refusalOf(open(withoutSchema));
      t.comment(`MEASURED ${tableName} open without schema: ${JSON.stringify(refusal ?
        {code: refusal.code, source: refusal.source} : 'opened')}`);
      t.equal(refusal?.code, entry.code, `${tableName}: refused with its typed code`);
      t.equal(refusal?.source, 'catalog', `${tableName}: refused for the absent declaration`);
      t.equal(opened.at(-1).db, null, `${tableName}: the refused opening closed its handle`);
      t.same(columnsIn(replacement.dbPath, tableName), before,
        `${tableName}: the image is not altered`);
    });
  }
  t.end();
});

// ---------------------------------------------------------------------------
// w-every-production-open-carries-schema. Census (rg over src for
// `new PartitionService(` and every createPartitionService caller): the seed
// factory (seed-partitions-phase.js), the shared replica-handler factory
// (bootstrap-service-replica-registration-methods.js), fed by the
// replica-handler create, the recovery learner and the snapshot catch-up
// replacement, and the join factory (node-joining-publication-activation.js),
// fed by the handler and by the durable-rejoin restore plans (the only
// PARTITION entries queueJoinServiceReplica receives). Each producer runs
// through its real code below; the replacement is the receipt above.
// ---------------------------------------------------------------------------

const EXACT_SHAPE_TABLE_NAMES = EXACT_SHAPE_TABLES.map(({schema}) => schema.tableName);

test('production open path: the seed queues every exact-shape replica with its schema',
  async (t) => {
    const queued = [];
    const stop = new Error('stop after queueing');
    const phase = new SeedPartitionsPhase({delegates: {
      getLogger: () => QUIET,
      getConfig: () => ({replicaStaggerDelayMs: 0, maxConcurrentServiceActions: 1}),
      resetPartitionReplicas() {},
      getNodeId: () => NODE_ID,
      resolvePartitionDbPath: (partitionId, replicaId) => `${partitionId}/${replicaId}.db`,
      createBootstrapServiceDescriptor: (serviceType, serviceId) => ({serviceType, serviceId}),
      queueBootstrapServiceReplica: (_descriptor, options) => queued.push(options),
      triggerBootstrapReconciler: async () => {
        throw stop;
      },
    }});
    await assert.rejects(phase.phasePartitions(), (error) => error === stop);
    for (const tableName of EXACT_SHAPE_TABLE_NAMES) {
      const options = queued.filter((entry) => entry.tableName === tableName);
      t.ok(options.length > 0, `${tableName}: queued`);
      t.ok(options.every((entry) => entry.schema === getSchemaByTableName(tableName)),
        `${tableName}: every queued replica carries the declared schema`);
    }
    t.end();
  });

function catalogCache(tableName) {
  const cache = new SystemTableCache();
  const schema = getSchemaByTableName(tableName);
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.INSERT, seedTableRow(schema, 1));
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT,
    seedPartitionRow(schema, NODE_ID, 1));
  return cache;
}

test('production open path: a replica-handler create resolves the catalog schema of ' +
  'every exact-shape table', (t) => {
  for (const tableName of EXACT_SHAPE_TABLE_NAMES) {
    const partitionId = INITIAL_PARTITION_IDS[tableName];
    const replicaId = `${partitionId}-r1`;
    const handler = Object.create(ReplicaHandler.prototype);
    handler.systemTableCache = catalogCache(tableName);
    handler.hydratedMetadataByPartitionId = new Map();
    const context = handler.resolveReplicaContext(partitionId, replicaId, {
      bootstrapMembership: genesisStamp([replicaId], {[replicaId]: NODE_ID})});
    t.same(context.schema, getSchemaByTableName(tableName),
      `${tableName}: the create context carries the declared schema`);
  }
  t.end();
});

test('production open path: a durable-rejoin restore plan carries the schema of every ' +
  'exact-shape table', (t) => {
  for (const tableName of EXACT_SHAPE_TABLE_NAMES) {
    const partitionId = INITIAL_PARTITION_IDS[tableName];
    const cache = catalogCache(tableName);
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT, {
      service_id: `${partitionId}-r1`, replica_id: `${partitionId}-r1`,
      service_type: SERVICE_TYPE.PARTITION, node_id: NODE_ID, partition_id: partitionId,
      status: 'active', address: `${NODE_ID}/partition/${partitionId}-r1`,
      created_at: 1, updated_at: 1});
    const plans = buildDurableRejoinPartitionRestorePlans({systemTableCache: cache,
      nodeId: NODE_ID, dataDir: os.tmpdir(), logger: QUIET});
    t.equal(plans.length, 1, `${tableName}: one restore plan`);
    t.same(plans[0]?.schema, getSchemaByTableName(tableName),
      `${tableName}: the restore plan carries the declared schema`);
  }
  t.end();
});

// The recovery learner's schema read (its tables-row fallback names
// schema_json, a column TABLES does not have) is reached only for a table
// that is not a system table: for an exact-shape table the declared schema
// is resolved first, with or without the leader's schema in the request.
test('production open path: a recovery learner of every exact-shape table opens with ' +
  'its schema', async (t) => {
  for (const tableName of EXACT_SHAPE_TABLE_NAMES) {
    for (const leaderSchema of [undefined, getSchemaByTableName(tableName)]) {
      const partitionId = INITIAL_PARTITION_IDS[tableName];
      const targetReplicaId = `${partitionId}-r9`;
      const captured = [];
      const stop = new Error('stop after construction options');
      const handler = {
        nodeId: NODE_ID,
        systemTableCache: catalogCache(tableName),
        getTrackedService: () => null,
        getPartitionDbPath: (id, replicaId) => `${id}/${replicaId}.db`,
        throwIfShuttingDown() {},
        async createPartitionService(options) {
          captured.push(options);
          throw stop;
        },
      };
      await assert.rejects(handleMaterializeRecoveryLearner(handler, {
        partitionId, tableId: tableName, tableName, schema: leaderSchema,
        targetNodeId: NODE_ID, targetReplicaId,
        bootstrapMembership: genesisStamp([targetReplicaId], {[targetReplicaId]: NODE_ID}),
      }), (error) => error === stop);
      t.same(captured[0]?.schema, getSchemaByTableName(tableName),
        `${tableName} (leader schema ${leaderSchema ? 'sent' : 'absent'}): the learner ` +
        'opens with the declared schema');
    }
  }
  t.end();
});

// ---------------------------------------------------------------------------
// w-install-refusal-visible. The production offer router loop armed by
// ReplicaHandlerSetup (as in test/raft/snapshot-dispatcher-wiring.test.js),
// over a schema_migrations replica: a real generation whose schema_migrations
// table is not the current shape is served, installed over the replica's
// file, and the replacement's open runs the one exact-shape check over the
// installed image with the options the orchestration passed. The refusal
// reaches the node log once, and no live service serves the replica.
// ---------------------------------------------------------------------------

const SM = SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS;
const SM_PARTITION = INITIAL_PARTITION_IDS[SM];
const SM_REPLICA = `${SM_PARTITION}-r2`;
const PEER_NODE_ID = 'peer-node';

function createStubRouter(bulkChannelRegistry) {
  return {
    nodeId: NODE_ID,
    nodeAddress: `ws://${NODE_ID}:7000`,
    advertisedAddress: `ws://${NODE_ID}:7000`,
    bootIncarnation: TEST_BOOT_INCARNATION,
    bulkChannelRegistry,
    register() {},
  };
}

test('w-install-refusal-visible: a typed refusal at snapshot install is logged once and ' +
  'the replica does not serve', async (t) => {
  const warnings = [];
  const loggingService = LoggingService.getInstance();
  const forSubsystem = loggingService.forSubsystem.bind(loggingService);
  // Every warn naming the replica's partition, from any subsystem.
  loggingService.forSubsystem = (subsystem) => {
    const logger = forSubsystem(subsystem);
    return {...logger, warn: (message, meta) => {
      if (meta?.partitionId === SM_PARTITION) warnings.push({subsystem, message, meta});
      return logger.warn(message, meta);
    }};
  };
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exact-shape-install-'));
  const registry = createBulkTransferChannelRegistry({nodeId: NODE_ID});
  const serveRegistry = createBulkTransferChannelRegistry({nodeId: PEER_NODE_ID});
  const recreations = [];
  const systemTableCache = new SystemTableCache();
  systemTableCache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT,
    createLifecycleServiceRow({serviceId: SM_REPLICA, replicaId: SM_REPLICA,
      partitionId: SM_PARTITION, nodeId: NODE_ID, status: 'active'}));
  const messageRouter = createStubRouter(registry);
  const setup = ReplicaHandlerSetup.create({
    nodeId: NODE_ID,
    messageRouter,
    cdcIntegrationService: createLifecycleCdcServiceForCache(systemTableCache),
    systemTableCache,
    createPartitionService: async (serviceOptions) => {
      const service = {...serviceOptions, isShutdown: false, async shutdown() {
        this.isShutdown = true;
      }};
      recreations.push({options: serviceOptions, service});
      completePartitionConstructionFixture(service, serviceOptions);
      attachSnapshotCatchupDispatcher({service, systemTableCache, messageRouter});
      // The replacement's open: the one check over the installed image.
      const db = new Database(serviceOptions.dbPath);
      try {
        tableBootstrap.createPartitionServiceTable({db, logger: QUIET,
          tableName: serviceOptions.tableName, schema: serviceOptions.schema,
          partitionId: serviceOptions.partitionId,
          bootstrapMembership: serviceOptions.bootstrapMembership});
      } finally {
        db.close();
      }
      return service;
    },
    dataDir: os.tmpdir(),
  });
  try {
    const checkpointsRoot = path.join(workDir, 'checkpoints', 'source');
    const generation = await createSealedSourceGeneration({
      workDir, checkpointsRoot, partitionId: SM_PARTITION, stateTable: SM, term: 6,
      identity: Object.freeze({clusterId: RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID,
        raftGroupId: SM_PARTITION, entity: Object.freeze({kind: 'partition', id: SM}),
        membershipEpoch: 0}),
      entryCount: 4,
    });
    const targetDbPath = path.join(workDir, 'partition', 'target.db');
    seedEstablishedFollowerReceiver({replicaDbPath: targetDbPath, partitionId: SM_PARTITION,
      replicaId: SM_REPLICA, term: 6});
    const targetService = {
      partitionId: SM_PARTITION, tableId: SM, tableName: SM, schema: SCHEMA_MIGRATIONS_SCHEMA,
      replicaId: SM_REPLICA, replicaIds: [SM_REPLICA], nodeId: NODE_ID, dbPath: targetDbPath,
      isShutdown: false,
      async shutdown() {
        this.isShutdown = true;
      },
    };
    setup.replicaHandler.registerExistingReplica({replicaId: SM_REPLICA,
      partitionId: SM_PARTITION, tableName: SM, service: targetService});
    const pair = createInProcWebSocketPair();
    registry.adoptIncomingSocket({nodeId: PEER_NODE_ID, ws: pair.b});
    const serveConnection = serveRegistry.adoptIncomingSocket({nodeId: NODE_ID, ws: pair.a});
    const served = await serveSnapshotTransfer({
      socket: bulkConnectionTransferSocket(serveConnection),
      checkpointsRoot,
      generationIndex: generation.boundaryIndex,
      transferId: 'exact-shape-install',
    });
    t.equal(served.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.COMPLETED, 'the generation is served');
    await waitForCondition(() => recreations.some(({service}) => service.isShutdown),
      'the refused replacement is retired');
    await waitForCondition(() => warnings.length > 0, 'the install outcome is reported');
    t.comment(`MEASURED warnings ${JSON.stringify(warnings)}`);
    t.equal(recreations.length, 1, 'the replacement was opened once');
    t.same(recreations[0].options.schema, SCHEMA_MIGRATIONS_SCHEMA,
      'the orchestration opened the replacement with the schema');
    t.equal(warnings.length, 1, 'one warn');
    t.equal(warnings[0]?.meta?.partitionId, SM_PARTITION, 'naming the partition');
    t.match(String(warnings[0]?.meta?.detail),
      new RegExp(`^${SCHEMA_MIGRATIONS_SCHEMA_UNSUPPORTED}: unsupported ${SM} schema in sqlite`),
      'naming the typed code and the table');
    t.equal(targetService.isShutdown, true, 'the old service was shut down for the install');
    t.equal(recreations[0].service.isShutdown, true, 'the refused replacement was retired');
    const live = [...setup.replicaHandler.localServices.values()].filter((service) =>
      service?.partitionId === SM_PARTITION && service.isShutdown !== true);
    t.same(live, [], 'no live local service serves the replica');
    t.equal(setup.replicaHandler.localReplicas.get(SM_REPLICA)?.service?.isShutdown ?? true, true,
      'the tracked replica holds no live service');
  } finally {
    loggingService.forSubsystem = forSubsystem;
    setup.replicaStateMachine.stopTimeoutChecker();
    registry.closeAll();
    serveRegistry.closeAll();
    fs.rmSync(workDir, {recursive: true, force: true});
  }
  t.end();
});

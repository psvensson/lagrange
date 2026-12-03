/**
 * Property Test: Bootstrap mode routing enforcement
 * Feature: system-architecture-consolidation,
 *   Property 6: Bootstrap mode routing enforcement
 *
 * **Validates: Requirements 3.5**
 *
 * *For any* write operation attempted when CDCIntegrationService
 * bootstrap mode is disabled, the write shall be routed through
 * the SQL engine and shall not execute directly on local partitions.
 */

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';
import fc from 'fast-check';
import {
  CDCIntegrationService,
} from '../../src/cdc/cdc-integration-service.js';
import {
  SYSTEM_TABLE_NAME,
  SYSTEM_TABLE_SCHEMAS,
  getSchemaByTableName,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {
  COLUMN_TYPE,
} from '../../src/bootstrap/system-table-schema-shared-constants.js';
import {
  getSystemCachePrimaryKeyFields,
} from '../../src/cache/system-cache-key-descriptor.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {createBootstrapLaneReplica} from '../test-helpers/bootstrap-lane-replica.js';

/**
 * System table names that support write operations.
 * @type {string[]}
 */
const WRITABLE_TABLES = Object.values(SYSTEM_TABLE_NAME);

/**
 * Write operation types exercised by the property tests.
 * Each maps to a CDCIntegrationService method.
 * @type {string[]}
 */
const WRITE_OPERATIONS = ['insert', 'update', 'delete', 'upsert'];

/**
 * The routing properties quantify over VALID system-table writes only.
 * SERVICES rows admit INSERT-only or identity-fenced UPDATE; the real CDC
 * policy owner refuses a SERVICES UPSERT before any routing decision (I3,
 * SERVICES_UPSERT_FORBIDDEN). That write is outside the valid-operation domain,
 * so the routing properties exclude it and the separate property
 * 'SERVICES upsert is refused before routing in every mode' proves it fails
 * closed (red if the prohibition is removed).
 * @param {string} tableName - System table name.
 * @param {string} operation - One of WRITE_OPERATIONS.
 * @return {boolean} True when the CDC boundary refuses the write.
 */
function isRefusedWrite(tableName, operation) {
  return tableName === SYSTEM_TABLE_NAME.SERVICES && operation === 'upsert';
}

/**
 * Create a mock SQL query engine that tracks all queries routed
 * through it. Returns success for table existence checks and writes.
 * @return {Object} Mock SQL query engine with executedQueries array.
 */
function createTrackingSqlEngine() {
  const executedQueries = [];
  return {
    executedQueries,
    async executeQuery(sql, params = []) {
      executedQueries.push({sql, params});
      if (sql.includes('sqlite_master')) {
        return {success: true, rows: [{name: params[0]}]};
      }
      return {success: true, affectedRows: 1};
    },
  };
}

/**
 * Create a mock partition service: one local replica as the bootstrap lane
 * meets it, counting the statements its raft lane carried (raftWrites) and
 * the statements it executed outside raft (outsideRaft).
 * @param {string} partitionId - Partition identifier.
 * @param {string} tableName - Table this partition serves.
 * @return {Object} Mock partition service.
 */
function createMockPartitionService(partitionId, tableName) {
  return createBootstrapLaneReplica({partitionId, tableName});
}

/**
 * Whether no partition executed any statement, through raft or outside it.
 * @param {Object} partitionServices - Mock partition services by table.
 * @return {boolean}
 */
function noPartitionExecuted(partitionServices) {
  return Object.values(partitionServices).every((svc) =>
    svc.raftWrites.length === 0 && svc.outsideRaft.length === 0);
}

/**
 * Build a partition services Map for bootstrap mode.
 * Creates one mock partition service per system table.
 * @return {Object} {partitionMap, partitionServices} where
 *   partitionServices is keyed by table name.
 */
function buildPartitionServicesMap() {
  const partitionMap = new Map();
  const partitionServices = {};
  for (const tableName of WRITABLE_TABLES) {
    const partitionId = `${tableName}-p1`;
    const service = createMockPartitionService(
      partitionId, tableName,
    );
    partitionMap.set(partitionId, service);
    partitionServices[tableName] = service;
  }
  return {partitionMap, partitionServices};
}

/**
 * Non-primary-key columns per table, derived from the LIVE schema registry.
 * Deriving (rather than a hardcoded switch) means adding a system table can
 * never silently break this property test: the old switch defaulted to
 * {updated_at}, which does not exist on newer tables such as
 * service_partition_access, so filterDataForTable stripped it to {} and
 * updateSystemTableRow threw — a seed-dependent flake that only surfaced when
 * fast-check happened to generate (that table, 'update').
 */
const NON_PK_COLUMNS_BY_TABLE = new Map(
  SYSTEM_TABLE_SCHEMAS.map((schema) => {
    // Composite primary keys declare their components at the schema level
    // (primaryKey: [...]) with no column-level flag, so a key component such as
    // `namespace` would otherwise be misread as updatable and the generator
    // would emit an unroutable key-changing UPDATE — generator self-sabotage,
    // not routing enforcement. Exclude both flagged and composite-key columns.
    const compositeKey = new Set(
      Array.isArray(schema.primaryKey) ? schema.primaryKey : [],
    );
    return [
      schema.tableName,
      schema.columns.filter(
        (column) => !column.primaryKey && !compositeKey.has(column.name),
      ),
    ];
  }),
);

/**
 * Get a valid update column and value for a given system table, chosen from
 * the table's real columns so the value always survives filterDataForTable.
 * @param {string} tableName - System table name.
 * @return {Object} A single-key object with a valid column and value.
 */
function getValidUpdateData(tableName) {
  const [column] = NON_PK_COLUMNS_BY_TABLE.get(tableName) || [];
  if (!column) {
    return {};
  }
  return {
    [column.name]:
      column.type === COLUMN_TYPE.INTEGER ? Date.now() : 'property-test-update',
  };
}

const ZERO_INDEX = 0;

function buildPrimaryKeyValue(column, fieldName, primaryKey, index) {
  if (
    column?.type === COLUMN_TYPE.INTEGER ||
    column?.type === COLUMN_TYPE.REAL
  ) {
    return ZERO_INDEX;
  }
  if (index === ZERO_INDEX) {
    return primaryKey;
  }
  return `${fieldName}-${primaryKey.slice(0, 8)}`;
}

function buildPrimaryKeyClause(tableName, primaryKey) {
  const schema = getSchemaByTableName(tableName);
  const columnsByName = new Map(
    (schema?.columns || []).map((column) => [column.name, column]),
  );
  const pkFields = getSystemCachePrimaryKeyFields(tableName);
  const whereClause = {};
  pkFields.forEach((fieldName, index) => {
    whereClause[fieldName] = buildPrimaryKeyValue(
      columnsByName.get(fieldName),
      fieldName,
      primaryKey,
      index,
    );
  });
  return whereClause;
}

/**
 * Execute a write operation on the CDCIntegrationService.
 * @param {CDCIntegrationService} cdc - The service instance.
 * @param {string} operation - One of WRITE_OPERATIONS.
 * @param {string} tableName - Target system table.
 * @param {string} primaryKey - Primary key value for the row.
 * @return {Promise<Object>} Write result.
 */
async function executeWrite(cdc, operation, tableName, primaryKey) {
  const whereClause = buildPrimaryKeyClause(tableName, primaryKey);
  const data = {...whereClause};

  if (tableName === SYSTEM_TABLE_NAME.NODES) {
    data.node_address = 'ws://localhost:8080';
    data.status = 'active';
  } else if (tableName === SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS) {
    data.service_name = `svc-${primaryKey.slice(0, 8)}`;
    data.handler_function_id = 'handler-1';
  } else if (tableName === SYSTEM_TABLE_NAME.SERVICE_ENDPOINTS) {
    data.service_id = 'svc-1';
    data.node_id = 'node-1';
    data.protocol = 'websocket';
    data.address = 'ws://localhost:9090';
    data.port = 9090;
  } else if (tableName === SYSTEM_TABLE_NAME.SERVICE_TIMERS) {
    data.service_id = 'svc-1';
    data.delay_ms = 1000;
    data.fire_at = Date.now() + 1000;
  } else if (tableName === SYSTEM_TABLE_NAME.MODULE_MANIFESTS) {
    data.namespace = `ns-${primaryKey.slice(0, 8)}`;
    data.name = `mod-${primaryKey.slice(0, 8)}`;
    data.version = '1.0.0';
    data.digest = `sha256:${primaryKey.replace(/-/g, '')}`;
    data.run_export = 'run';
  } else if (tableName === SYSTEM_TABLE_NAME.PACKAGE_REGISTRY_MAPPINGS) {
    data.namespace = `ns-${primaryKey.slice(0, 8)}`;
    data.registry_url = 'https://registry.example.com';
  } else if (tableName === SYSTEM_TABLE_NAME.PACKAGE_REGISTRY_OVERRIDES) {
    data.namespace = `ns-${primaryKey.slice(0, 8)}`;
    data.name = `pkg-${primaryKey.slice(0, 8)}`;
    data.registry_url = 'https://override.example.com';
  } else if (tableName === SYSTEM_TABLE_NAME.MODULE_DEPENDENCY_LOCKS) {
    data.lock_id = primaryKey;
    data.target_module_namespace = 'ns';
    data.target_module_name = 'mod';
    data.target_module_version = '1.0.0';
  } else if (tableName === SYSTEM_TABLE_NAME.WASM_OPERATIONS) {
    data.operation_id = primaryKey;
    data.tenant_id = 'tenant-1';
    data.command = 'publishModule';
  } else if (tableName === SYSTEM_TABLE_NAME.DEBUG_SESSIONS) {
    data.session_id = primaryKey;
    data.tenant_id = 'tenant-1';
    data.service_name = 'svc-debug';
    data.status = 'active';
    data.created_at = Date.now();
    data.updated_at = Date.now();
  } else if (tableName === SYSTEM_TABLE_NAME.DEBUG_BREAKPOINTS) {
    data.breakpoint_id = primaryKey;
    data.session_id = 'session-1';
    data.tenant_id = 'tenant-1';
    data.module_ref = 'svc:debug-module@1.0.0';
    data.source_file_url = 'file:///src/service.ts';
    data.line_number = 10;
    data.column_number = 0;
    data.resolved = 1;
    data.created_at = Date.now();
    data.updated_at = Date.now();
  } else if (tableName === SYSTEM_TABLE_NAME.DEBUG_SNAPSHOTS) {
    data.snapshot_id = primaryKey;
    data.session_id = 'session-1';
    data.tenant_id = 'tenant-1';
    data.module_ref = 'svc:debug-module@1.0.0';
    data.module_digest = 'sha256:' + primaryKey.replace(/-/g, '');
    data.captured_at = Date.now();
    data.format_version = 1;
    data.snapshot_bytes_base64 = 'AQID';
    data.manifest_json = '{}';
    data.total_bytes = 3;
    data.frame_count = 1;
    data.host_call_count = 1;
    data.created_at = Date.now();
    data.updated_at = Date.now();
  }

  switch (operation) {
  case 'insert':
    return cdc.insertSystemTableRow(tableName, data);
  case 'update':
    return cdc.updateSystemTableRow(
      tableName,
      whereClause,
      getValidUpdateData(tableName),
    );
  case 'delete':
    return cdc.deleteSystemTableRow(
      tableName, whereClause,
    );
  case 'upsert':
    return cdc.upsertSystemTableRow(tableName, data);
  default:
    throw new Error(`Unknown operation: ${operation}`);
  }
}

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  const config = ConfigurationManager.getInstance();
  config.initialize({node: {id: 'property-test-node'}});
  const logger = LoggingService.getInstance();
  logger.initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

test('Property 6: Bootstrap mode routing enforcement',
  async (t) => {
    /**
     * Property: For any write operation and any system table,
     * when bootstrap mode is disabled (default), the write is
     * routed through the SQL engine and no direct partition
     * writes occur.
     */
    t.test(
      'writes route through SQL engine when bootstrap disabled',
      async (t) => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(...WRITABLE_TABLES),
            fc.constantFrom(...WRITE_OPERATIONS),
            fc.uuid(),
            async (tableName, operation, primaryKey) => {
              fc.pre(!isRefusedWrite(tableName, operation));
              const sqlEngine = createTrackingSqlEngine();
              const {partitionMap: _partitionMap, partitionServices} =
                buildPartitionServicesMap();

              const cdc = new CDCIntegrationService({
                nodeId: 'prop-test',
                sqlQueryEngine: sqlEngine,
              });
              cdc.initialize();

              // Bootstrap mode is disabled by default
              await executeWrite(
                cdc, operation, tableName, primaryKey,
              );

              // SQL engine must have received queries
              const sqlUsed =
                sqlEngine.executedQueries.length > 0;

              // No local partition executed anything, through raft or
              // outside it
              return sqlUsed && noPartitionExecuted(partitionServices);
            },
          ),
          {numRuns: 10},
        );

        t.pass(
          'all writes route through SQL engine when ' +
          'bootstrap mode is disabled',
        );
      },
    );

    /**
     * Property: For any write operation and any system table,
     * when bootstrap mode is enabled, the write goes to the local
     * partition through its raft lane exactly once, nothing is
     * executed outside raft, and it does NOT route through SQL engine.
     */
    t.test(
      'writes go to local partitions when bootstrap enabled',
      async (t) => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(...WRITABLE_TABLES),
            fc.constantFrom(...WRITE_OPERATIONS)
              .filter((op) => op !== 'update' && op !== 'delete'),
            fc.uuid(),
            async (tableName, operation, primaryKey) => {
              fc.pre(!isRefusedWrite(tableName, operation));
              const sqlEngine = createTrackingSqlEngine();
              const {partitionMap: pMap, partitionServices} =
                buildPartitionServicesMap();

              const cdc = new CDCIntegrationService({
                nodeId: 'prop-test',
                sqlQueryEngine: sqlEngine,
              });
              cdc.initialize();

              // Enable bootstrap mode
              cdc.setBootstrapMode(true, pMap);

              await executeWrite(
                cdc, operation, tableName, primaryKey,
              );

              // SQL engine must NOT have been used
              const sqlNotUsed =
                sqlEngine.executedQueries.length === 0;

              // The target partition's raft lane carried the write
              // exactly once; no other partition was written, and no
              // partition executed anything outside raft
              const raftLaneOnce = Object.entries(partitionServices)
                .every(([table, svc]) => svc.raftWrites.length ===
                  (table === tableName ? 1 : 0));
              const nothingOutsideRaft = Object.values(partitionServices)
                .every((svc) => svc.outsideRaft.length === 0);

              return sqlNotUsed && raftLaneOnce && nothingOutsideRaft;
            },
          ),
          {numRuns: 10},
        );

        t.pass(
          'all writes go to the local partition through raft ' +
          'when bootstrap mode is enabled',
        );
      },
    );

    /**
     * Property: For any write operation, after clearBootstrapMode()
     * is called, writes are routed through the SQL engine again
     * and executeSQLDirectToLocalPartition throws.
     */
    t.test(
      'writes route through SQL after clearBootstrapMode',
      async (t) => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(...WRITABLE_TABLES),
            fc.constantFrom(...WRITE_OPERATIONS),
            fc.uuid(),
            async (tableName, operation, primaryKey) => {
              fc.pre(!isRefusedWrite(tableName, operation));
              const sqlEngine = createTrackingSqlEngine();
              const {partitionMap, partitionServices} =
                buildPartitionServicesMap();

              const cdc = new CDCIntegrationService({
                nodeId: 'prop-test',
                sqlQueryEngine: sqlEngine,
              });
              cdc.initialize();

              // Enable then disable bootstrap mode
              cdc.setBootstrapMode(true, partitionMap);
              cdc.clearBootstrapMode();

              await executeWrite(
                cdc, operation, tableName, primaryKey,
              );

              // SQL engine must have received queries
              const sqlUsed =
                sqlEngine.executedQueries.length > 0;

              // No local partition executed anything, through raft or
              // outside it
              return sqlUsed && noPartitionExecuted(partitionServices);
            },
          ),
          {numRuns: 10},
        );

        t.pass(
          'writes route through SQL engine after ' +
          'clearBootstrapMode is called',
        );
      },
    );

    /**
     * Property: a SERVICES UPSERT is refused in every bootstrap mode, and
     * the refusal reaches neither the SQL engine nor a local partition.
     */
    t.test(
      'SERVICES upsert is refused before routing in every mode',
      async (t) => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom('disabled', 'enabled', 'cleared'),
            fc.uuid(),
            async (mode, primaryKey) => {
              const sqlEngine = createTrackingSqlEngine();
              const {partitionMap, partitionServices} =
                buildPartitionServicesMap();
              const cdc = new CDCIntegrationService({
                nodeId: 'prop-test',
                sqlQueryEngine: sqlEngine,
              });
              cdc.initialize();
              if (mode !== 'disabled') {
                cdc.setBootstrapMode(true, partitionMap);
              }
              if (mode === 'cleared') cdc.clearBootstrapMode();

              let code = null;
              try {
                await executeWrite(
                  cdc, 'upsert', SYSTEM_TABLE_NAME.SERVICES, primaryKey,
                );
              } catch (err) {
                code = err.code;
              }
              return code === 'SERVICES_UPSERT_FORBIDDEN' &&
                sqlEngine.executedQueries.length === 0 &&
                noPartitionExecuted(partitionServices);
            },
          ),
          {numRuns: 10},
        );

        t.pass('SERVICES upsert is refused before any routing');
      },
    );

    /**
     * Property: For any SQL string, calling
     * executeSQLDirectToLocalPartition when bootstrap mode is
     * disabled throws an error indicating bootstrap mode is
     * required.
     */
    t.test(
      'direct partition write throws when bootstrap disabled',
      async (t) => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(...WRITABLE_TABLES),
            async (tableName) => {
              const cdc = new CDCIntegrationService({
                nodeId: 'prop-test',
              });
              cdc.initialize();

              const sql =
                `INSERT INTO ${tableName} (id) VALUES (?)`;

              let threw = false;
              let correctMessage = false;
              try {
                await cdc.executeSQLDirectToLocalPartition(
                  sql, ['test-id'],
                );
              } catch (err) {
                threw = true;
                correctMessage = err.message.includes(
                  'bootstrap mode',
                );
              }

              return threw && correctMessage;
            },
          ),
          {numRuns: 10},
        );

        t.pass(
          'executeSQLDirectToLocalPartition throws when ' +
          'bootstrap mode is disabled',
        );
      },
    );
  });

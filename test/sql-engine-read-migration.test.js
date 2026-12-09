/**
 * Tests for SQL engine read migration (Task 12.4).
 * Verifies that migrated components call sqlQueryEngine.executeQuery
 * instead of direct systemTableCache access, and that queries return
 * equivalent results to former cache reads.
 */

import {test, beforeEach, afterEach} from '../src/test-helpers/tap.js';
import {TablePolicyService} from '../src/policy/table-policy-service.js';
import {DynamicConfigService} from '../src/config/dynamic-config-service.js';
import {ContextManager, ContextType} from '../src/function/context-manager.js';
import {IndexService} from '../src/index-management/index-service.js';
import {ConfigurationManager} from '../src/config/configuration-manager.js';
import {LoggingService} from '../src/logging/logging-service.js';
import {
  DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES,
  DEFAULT_PAGINATED_READ_PAGE_ROWS,
} from '../src/control-plane/control-plane-system-table-gateway-paginated-read.js';

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  const config = ConfigurationManager.getInstance();
  config.initialize({node: {id: 'test-node'}});
  const logger = LoggingService.getInstance();
  logger.initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

/**
 * Create a tracking SQL engine that records all queries.
 * @param {Function} handler - Query handler.
 * @return {Object} SQL engine with query log.
 */
function createTrackingEngine(handler) {
  const queries = [];
  return {
    queries,
    executeQuery: async (sql, params, options) => {
      queries.push({sql, params, options});
      return handler(sql, params, options);
    },
  };
}

// --- TablePolicyService ---

test('TablePolicyService uses SQL engine for getTablePolicy',
  async (t) => {
    const engine = createTrackingEngine((sql, params) => {
      if (sql.includes('FROM tables')) {
        return {
          rows: [{
            table_id: params[0],
            table_policies: '{"splitTrafficThreshold": 5}',
          }],
        };
      }
      return {rows: []};
    });

    const service = new TablePolicyService({
      sqlQueryEngine: engine,
    });

    const policy = await service.getTablePolicy('t1');

    t.equal(engine.queries.length, 1,
      'Should make exactly 1 SQL query');
    t.match(engine.queries[0].sql, /FROM tables/,
      'Should query tables table');
    t.same(engine.queries[0].params, ['t1'],
      'Should pass table ID as param');
    t.equal(policy.splitTrafficThreshold, 5,
      'Should return parsed policy');
  });

test('TablePolicyService uses SQL engine for getPolicyForPartition',
  async (t) => {
    const engine = createTrackingEngine((sql, _params) => {
      if (sql.includes('FROM partitions')) {
        return {
          rows: [{partition_id: 'p1', table_id: 't1', replica_count: 7}],
        };
      }
      if (sql.includes('FROM tables')) {
        return {
          rows: [{
            table_id: 't1',
            table_policies: '{"splitTrafficThreshold": 7}',
          }],
        };
      }
      return {rows: []};
    });

    const service = new TablePolicyService({
      sqlQueryEngine: engine,
    });

    const policy = await service.getPolicyForPartition('p1');

    t.equal(engine.queries.length, 2,
      'Should make 2 SQL queries');
    t.match(engine.queries[0].sql, /FROM partitions/,
      'First query should be partitions');
    t.match(engine.queries[1].sql, /FROM tables/,
      'Second query should be tables');
    t.equal(policy.splitTrafficThreshold, 7,
      'Should return correct policy');
  });

// --- DynamicConfigService ---

test('DynamicConfigService uses SQL engine for getConfigFromTable',
  async (t) => {
    const engine = createTrackingEngine((sql, params) => {
      if (sql.includes('FROM config WHERE')) {
        return {
          success: true,
          rows: [{
            config_key: params[0],
            config_value: '42',
            value_type: 'number',
          }],
        };
      }
      return {success: true, rows: []};
    });

    const service = new DynamicConfigService({
      sqlQueryEngine: engine,
    });
    await service.initialize();
    const config = await service.getConfigFromTable('answer');

    t.ok(engine.queries.length >= 1,
      'Should make at least 1 SQL query');
    t.match(engine.queries[0].sql, /FROM config/,
      'Should query config table');
    t.equal(config.config_value, '42',
      'Should return config row from SQL');
  });

test('DynamicConfigService uses SQL engine for getAll',
  async (t) => {
    const firstPageSql = 'SELECT * FROM config ORDER BY config_key ASC LIMIT ?';
    const engine = createTrackingEngine((sql) => {
      if (sql === firstPageSql) {
        return {
          success: true,
          rows: [{
            config_key: 'k1',
            config_value: 'v1',
            value_type: 'string',
          }],
        };
      }
      return {success: true, rows: []};
    });

    const service = new DynamicConfigService({
      sqlQueryEngine: engine,
    });

    const all = await service.getAll();

    const getAllQuery = engine.queries.find((q) => q.sql === firstPageSql);
    t.ok(getAllQuery, 'Should issue keyset-paginated query for config rows');
    t.same(getAllQuery.params, [DEFAULT_PAGINATED_READ_PAGE_ROWS],
      'Should pass canonical page row limit');
    t.equal(getAllQuery.options?.resultMaxRows, DEFAULT_PAGINATED_READ_PAGE_ROWS,
      'Should bound per-page resultMaxRows');
    t.equal(getAllQuery.options?.resultMaxBytes, DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES,
      'Should bound per-page resultMaxBytes');
    t.equal(all.k1, 'v1',
      'Should include value from SQL');
  });

test('DynamicConfigService paginates getAll across multiple keyset pages',
  async (t) => {
    const totalRows = DEFAULT_PAGINATED_READ_PAGE_ROWS + 1;
    const allRows = Array.from({length: totalRows}, (_, index) => ({
      config_key: `k-${String(index).padStart(4, '0')}`,
      config_value: `v-${String(index).padStart(4, '0')}`,
      value_type: 'string',
    }));
    const firstPageSql = 'SELECT * FROM config ORDER BY config_key ASC LIMIT ?';
    const nextPageSql =
      'SELECT * FROM config WHERE config_key > ? ORDER BY config_key ASC LIMIT ?';

    const engine = createTrackingEngine((sql, params) => {
      if (sql === firstPageSql) {
        return {
          success: true,
          rows: allRows.slice(0, params[0]),
        };
      }
      if (sql === nextPageSql) {
        const [cursorKey, limit] = params;
        return {
          success: true,
          rows: allRows
            .filter((row) => row.config_key > cursorKey)
            .slice(0, limit),
        };
      }
      return {success: true, rows: []};
    });

    const service = new DynamicConfigService({
      sqlQueryEngine: engine,
    });

    const all = await service.getAll();

    const boundaryRow = allRows[DEFAULT_PAGINATED_READ_PAGE_ROWS - 1];
    const lastRow = allRows[totalRows - 1];
    t.equal(engine.queries.length, 2,
      'Should issue exactly 2 keyset page queries');
    t.equal(engine.queries[0].sql, firstPageSql,
      'First query should request initial keyset page');
    t.same(engine.queries[0].params, [DEFAULT_PAGINATED_READ_PAGE_ROWS],
      'First query should pass default page size');
    t.equal(engine.queries[0].options?.resultMaxRows, DEFAULT_PAGINATED_READ_PAGE_ROWS,
      'First query should bound resultMaxRows');
    t.equal(engine.queries[0].options?.resultMaxBytes, DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES,
      'First query should bound resultMaxBytes');
    t.equal(engine.queries[1].sql, nextPageSql,
      'Second query should resume after boundary key');
    t.same(engine.queries[1].params,
      [boundaryRow.config_key, DEFAULT_PAGINATED_READ_PAGE_ROWS],
      'Second query should pass boundary cursor and default page size');
    t.equal(engine.queries[1].options?.resultMaxRows, DEFAULT_PAGINATED_READ_PAGE_ROWS,
      'Second query should bound resultMaxRows');
    t.equal(engine.queries[1].options?.resultMaxBytes, DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES,
      'Second query should bound resultMaxBytes');
    t.equal(all[allRows[0].config_key], allRows[0].config_value,
      'Should deserialize first key from page 1');
    t.equal(all[boundaryRow.config_key], boundaryRow.config_value,
      'Should deserialize boundary key from page 1');
    t.equal(all[lastRow.config_key], lastRow.config_value,
      'Should deserialize final key from page 2');
  });

// --- ContextManager ---

test('ContextManager uses SQL engine for getContext',
  async (t) => {
    const engine = createTrackingEngine((sql, params) => {
      if (sql.includes('context_type = ?') &&
          sql.includes('context_name = ?')) {
        return {
          rows: [{
            context_id: 'ctx-1',
            context_type: params[0],
            context_name: params[1],
            context_data: '{"key":"val"}',
            owner_id: null,
            created_at: 1000,
            updated_at: 1000,
          }],
        };
      }
      return {rows: []};
    });

    const manager = new ContextManager({
      sqlQueryEngine: engine,
    });

    const ctx = await manager.getContext(
      ContextType.FUNCTION, 'test-ctx',
    );

    t.equal(engine.queries.length, 1,
      'Should make 1 SQL query');
    t.match(engine.queries[0].sql, /FROM contexts/,
      'Should query contexts table');
    t.same(ctx.data, {key: 'val'},
      'Should return parsed context data');
  });

test('ContextManager uses SQL engine for getContextsByOwner',
  async (t) => {
    const engine = createTrackingEngine((sql, params) => {
      if (sql.includes('owner_id = ?')) {
        return {
          rows: [{
            context_id: 'ctx-1',
            context_type: 'function',
            context_name: 'c1',
            context_data: '{}',
            owner_id: params[0],
            created_at: 1000,
            updated_at: 1000,
          }],
        };
      }
      return {rows: []};
    });

    const manager = new ContextManager({
      sqlQueryEngine: engine,
    });

    const contexts = await manager.getContextsByOwner('owner-1');

    t.equal(engine.queries.length, 1,
      'Should make 1 SQL query');
    t.match(engine.queries[0].sql, /owner_id/,
      'Should query by owner_id');
    t.equal(contexts.length, 1,
      'Should return 1 context');
  });

// --- IndexService ---

test('IndexService uses SQL engine for loadIndicesFromCache',
  async (t) => {
    const firstPageSql = 'SELECT * FROM indices ORDER BY index_id ASC LIMIT ?';
    const engine = createTrackingEngine((sql) => {
      if (sql === firstPageSql) {
        return {
          success: true,
          rows: [{
            index_id: 'idx-1',
            table_id: 't1',
            index_name: 'idx_test',
            column_names: '["col1"]',
            index_type: 'btree',
            created_at: 1000,
          }],
        };
      }
      return {success: true, rows: []};
    });

    const service = new IndexService({
      sqlQueryEngine: engine,
    });

    await service.initialize();

    const loadQuery = engine.queries.find((q) => q.sql === firstPageSql);
    t.ok(loadQuery, 'Should issue keyset-paginated query for indices on init');
    t.same(loadQuery.params, [DEFAULT_PAGINATED_READ_PAGE_ROWS],
      'Should pass canonical page row limit');
    t.equal(loadQuery.options?.resultMaxRows, DEFAULT_PAGINATED_READ_PAGE_ROWS,
      'Should bound per-page resultMaxRows');
    t.equal(loadQuery.options?.resultMaxBytes, DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES,
      'Should bound per-page resultMaxBytes');
    t.equal(service.getTotalIndexCount(), 1,
      'Should load 1 index');

    await service.shutdown();
  });

test('IndexService uses SQL engine for getPartitionsForTable',
  async (t) => {
    const engine = createTrackingEngine((sql, params) => {
      if (sql.includes('FROM partitions WHERE table_id')) {
        return {
          rows: [
            {partition_id: 'p1', table_id: params[0]},
          ],
        };
      }
      if (sql.includes('FROM partitions WHERE partition_id')) {
        return {
          rows: [{
            partition_id: params[0],
            table_id: 't1',
            tableName: 'test_table',
          }],
        };
      }
      return {rows: []};
    });

    const service = new IndexService({
      sqlQueryEngine: engine,
    });

    // Access private method directly for testing
    const partitions =
      await service.getPartitionsForTable('t1');

    t.ok(engine.queries.length >= 1,
      'Should make SQL queries');
    t.match(engine.queries[0].sql, /FROM partitions/,
      'Should query partitions table');
    t.equal(partitions.length, 1,
      'Should return 1 partition');
  });

// --- Null guard tests ---

test('Services return empty results without SQL engine',
  async (t) => {
    // ContextManager
    const manager = new ContextManager();
    const contexts = await manager.getContextsByOwner('o1');
    t.same(contexts, [],
      'ContextManager returns empty array without engine');

    // DynamicConfigService
    const configService = new DynamicConfigService();
    const configRow = await configService.getAll();
    t.ok(configRow,
      'DynamicConfigService returns defaults without engine');
  });

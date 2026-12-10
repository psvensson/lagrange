/**
 * Witness 1: Deterministic red-on-revert Core witness for autocommit SELECT
 * across partition split + source retirement.
 *
 * Proves:
 * - All 3 retirement states: (a) incomplete dissolution (P_src stays in
 *   partitions at ver=V, NORMAL with 0 active services / NO_HANDLER),
 *   (b) complete dissolution (P_src deleted from partitions & services on
 *   authority while still cached locally), and (c) live post-cutover P_src
 *   (SPLIT_CUTOVER_ACTIVE with lagging local cache, localVersion=V+1, and
 *   removal-fenced SERVING_ADMISSION_FENCED_FOR_REMOVAL).
 * - Planned-vs-refreshed detection even when CDC already updated local cache
 *   while paused between planning and execution.
 * - Multi-partition fanout [P_sib, P_src]: generation-V partial results are
 *   completely discarded and NEVER mixed with generation-(V+1) results.
 * - Range-ordered ORDER BY ... LIMIT, cross-table JOIN, and GSI two-stage
 *   SELECT across base-table split + incomplete dissolution.
 * - Causal authority refresh order (TABLES before PARTITIONS & SERVICES),
 *   Raft-index-fenced ghost eviction of deleted partitions & services rows,
 *   and single shared caller deadline budget.
 * - Mandatory negative control: genuinely missing partition with unchanged
 *   authoritative topology and no active transition does NOT spin replanning
 *   and stays non-retryable.
 */
import {test} from '../../src/test-helpers/tap.js';
import {TABLES} from '../../src/constants/index.js';
import {CACHE_CDC_OPERATIONS as CDC_OP} from '../../src/cache/cache-constants.js';
import {PARTITION_TRANSITION_STATE} from
  '../../src/partition/partition-constants.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {createTimeoutBudget} from '../../src/control-plane/timeout-budget.js';
import {
  attachGlobalIndexFixture,
  createSplitRetirementCluster,
  installPostPlanPauseHook,
  makeServiceRow,
} from './select-split-retirement-test-support.js';

const ITEMS_DDL =
  'CREATE TABLE items (id INTEGER PRIMARY KEY, tenant TEXT, name TEXT)';
const USERS_DDL =
  'CREATE TABLE users (id INTEGER PRIMARY KEY, label TEXT)';
const ORDERS_DDL =
  'CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, amount INTEGER)';

function baseItemsTableSpec(partitions) {
  return {
    name: 'items',
    primaryKey: ['id'],
    ddl: ITEMS_DDL,
    version: 1,
    partitions,
  };
}

function splitSingleItemsPartition(cluster, dissolutionMode, extra = {}) {
  cluster.applySplitOnAuthority({
    tableName: 'items',
    newVersion: 2,
    sourcePartitionId: 'items-p-src',
    dissolutionMode,
    children: [
      {
        partitionId: 'items-p-left',
        start: null,
        end: 50,
        rows: [
          {id: 10, tenant: 'acme', name: 'alpha'},
          {id: 20, tenant: 'acme', name: 'beta'},
        ],
      },
      {
        partitionId: 'items-p-right',
        start: 50,
        end: null,
        rows: [
          {id: 60, tenant: 'acme', name: 'gamma'},
          {id: 80, tenant: 'beta', name: 'delta'},
        ],
      },
    ],
    ...extra,
  });
}

test('Witness 1a: point SELECT replans across incomplete source dissolution with causal refresh',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        baseItemsTableSpec([
          {
            partitionId: 'items-p-src',
            start: null,
            end: null,
            rows: [
              {id: 10, tenant: 'acme', name: 'alpha'},
              {id: 60, tenant: 'acme', name: 'gamma'},
            ],
          },
        ]),
      ],
    });
    try {
      const hook = installPostPlanPauseHook(cluster.engine, {
        onBeforeExecute: async () => {
          splitSingleItemsPartition(cluster, 'incomplete');
        },
      });

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [60],
      );

      t.equal(res.success, true, 'SELECT succeeds after split + incomplete dissolution');
      t.same(res.rows, [{id: 60, name: 'gamma'}], 'exact row returned from V+1 child');
      t.equal(hook.getSelectCalls(), 2, 'planned once on V and replanned once on V+1');

      const tablesIdx = cluster.authorityReadOrder.findIndex(
        (entry) => entry.tableName === TABLES.TABLES && entry.target === 'items',
      );
      const partitionsIdx = cluster.authorityReadOrder.findIndex(
        (entry) => entry.tableName === TABLES.PARTITIONS && entry.target === 'items',
      );
      const servicesIdx = cluster.authorityReadOrder.findIndex(
        (entry) => entry.tableName === TABLES.SERVICES,
      );
      t.ok(tablesIdx >= 0, 'authority read TABLES');
      t.ok(partitionsIdx > tablesIdx, 'causal order: TABLES read completes before PARTITIONS');
      t.ok(servicesIdx > tablesIdx, 'causal order: TABLES read completes before SERVICES');

      t.equal(
        cluster.cache.get(TABLES.SERVICES, 'items-p-src-r1'),
        undefined,
        'ghost retired source service row evicted from local cache',
      );
      t.equal(
        cluster.cache.get(TABLES.TABLES, 'items')?.active_partition_version,
        2,
        'local cache updated to active_partition_version=2',
      );
      const childDeliveries = cluster.deliveryLog.filter(
        (d) => d.partitionId === 'items-p-right',
      );
      t.equal(childDeliveries.length, 1, 'delivered once to V+1 right child');
      t.equal(
        childDeliveries[0].expectedPartitionVersion,
        2,
        'replanned read stamps expectedPartitionVersion=2',
      );
    } finally {
      cluster.close();
    }
  });

test('Witness 1b: complete source dissolution evicts ghost partition & service rows with Raft-index fencing',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        baseItemsTableSpec([
          {
            partitionId: 'items-p-src',
            start: null,
            end: null,
            rows: [{id: 10, tenant: 'acme', name: 'alpha'}],
          },
        ]),
      ],
    });
    try {
      installPostPlanPauseHook(cluster.engine, {
        onBeforeExecute: async () => {
          splitSingleItemsPartition(cluster, 'complete');
        },
      });

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [10],
      );

      t.equal(res.success, true, 'SELECT succeeds after complete source dissolution');
      t.same(res.rows, [{id: 10, name: 'alpha'}], 'exact row returned from V+1 left child');
      t.equal(
        cluster.cache.get(TABLES.PARTITIONS, 'items-p-src'),
        undefined,
        'deleted source partition row evicted even when non-empty V+1 partitions returned',
      );
      t.equal(
        cluster.cache.get(TABLES.SERVICES, 'items-p-src-r1'),
        undefined,
        'deleted source service row evicted',
      );

      // Raft-index fence check: a fresher CDC upsert at higher sourceLogIndex
      // must NOT be evicted by an older authority read witness.
      const newerRow = {
        ...makeServiceRow('items-p-fresh', 9000, 'active'),
        service_id: 'items-p-fresh-r1',
      };
      cluster.cache.applySystemTableChange(TABLES.SERVICES, CDC_OP.UPSERT, newerRow, {
        sourcePartition: 'services-p1',
        sourceLogIndex: 999999,
      });
      await cluster.engine.refreshTableRoutingMetadataFromAuthority('items');
      t.ok(
        cluster.cache.get(TABLES.SERVICES, 'items-p-fresh-r1'),
        'Raft-index fencing preserves fresher CDC service row against older authority read',
      );
    } finally {
      cluster.close();
    }
  });

test('Witness 1c: live post-cutover P_src rejects stale read across all 3 live-fenced modes',
  async (t) => {
    const modes = [
      {
        label: 'SPLIT_CUTOVER_ACTIVE while P_src local tables cache still lags at V',
        extra: {
          updateSourceLocalVersion: false,
          sourceSplitReplication: {phase: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE},
        },
      },
      {
        label: 'live P_src with localTableVersion=V+1',
        extra: {updateSourceLocalVersion: true},
      },
      {
        label: 'live P_src with removalServingAdmissionFenced=true',
        extra: {sourceRemovalFenced: true},
      },
    ];

    for (const mode of modes) {
      const cluster = createSplitRetirementCluster({
        tables: [
          baseItemsTableSpec([
            {
              partitionId: 'items-p-src',
              start: null,
              end: null,
              rows: [{id: 60, tenant: 'acme', name: 'stale-src-row'}],
            },
          ]),
        ],
      });
      try {
        const hook = installPostPlanPauseHook(cluster.engine, {
          onBeforeExecute: async () => {
            splitSingleItemsPartition(cluster, 'live_fenced', mode.extra);
          },
        });

        const res = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ?',
          [60],
        );

        t.equal(res.success, true, `${mode.label}: SELECT succeeds after replan`);
        t.same(
          res.rows,
          [{id: 60, name: 'gamma'}],
          `${mode.label}: returns fresh V+1 child row (never stale-src-row)`,
        );
        t.equal(hook.getSelectCalls(), 2, `${mode.label}: replanned once`);
      } finally {
        cluster.close();
      }
    }
  });

test('Witness 1d: replans even when CDC already updated local cache to V+1 while paused',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        baseItemsTableSpec([
          {
            partitionId: 'items-p-src',
            start: null,
            end: null,
            rows: [{id: 60, tenant: 'acme', name: 'alpha'}],
          },
        ]),
      ],
    });
    try {
      const hook = installPostPlanPauseHook(cluster.engine, {
        onBeforeExecute: async () => {
          splitSingleItemsPartition(cluster, 'incomplete', {syncLocalCache: true});
        },
      });

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [60],
      );

      t.equal(res.success, true, 'SELECT succeeds when CDC updated cache while paused');
      t.same(res.rows, [{id: 60, name: 'gamma'}], 'exact row returned from V+1');
      t.equal(hook.getSelectCalls(), 2, 'plannedSig(V) !== afterSig(V+1) triggers replan');
    } finally {
      cluster.close();
    }
  });

test('Witness 1e: multi-partition fanout [P_sib, P_src] discards partial generation-V results completely',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        baseItemsTableSpec([
          {
            partitionId: 'items-p-sib',
            start: null,
            end: 100,
            rows: [
              {id: 10, tenant: 'acme', name: 'gen1-sib-stale'},
              {id: 20, tenant: 'acme', name: 'gen1-sib-stale-2'},
            ],
          },
          {
            partitionId: 'items-p-src',
            start: 100,
            end: null,
            rows: [
              {id: 110, tenant: 'acme', name: 'gen1-src'},
              {id: 210, tenant: 'acme', name: 'gen1-src'},
            ],
          },
        ]),
      ],
    });
    try {
      let attempt = 0;
      const hook = installPostPlanPauseHook(cluster.engine, {
        onBeforeExecute: async () => {
          attempt += 1;
          cluster.applySplitOnAuthority({
            tableName: 'items',
            newVersion: 2,
            sourcePartitionId: 'items-p-src',
            dissolutionMode: 'incomplete',
            keepSiblings: [
              {
                partitionId: 'items-p-sib',
                start: null,
                end: 100,
              },
            ],
            children: [
              {
                partitionId: 'items-p-left',
                start: 100,
                end: 200,
                rows: [{id: 110, tenant: 'acme', name: 'gen2-left'}],
              },
              {
                partitionId: 'items-p-right',
                start: 200,
                end: null,
                rows: [{id: 210, tenant: 'acme', name: 'gen2-right'}],
              },
            ],
          });
          // Keep P_sib's own local version at 1 on attempt 1 so P_sib returns
          // generation-1 rows while P_src fails with NO_HANDLER. Then right
          // before attempt 2, update P_sib to generation-2 data so mixing would
          // expose gen1-sib-stale!
          const sibPart = cluster.partitions.get('items-p-sib');
          sibPart.systemTableCache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, {
            table_id: 'items',
            table_name: 'items',
            active_partition_version: 1,
            updated_at: 6000,
          });
        },
      });
      // Advance P_sib to generation-2 rows right after attempt 1 finishes.
      const origRefresh = cluster.engine.refreshTableRoutingMetadataFromAuthority.bind(
        cluster.engine,
      );
      cluster.engine.refreshTableRoutingMetadataFromAuthority = async (...args) => {
        const sibPart = cluster.partitions.get('items-p-sib');
        sibPart.db.prepare('UPDATE items SET name = ? WHERE id = 10').run('gen2-sib-fresh');
        sibPart.db.prepare('DELETE FROM items WHERE id = 20').run();
        sibPart.systemTableCache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, {
          table_id: 'items',
          table_name: 'items',
          active_partition_version: 2,
          updated_at: 7000,
        });
        return origRefresh(...args);
      };

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items ORDER BY id ASC',
      );

      t.equal(attempt, 1);
      t.equal(hook.getSelectCalls(), 2, 'full statement replanned on V+1');
      t.equal(res.success, true, 'fanout SELECT succeeds cleanly');
      t.same(
        res.rows,
        [
          {id: 10, name: 'gen2-sib-fresh'},
          {id: 110, name: 'gen2-left'},
          {id: 210, name: 'gen2-right'},
        ],
        'generation-1 partial results from P_sib completely discarded; zero duplicates/missing rows',
      );
    } finally {
      cluster.close();
    }
  });

test('Witness 1f: range-ordered ORDER BY ... LIMIT replans across split + retirement',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        baseItemsTableSpec([
          {
            partitionId: 'items-p-src',
            start: null,
            end: null,
            rows: [
              {id: 10, tenant: 'acme', name: 'alpha'},
              {id: 20, tenant: 'acme', name: 'beta'},
              {id: 60, tenant: 'acme', name: 'gamma'},
              {id: 80, tenant: 'beta', name: 'delta'},
            ],
          },
        ]),
      ],
    });
    try {
      installPostPlanPauseHook(cluster.engine, {
        onBeforeExecute: async () => {
          splitSingleItemsPartition(cluster, 'incomplete');
        },
      });

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items ORDER BY id ASC LIMIT 3',
      );

      t.equal(res.success, true, 'ORDER BY LIMIT SELECT succeeds after replan');
      t.same(
        res.rows,
        [
          {id: 10, name: 'alpha'},
          {id: 20, name: 'beta'},
          {id: 60, name: 'gamma'},
        ],
        'exact top-3 rows returned in order across V+1 children',
      );
    } finally {
      cluster.close();
    }
  });

test('Witness 1g: cross-table JOIN replans when joined table splits & retires',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        {
          name: 'users',
          primaryKey: ['id'],
          ddl: USERS_DDL,
          version: 1,
          partitions: [
            {
              partitionId: 'users-p1',
              start: null,
              end: null,
              rows: [
                {id: 1, label: 'alice'},
                {id: 2, label: 'bob'},
              ],
            },
          ],
        },
        {
          name: 'orders',
          primaryKey: ['id'],
          ddl: ORDERS_DDL,
          version: 1,
          partitions: [
            {
              partitionId: 'orders-p-src',
              start: null,
              end: null,
              rows: [
                {id: 100, user_id: 1, amount: 500},
                {id: 200, user_id: 2, amount: 900},
              ],
            },
          ],
        },
      ],
    });
    try {
      const hook = installPostPlanPauseHook(cluster.engine, {
        onBeforeExecute: async () => {
          cluster.applySplitOnAuthority({
            tableName: 'orders',
            newVersion: 2,
            sourcePartitionId: 'orders-p-src',
            dissolutionMode: 'incomplete',
            children: [
              {
                partitionId: 'orders-p-left',
                start: null,
                end: 150,
                rows: [{id: 100, user_id: 1, amount: 500}],
              },
              {
                partitionId: 'orders-p-right',
                start: 150,
                end: null,
                rows: [{id: 200, user_id: 2, amount: 900}],
              },
            ],
          });
        },
      });

      const res = await cluster.engine.executeQuery(
        'SELECT u.id, o.amount FROM users u JOIN orders o ON u.id = o.user_id ORDER BY u.id ASC',
      );

      t.equal(res.success, true, 'JOIN succeeds after joined table splits + retires');
      t.same(
        res.rows,
        [
          {id: 1, amount: 500},
          {id: 2, amount: 900},
        ],
        'exact joined rows returned across V+1 orders partitions',
      );
      t.equal(hook.getSelectCalls(), 2, 'complete JOIN replanned once');
    } finally {
      cluster.close();
    }
  });

test('Witness 1h: GSI two-stage SELECT replans across base-table split + incomplete dissolution',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        baseItemsTableSpec([
          {
            partitionId: 'items-p-src',
            start: null,
            end: null,
            rows: [
              {id: 10, tenant: 'acme', name: 'alpha'},
              {id: 60, tenant: 'acme', name: 'gamma'},
            ],
          },
        ]),
      ],
    });
    try {
      attachGlobalIndexFixture(cluster, {
        tableName: 'items',
        indexName: 'idx_items_tenant',
        columnNames: ['tenant'],
        basePrimaryKeyColumns: ['id'],
        columnTypes: {tenant: 'TEXT', id: 'INTEGER'},
        indexRows: [
          {tenant: 'acme', __base_pk_id: 10, __base_partition_id: 'items-p-src'},
          {tenant: 'acme', __base_pk_id: 60, __base_partition_id: 'items-p-src'},
        ],
      });

      const coordinator = cluster.engine.indexService.getGlobalIndexCoordinator();
      const origTwoStage = coordinator.readRouter.executeTwoStageIndexQuery.bind(
        coordinator.readRouter,
      );
      let gsiExecCalls = 0;
      coordinator.readRouter.executeTwoStageIndexQuery = async (...args) => {
        gsiExecCalls += 1;
        if (gsiExecCalls === 1) {
          splitSingleItemsPartition(cluster, 'incomplete');
        }
        return origTwoStage(...args);
      };

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE tenant = ? ORDER BY id ASC',
        ['acme'],
      );

      t.equal(res.success, true, 'GSI two-stage SELECT succeeds after base-table split');
      t.same(
        res.rows,
        [
          {id: 10, name: 'alpha'},
          {id: 60, name: 'gamma'},
        ],
        'exact base rows fetched from V+1 children despite stale __base_partition_id in GSI',
      );
      t.equal(gsiExecCalls, 2, 'GSI query replanned cleanly after base partition retirement');
    } finally {
      cluster.close();
    }
  });

test('Witness 1i: replanning respects caller shared deadline budget without timeout amplification',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        baseItemsTableSpec([
          {
            partitionId: 'items-p-src',
            start: null,
            end: null,
            rows: [{id: 60, tenant: 'acme', name: 'gamma'}],
          },
        ]),
      ],
    });
    try {
      const budget = createTimeoutBudget({
        budgetMs: 200,
        now: cluster.getNow,
      });
      const hook = installPostPlanPauseHook(cluster.engine, {
        onBeforeExecute: async () => {
          splitSingleItemsPartition(cluster, 'incomplete');
          // Advance fake clock past the caller's single shared deadline before
          // replanning can start a second attempt.
          cluster.advanceNow(250);
        },
      });

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [60],
        {timeoutBudget: budget},
      );

      t.equal(res.success, false, 'fails once caller shared deadline is exhausted');
      t.equal(hook.getSelectCalls(), 1, 'does not amplify timeout or launch extra attempt past deadline');
    } finally {
      cluster.close();
    }
  });

test('Witness 1j (NEGATIVE CONTROL): genuinely missing partition with unchanged topology stays non-retryable and does not spin',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        baseItemsTableSpec([
          {
            partitionId: 'items-p-missing',
            start: null,
            end: null,
            registerService: false,
            registered: false,
            rows: [],
          },
        ]),
      ],
    });
    try {
      const hook = installPostPlanPauseHook(cluster.engine, {
        onBeforeExecute: async () => {},
      });

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [10],
      );

      t.equal(res.success, false, 'genuinely missing partition fails');
      t.equal(hook.getSelectCalls(), 1, 'does NOT spin replanning when authoritative topology is unchanged');
      t.not(res.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
        'not falsely upgraded to STALE_PARTITION_EPOCH');
      t.not(res.errorCode, QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE,
        'not falsely upgraded to TOPOLOGY_TRANSITION_ACTIVE');
      t.not(res.deferRetry, true, 'not falsely marked deferRetry=true');
    } finally {
      cluster.close();
    }
  });

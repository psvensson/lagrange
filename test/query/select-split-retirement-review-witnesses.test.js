/**
 * Discriminating adversarial regression witnesses for quest-review findings
 * B1–B5 and NB1–NB3 (+ NB5) on the SELECT-across-split-retirement repair.
 */
import {test} from '../../src/test-helpers/tap.js';
import {TABLES} from '../../src/constants/index.js';
import {CACHE_CDC_OPERATIONS as CDC_OP} from '../../src/cache/cache-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {QUERY_ERROR_CODE, QUERY_OPERATION} from '../../src/query/query-constants.js';
import {
  QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
} from '../../src/query/query-execution-budget.js';
import {DistributedTransactionCoordinator} from
  '../../src/query/distributed/distributed-transaction-coordinator.js';
import {
  PARTICIPANT_ANSWER_DISPOSITION,
  PARTICIPANT_ANSWER_DISPOSITION_FIELD,
  PARTICIPANT_ENLISTMENT_MODE,
} from '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {
  canRetryEmptyWriteCandidates,
} from '../../src/query/query-executor-partition-failure.js';
import {
  evictAbsentCatalogRowsFromBatch,
} from '../../src/query/sql-query-engine-metadata-eviction.js';
import {
  METADATA_AUTHORITY_REFRESH_OUTCOME,
  METADATA_AUTHORITY_UNAVAILABLE_REASON,
} from '../../src/query/sql-query-engine-metadata-authority-refresh.js';
import {createTimeoutBudget} from '../../src/control-plane/timeout-budget.js';
import {PG_ERROR_CODE} from '../../src/runtime/pgwire-protocol-constants.js';
import {resolveFailureSqlState} from '../../src/runtime/pgwire-result-mapper.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {answerParticipantTransactionRequest} from
  '../test-helpers/participant-protocol-double.js';
import {
  attachGlobalIndexFixture,
  createSplitRetirementCluster,
  installPostPlanEnlistPauseHook,
  makePartitionRow,
  makeServiceRow,
} from './select-split-retirement-test-support.js';

const ITEMS_DDL =
  'CREATE TABLE items (id INTEGER PRIMARY KEY, tenant TEXT, name TEXT)';
const COMP_DDL =
  'CREATE TABLE comp_orders ' +
  '(tenant TEXT, seq INTEGER, tag TEXT, amount INTEGER, PRIMARY KEY (tenant, seq))';

function makePreSubmissionBeginError(partitionId) {
  const err = new Error(`Partition service not found: ${partitionId}`);
  err.deliveryDisposition = QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE;
  err.partitionId = partitionId;
  return err;
}

function makeBeginDeferError(partitionId) {
  const err = new Error(`Cutover paused on ${partitionId}`);
  err.deferRetry = true;
  err[PARTICIPANT_ANSWER_DISPOSITION_FIELD] = PARTICIPANT_ANSWER_DISPOSITION.DEFER;
  err.partitionId = partitionId;
  return err;
}

function makeAmbiguousTimeoutError(partitionId) {
  const err = new Error(`Request timed out on ${partitionId}`);
  err.errorCode = QUERY_ERROR_CODE.TIMEOUT;
  err.partitionId = partitionId;
  return err;
}

function createDirectCoordinator({beginParticipant, prepareParticipant, rollbackParticipant}) {
  return new DistributedTransactionCoordinator({
    beginParticipant,
    prepareParticipant: prepareParticipant || (async (_s, pid, id) =>
      answerParticipantTransactionRequest({...id, operation: QUERY_OPERATION.PREPARE}, pid)),
    commitParticipant: async (_s, pid, req) =>
      answerParticipantTransactionRequest({...req, operation: QUERY_OPERATION.COMMIT}, pid),
    rollbackParticipant,
    persistTransaction: async () => {},
    persistParticipant: async () => {},
    persistTransactionParticipantSet: async () => {},
    persistTransactionDecision: async () => {},
    canPersistTransactionState: () => true,
    participantRetryBaseDelayMs: 1,
    participantRetryMaxDelayMs: 2,
    sleep: async () => {},
  });
}

test('B1 Path 1a: P1 fails first BEGIN pre-submission, succeeds later BEGIN, fails PREPARE -> ROLLBACK reaches P1',
  async (t) => {
    let p1BeginCalls = 0;
    const rolledBack = [];
    const coord = createDirectCoordinator({
      beginParticipant: async (_sessionId, partitionId, identity) => {
        if (partitionId === 'p1') {
          p1BeginCalls += 1;
          if (p1BeginCalls === 1) throw makePreSubmissionBeginError('p1');
        }
        return answerParticipantTransactionRequest(
          {...identity, operation: QUERY_OPERATION.BEGIN}, partitionId,
        );
      },
      prepareParticipant: async () => {
        throw new Error('simulated prepare failure');
      },
      rollbackParticipant: async (_sessionId, partitionId, req) => {
        rolledBack.push(partitionId);
        return answerParticipantTransactionRequest(
          {...req, operation: QUERY_OPERATION.ROLLBACK}, partitionId,
        );
      },
    });

    await coord.begin('s-b1a');
    let firstErr = null;
    try {
      await coord.enlistParticipantsOwned('s-b1a', ['p1'], PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE);
    } catch (err) {
      firstErr = err;
    }
    t.ok(firstErr, 'first BEGIN fails pre-submission');

    const second = await coord.enlistParticipantsOwned(
      's-b1a', ['p1'], PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE,
    );
    t.equal(second.success, true, 'second BEGIN succeeds');

    const tx = coord.transactionsBySession.get('s-b1a');
    t.equal(tx.participants.get('p1').beginDeliveryMayHaveReached, true);
    t.equal(tx.participants.get('p1').beginPreSubmissionUnreached, false);
    t.same(coord.getRollbackParticipantKeys(tx), ['p1'], 'P1 included in rollback keys');

    const commitRes = await coord.commit('s-b1a');
    t.equal(commitRes.success, false, 'commit fails on PREPARE and rolls back');
    t.same(rolledBack, ['p1'], 'ROLLBACK was sent to P1');
  });

test('B1 Path 1b: multi-partition authoritative enlist [P1, P2] where P1 succeeds and P2 fails -> ROLLBACK reaches P1',
  async (t) => {
    const rolledBack = [];
    const coord = createDirectCoordinator({
      beginParticipant: async (_sessionId, partitionId, identity) => {
        if (partitionId === 'p2') throw makePreSubmissionBeginError('p2');
        return answerParticipantTransactionRequest(
          {...identity, operation: QUERY_OPERATION.BEGIN}, partitionId,
        );
      },
      rollbackParticipant: async (_sessionId, partitionId, req) => {
        rolledBack.push(partitionId);
        return answerParticipantTransactionRequest(
          {...req, operation: QUERY_OPERATION.ROLLBACK}, partitionId,
        );
      },
    });

    await coord.begin('s-b1b');
    let enlistErr = null;
    try {
      await coord.enlistParticipantsOwned(
        's-b1b', ['p1', 'p2'], PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE,
      );
    } catch (err) {
      enlistErr = err;
    }
    t.ok(enlistErr, 'multi-partition enlist rejects when P2 fails');

    const tx = coord.transactionsBySession.get('s-b1b');
    t.equal(tx.participants.get('p1').beginDeliveryMayHaveReached, true, 'P1 latched reached');
    t.equal(tx.participants.get('p1').beginPreSubmissionUnreached, false);
    t.equal(tx.participants.get('p2').beginPreSubmissionUnreached, true, 'P2 unreached');
    t.same(coord.getRollbackParticipantKeys(tx), ['p1'], 'only P1 needs rollback');

    const rb = await coord.rollback('s-b1b');
    t.equal(rb.success, true, 'ROLLBACK completes cleanly');
    t.same(rolledBack, ['p1'], 'ROLLBACK delivered to P1');
  });

test('B1 Path 1c: DEFER -> ambiguous timeout -> PRE_SUBMISSION inside beginParticipantWithDeferRetry keeps ROLLBACK obligation',
  async (t) => {
    let attempts = 0;
    const rolledBack = [];
    const coord = createDirectCoordinator({
      beginParticipant: async () => {
        attempts += 1;
        if (attempts === 1) throw makeBeginDeferError('p1');
        if (attempts === 2) throw makeAmbiguousTimeoutError('p1');
        throw makePreSubmissionBeginError('p1');
      },
      rollbackParticipant: async (_sessionId, partitionId, req) => {
        rolledBack.push(partitionId);
        return answerParticipantTransactionRequest(
          {...req, operation: QUERY_OPERATION.ROLLBACK}, partitionId,
        );
      },
    });
    coord.participantRetryMaxRetries = 1;

    await coord.begin('s-b1c');
    let err = null;
    try {
      await coord.enlistParticipantsOwned('s-b1c', ['p1'], PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE);
    } catch (caught) {
      err = caught;
    }
    t.ok(err, 'enlist failed after final pre-submission error');
    t.equal(attempts, 3, 'initial DEFER + ambiguous retry + final pre-submission retry ran');

    const tx = coord.transactionsBySession.get('s-b1c');
    const p1 = tx.participants.get('p1');
    t.equal(p1.beginDeliveryMayHaveReached, true, 'monotonic latch records earlier reachable attempt');
    t.equal(p1.beginPreSubmissionUnreached, false, 'NEVER marked pre-submission unreached');
    t.same(coord.getRollbackParticipantKeys(tx), ['p1'], 'P1 retained for ROLLBACK');

    const rb = await coord.rollback('s-b1c');
    t.equal(rb.success, true);
    t.same(rolledBack, ['p1'], 'ROLLBACK sent to P1');
  });

test('B2: ordinary writes keep full deadline retry authority past readRetryLimit during transient leader restart and lagging partitions CDC',
  async (t) => {
    // Part 1: ordinary INSERT hitting NO_HANDLER 5 times (readRetryAttempts=2) recovers on attempt 6.
    {
      const cluster = createSplitRetirementCluster({
        readRetryAttempts: 2,
        leaderRetryDelayMs: 5,
        queryTimeoutMs: 2000,
        tables: [
          {
            name: 'items',
            primaryKey: ['id'],
            ddl: ITEMS_DDL,
            version: 1,
            partitions: [
              {partitionId: 'items-p1', start: null, end: null, rows: []},
            ],
          },
        ],
      });
      try {
        cluster.engine.queryExecutor.noHandlerAddressQuarantineMs = 1;
        const part = cluster.partitions.get('items-p1');
        part.registered = false;
        let deliverCount = 0;
        const origDeliver = cluster.engine.queryExecutor.messageRouter.deliver.bind(
          cluster.engine.queryExecutor.messageRouter,
        );
        cluster.engine.queryExecutor.messageRouter.deliver = async (addr, msg) => {
          deliverCount += 1;
          if (deliverCount >= 6) {
            part.registered = true;
          }
          return origDeliver(addr, msg);
        };

        const res = await cluster.engine.executeQuery(
          'INSERT INTO items (id, tenant, name) VALUES (?, ?, ?)',
          [42, 'acme', 'recovered-after-restart'],
          {timeoutMs: 2000},
        );
        t.equal(res.success, true, 'ordinary INSERT retries past readRetryLimit and succeeds');
        t.ok(deliverCount >= 6, `retried past readRetryLimit=2 (attempts=${deliverCount})`);
      } finally {
        cluster.close();
      }
    }

    // Part 2: lagging partitions CDC (hasPartitionRecord=false) with hasRoutableService=true
    // keeps retrying until lagging TABLES.PARTITIONS CDC catches up and write succeeds.
    {
      const cache = new SystemTableCache();
      cache.applySystemTableChange(TABLES.SERVICES, CDC_OP.UPSERT, makeServiceRow('p-lag', 1000));
      let emptySnapshots = 0;
      let delivered = 0;
      const executor = new QueryExecutor({
        nodeId: 'node-select-split-1',
        systemCache: cache,
        controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
        messageRouter: {
          async deliver() {
            delivered += 1;
            return buildDeliveryEnvelope({acknowledged: true}, {
              success: true, rows: [], changes: 1,
            });
          },
        },
      });
      executor.readRetryAttempts = 2;
      executor.leaderRetryDelayMs = 5;
      executor.noHandlerAddressQuarantineMs = 1;
      const origSnapshot = executor.getPartitionRoutingSnapshot.bind(executor);
      executor.getPartitionRoutingSnapshot = (...args) => {
        const snapshot = origSnapshot(...args);
        if (!cache.get(TABLES.PARTITIONS, 'p-lag')) {
          emptySnapshots += 1;
          if (emptySnapshots === 4) {
            cache.applySystemTableChange(
              TABLES.PARTITIONS,
              CDC_OP.UPSERT,
              makePartitionRow('t', {partitionId: 'p-lag', start: null, end: null}, 1, 1001),
            );
          }
        }
        return snapshot;
      };

      const res = await executor.executeOnPartition(
        'p-lag',
        'INSERT INTO t VALUES (1)',
        [],
        false,
        true,
        false,
        {timeoutMs: 2000, tableName: 't'},
      );
      t.equal(
        res.success,
        true,
        'lagging partitions CDC with routable service keeps retrying and succeeds',
      );
      t.equal(emptySnapshots, 4, 'retried past attempt 1 and readRetryLimit=2 while CDC lagged');
      t.equal(delivered, 1, 'delivered write once lagging partitions CDC arrived');
    }
  });

test('B3 + NB5: GSI Stage 2 uses canonical PartitionResolver for TEXT-encoded INTEGER bounds ("50") and composite PK JSON tuple bounds',
  async (t) => {
    // Part 1: INTEGER key 9 < 50 (where lexicographic "9" > "50" would misroute!)
    {
      const cluster = createSplitRetirementCluster({
        tables: [
          {
            name: 'items',
            primaryKey: ['id'],
            ddl: ITEMS_DDL,
            version: 1,
            partitions: [
              {
                partitionId: 'items-p-src',
                start: null,
                end: null,
                rows: [
                  {id: 9, tenant: 'acme', name: 'nine'},
                  {id: 60, tenant: 'acme', name: 'sixty'},
                ],
              },
            ],
          },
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
            {tenant: 'acme', __base_pk_id: 9, __base_partition_id: 'items-p-src'},
            {tenant: 'acme', __base_pk_id: 60, __base_partition_id: 'items-p-src'},
          ],
        });
        const coord = cluster.engine.indexService.getGlobalIndexCoordinator();
        const origTwoStage = coord.readRouter.executeTwoStageIndexQuery.bind(coord.readRouter);
        let calls = 0;
        coord.readRouter.executeTwoStageIndexQuery = async (...args) => {
          calls += 1;
          if (calls === 1) {
            cluster.applySplitOnAuthority({
              tableName: 'items',
              newVersion: 2,
              sourcePartitionId: 'items-p-src',
              dissolutionMode: 'incomplete',
              children: [
                {
                  partitionId: 'items-p-left',
                  start: null,
                  end: 50,
                  keyType: 'INTEGER',
                  rows: [{id: 9, tenant: 'acme', name: 'nine'}],
                },
                {
                  partitionId: 'items-p-right',
                  start: 50,
                  end: null,
                  keyType: 'INTEGER',
                  rows: [{id: 60, tenant: 'acme', name: 'sixty'}],
                },
              ],
            });
          }
          return origTwoStage(...args);
        };

        const res = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE tenant = ? ORDER BY id ASC',
          ['acme'],
        );
        t.equal(
          typeof cluster.cache.get(TABLES.PARTITIONS, 'items-p-left').partition_key_end,
          'string',
          'fixture stores realistic SQLite TEXT-encoded boundary "50"',
        );
        t.equal(res.success, true, 'GSI SELECT with INTEGER key 9 vs TEXT bound "50" succeeds');
        t.same(res.rows, [{id: 9, name: 'nine'}, {id: 60, name: 'sixty'}]);
        const leftHits = cluster.deliveryLog.filter((d) => d.partitionId === 'items-p-left');
        const rightHits = cluster.deliveryLog.filter((d) => d.partitionId === 'items-p-right');
        t.equal(leftHits.length, 1, 'key 9 routed directly to items-p-left (numeric 9 < 50)');
        t.equal(rightHits.length, 1, 'key 60 routed directly to items-p-right');
      } finally {
        cluster.close();
      }
    }

    // Part 2: Composite PK (tenant, seq) with JSON tuple boundary ["acme", 50]
    {
      const cluster = createSplitRetirementCluster({
        tables: [
          {
            name: 'comp_orders',
            primaryKey: ['tenant', 'seq'],
            ddl: COMP_DDL,
            version: 1,
            partitions: [
              {
                partitionId: 'comp-p-src',
                start: null,
                end: null,
                keyType: 'COMPOSITE',
                rows: [
                  {tenant: 'acme', seq: 9, tag: 'vip', amount: 10},
                  {tenant: 'acme', seq: 60, tag: 'vip', amount: 20},
                ],
              },
            ],
          },
        ],
      });
      try {
        attachGlobalIndexFixture(cluster, {
          tableName: 'comp_orders',
          indexName: 'idx_comp_tag',
          columnNames: ['tag'],
          basePrimaryKeyColumns: ['tenant', 'seq'],
          columnTypes: {tag: 'TEXT', tenant: 'TEXT', seq: 'INTEGER'},
          indexRows: [
            {
              tag: 'vip',
              __base_pk_tenant: 'acme',
              __base_pk_seq: 9,
              __base_partition_id: 'comp-p-src',
            },
            {
              tag: 'vip',
              __base_pk_tenant: 'acme',
              __base_pk_seq: 60,
              __base_partition_id: 'comp-p-src',
            },
          ],
        });
        const coord = cluster.engine.indexService.getGlobalIndexCoordinator();
        const origTwoStage = coord.readRouter.executeTwoStageIndexQuery.bind(coord.readRouter);
        let calls = 0;
        coord.readRouter.executeTwoStageIndexQuery = async (...args) => {
          calls += 1;
          if (calls === 1) {
            cluster.applySplitOnAuthority({
              tableName: 'comp_orders',
              newVersion: 2,
              sourcePartitionId: 'comp-p-src',
              dissolutionMode: 'incomplete',
              children: [
                {
                  partitionId: 'comp-p-left',
                  start: null,
                  end: ['acme', 50],
                  keyType: 'COMPOSITE',
                  rows: [{tenant: 'acme', seq: 9, tag: 'vip', amount: 10}],
                },
                {
                  partitionId: 'comp-p-right',
                  start: ['acme', 50],
                  end: null,
                  keyType: 'COMPOSITE',
                  rows: [{tenant: 'acme', seq: 60, tag: 'vip', amount: 20}],
                },
              ],
            });
          }
          return origTwoStage(...args);
        };

        const res = await cluster.engine.executeQuery(
          'SELECT tenant, seq, amount FROM comp_orders WHERE tag = ? ORDER BY seq ASC',
          ['vip'],
        );
        t.equal(res.success, true, 'composite-PK GSI SELECT succeeds after split');
        t.same(res.rows, [
          {tenant: 'acme', seq: 9, amount: 10},
          {tenant: 'acme', seq: 60, amount: 20},
        ]);
        t.equal(
          cluster.deliveryLog.filter((d) => d.partitionId === 'comp-p-left').length,
          1,
          'composite key ["acme", 9] routed directly to comp-p-left',
        );
        t.equal(
          cluster.deliveryLog.filter((d) => d.partitionId === 'comp-p-right').length,
          1,
          'composite key ["acme", 60] routed directly to comp-p-right',
        );
      } finally {
        cluster.close();
      }
    }
  });

test('B4: concurrently dropped table (ABSENT on authority) inside explicit tx NEVER returns STALE_PARTITION_EPOCH or deferRetry=true',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        {
          name: 'items',
          primaryKey: ['id'],
          ddl: ITEMS_DDL,
          version: 1,
          partitions: [
            {partitionId: 'items-p-sib', start: null, end: 100, rows: [{id: 10, tenant: 'a', name: 'x'}]},
            {partitionId: 'items-p-src', start: 100, end: null, rows: [{id: 220, tenant: 'a', name: 'y'}]},
          ],
        },
      ],
    });
    try {
      const sessionId = 'sess-dropped-table';
      await cluster.engine.executeQuery('BEGIN', [], {sessionId});
      const first = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?', [10], {sessionId},
      );
      t.equal(first.success, true);

      installPostPlanEnlistPauseHook(cluster.engine, {
        onBeforeEnlist: async () => {
          cluster.authorityTables.delete('items');
          cluster.authorityPartitions.delete('items-p-sib');
          cluster.authorityPartitions.delete('items-p-src');
          cluster.authorityServices.delete('items-p-src-r1');
          cluster.partitions.get('items-p-src').registered = false;
        },
      });

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?', [220], {sessionId},
      );
      t.equal(res.success, false, 'dropped table SELECT fails');
      t.not(res.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
        'dropped table MUST NOT return STALE_PARTITION_EPOCH');
      t.not(res.deferRetry, true, 'dropped table MUST NOT set deferRetry=true');
      t.not(resolveFailureSqlState(res), PG_ERROR_CODE.SERIALIZATION_FAILURE,
        'dropped table MUST NOT map to pgwire 40001');
    } finally {
      cluster.close();
    }
  });

test('B5: user-table refresh preserves system-partition services and guards partition eviction when partitionResultValid=false',
  async (t) => {
    // Part 1: system partition services survive user-table refresh even without cached partition rows.
    {
      const cluster = createSplitRetirementCluster({
        tables: [
          {
            name: 'items',
            primaryKey: ['id'],
            ddl: ITEMS_DDL,
            version: 1,
            partitions: [{partitionId: 'items-p1', start: null, end: null, rows: []}],
          },
        ],
      });
      try {
        cluster.cache.applySystemTableChange(
          TABLES.SERVICES, CDC_OP.UPSERT, makeServiceRow('nodes-p1', 1000),
          {sourcePartition: 'services-p1', sourceLogIndex: 10},
        );
        cluster.cache.applySystemTableChange(
          TABLES.SERVICES, CDC_OP.UPSERT, makeServiceRow('tables-p1', 1000),
          {sourcePartition: 'services-p1', sourceLogIndex: 10},
        );
        // Authority services snapshot omits nodes-p1 and tables-p1.
        await cluster.engine.refreshTableRoutingMetadataFromAuthority('items');

        t.ok(
          cluster.cache.get(TABLES.SERVICES, 'nodes-p1-r1'),
          'nodes-p1 service row preserved during user-table refresh',
        );
        t.ok(
          cluster.cache.get(TABLES.SERVICES, 'tables-p1-r1'),
          'tables-p1 service row preserved during user-table refresh',
        );
      } finally {
        cluster.close();
      }
    }

    // Part 2: !hasTableRow with partitionResultValid=false does NOT evict TABLES.PARTITIONS
    // or pass readAuthorityWitness: null.
    {
      const cache = new SystemTableCache();
      cache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, {
        table_id: 'items', table_name: 'items', active_partition_version: 1, updated_at: 1000,
      });
      cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.UPSERT, {
        partition_id: 'items-p1', table_id: 'items', table_name: 'items',
        partition_version: 1, state: 'NORMAL', updated_at: 1000,
      });
      const tableWitness = {
        state: 'observed', partitionId: 'tables-p1', role: RAFT_ROLE.LEADER,
        servingNodeId: 'n1', servingReplicaId: 'tables-p1-r1', term: 1,
        appliedIndex: 20, commitIndex: 20, currentTermApplied: true, observedAtMs: 5000,
      };
      const seenOptions = [];
      const storeProxy = {
        getAll: (tbl) => cache.getAll(tbl),
        applySystemTableChange: (tbl, op, row, opts) => {
          seenOptions.push({tbl, op, witness: opts?.readAuthorityWitness ?? null});
          return cache.applySystemTableChange(tbl, op, row, opts);
        },
      };
      evictAbsentCatalogRowsFromBatch({
        store: storeProxy,
        gateway: null,
        tableName: 'items',
        results: [
          {success: true, rows: [], rowSetComplete: true, readAuthorityWitness: tableWitness},
          {success: false, rows: []},
          {success: false, rows: []},
        ],
        observedAtMs: 5000,
        isInvalidCatalogReadResult: (res) => !res || res.success !== true,
        authorityOptionsFor: (obs, res) => ({
          authoritativeObservedAtMs: obs,
          readAuthorityWitness: res?.readAuthorityWitness || null,
        }),
      });
      t.equal(cache.get(TABLES.TABLES, 'items'), undefined, 'absent table row evicted');
      t.ok(
        cache.get(TABLES.PARTITIONS, 'items-p1'),
        'partition row NOT evicted when partitionResultValid=false',
      );
      t.equal(
        seenOptions.some((entry) => entry.witness === null),
        false,
        'NEVER passed readAuthorityWitness: null to eviction',
      );
    }
  });

test('NB1: GSI two-stage SELECT forwards caller timeoutBudget & cancellationToken and stops at deadline',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        {
          name: 'items',
          primaryKey: ['id'],
          ddl: ITEMS_DDL,
          version: 1,
          partitions: [
            {partitionId: 'items-p-src', start: null, end: null, rows: [{id: 10, tenant: 'acme', name: 'a'}]},
          ],
        },
      ],
    });
    try {
      attachGlobalIndexFixture(cluster, {
        tableName: 'items',
        indexName: 'idx_items_tenant',
        columnNames: ['tenant'],
        basePrimaryKeyColumns: ['id'],
        columnTypes: {tenant: 'TEXT', id: 'INTEGER'},
        indexRows: [{tenant: 'acme', __base_pk_id: 10, __base_partition_id: 'items-p-src'}],
      });

      const budget = createTimeoutBudget({configuredBudgetMs: 150, now: cluster.getNow});
      const cancellationToken = {isCancelled: () => false};
      const seenOptions = [];
      const origExec = cluster.engine.queryExecutor.executeOnPartition.bind(
        cluster.engine.queryExecutor,
      );
      cluster.engine.queryExecutor.executeOnPartition = async (...args) => {
        const opts = args[6] || {};
        seenOptions.push({
          partitionId: args[0],
          hasBudget: opts.timeoutBudget === budget,
          hasCancel: opts.cancellationToken === cancellationToken,
        });
        const out = await origExec(...args);
        if (args[0] === 'gsi-p1') {
          cluster.advanceNow(200);
        }
        return out;
      };

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE tenant = ?',
        ['acme'],
        {timeoutBudget: budget, cancellationToken},
      );
      t.equal(res.success, false, 'GSI SELECT stops once shared caller budget expires');
      t.ok(seenOptions.length >= 2, 'Stage 1 and Stage 2 received forwarded options');
      t.equal(seenOptions[0].hasBudget, true, 'Stage 1 received caller timeoutBudget');
      t.equal(seenOptions[0].hasCancel, true, 'Stage 1 received caller cancellationToken');
      t.equal(seenOptions[1].hasBudget, true, 'Stage 2 received caller timeoutBudget');
      t.equal(seenOptions[1].hasCancel, true, 'Stage 2 received caller cancellationToken');
    } finally {
      cluster.close();
    }
  });

test('NB2: ambiguous volatile read BEGIN timeout keeps participant in readOnlyParticipants so ROLLBACK still cleans it up',
  async (t) => {
    const rolledBack = [];
    const coord = createDirectCoordinator({
      beginParticipant: async (_sessionId, partitionId, identity) => {
        if (partitionId === 'p-timeout') {
          throw makeAmbiguousTimeoutError('p-timeout');
        }
        return answerParticipantTransactionRequest(
          {...identity, operation: QUERY_OPERATION.BEGIN}, partitionId,
        );
      },
      rollbackParticipant: async (_sessionId, partitionId, req) => {
        rolledBack.push(partitionId);
        return answerParticipantTransactionRequest(
          {...req, operation: QUERY_OPERATION.ROLLBACK}, partitionId,
        );
      },
    });

    await coord.begin('s-nb2');
    let caught = null;
    try {
      await coord.enlistParticipantsOwned(
        's-nb2', ['p-ok', 'p-timeout'], PARTICIPANT_ENLISTMENT_MODE.VOLATILE_READ,
      );
    } catch (err) {
      caught = err;
    }
    t.ok(caught, 'enlist rejects on ambiguous timeout');

    const tx = coord.transactionsBySession.get('s-nb2');
    t.equal(
      tx.readOnlyParticipants.has('p-timeout'),
      true,
      'ambiguous timeout participant RETAINED in readOnlyParticipants',
    );
    await coord.rollback('s-nb2');
    t.ok(
      rolledBack.includes('p-timeout'),
      'best-effort ROLLBACK still sent to ambiguously timed-out volatile participant',
    );
    t.ok(rolledBack.includes('p-ok'), 'ROLLBACK also sent to active volatile participant');
  });

test('NB3: raw {timeoutMs} decrements follow-up PARTITIONS/SERVICES RPC timeouts and aborts if exhausted',
  async (t) => {
    const cluster = createSplitRetirementCluster({
      tables: [
        {
          name: 'items',
          primaryKey: ['id'],
          ddl: ITEMS_DDL,
          version: 1,
          partitions: [{partitionId: 'items-p1', start: null, end: null, rows: []}],
        },
      ],
    });
    try {
      const seenTimeouts = [];
      const origRead = cluster.gateway.readAuthoritativeRows.bind(cluster.gateway);
      let advanceOnTables = 320;
      cluster.gateway.readAuthoritativeRows = async (tableName, sql, params, options) => {
        seenTimeouts.push({tableName, timeoutMs: options?.timeoutMs});
        if (tableName === TABLES.TABLES) {
          cluster.advanceNow(advanceOnTables);
        }
        return origRead(tableName, sql, params, options);
      };

      const res1 = await cluster.engine.refreshTableRoutingMetadataFromAuthority(
        'items', {timeoutMs: 500},
      );
      t.equal(res1.outcome, METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND);
      const partRead = seenTimeouts.find((e) => e.tableName === TABLES.PARTITIONS);
      const svcRead = seenTimeouts.find((e) => e.tableName === TABLES.SERVICES);
      t.ok(partRead && partRead.timeoutMs <= 185, `PARTITIONS timeout decremented (${partRead?.timeoutMs}ms)`);
      t.ok(svcRead && svcRead.timeoutMs <= 185, `SERVICES timeout decremented (${svcRead?.timeoutMs}ms)`);

      seenTimeouts.length = 0;
      advanceOnTables = 600;
      const res2 = await cluster.engine.refreshTableRoutingMetadataFromAuthority(
        'items', {timeoutMs: 500},
      );
      t.equal(res2.outcome, METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE);
      t.equal(res2.reason, METADATA_AUTHORITY_UNAVAILABLE_REASON.TIMEOUT);
      t.equal(
        seenTimeouts.length,
        1,
        'follow-up PARTITIONS/SERVICES reads skipped when raw timeoutMs already expired',
      );
    } finally {
      cluster.close();
    }
  });

test('B6: canRetryEmptyWriteCandidates never bounds system partitions even with failFast',
  async (t) => {
    const systemRetry = canRetryEmptyWriteCandidates({
      attempt: 3,
      maxAttempts: 100,
      hasRoutableService: false,
      hasPartitionRecord: true,
      isSuperseded: false,
      sawNoHandler: true,
      deliveryMayHaveReachedHandler: false,
      readRetryLimit: 3,
      partitionId: 'nodes-p1',
      executionOptions: {failFastOnEmptyNoHandlerRoute: true},
    });
    t.equal(systemRetry, true, 'system partition nodes-p1 stays unbounded past readRetryLimit');

    const userBounded = canRetryEmptyWriteCandidates({
      attempt: 3,
      maxAttempts: 100,
      hasRoutableService: false,
      hasPartitionRecord: true,
      isSuperseded: false,
      sawNoHandler: true,
      deliveryMayHaveReachedHandler: false,
      readRetryLimit: 3,
      partitionId: 'items-p1',
      executionOptions: {failFastOnEmptyNoHandlerRoute: true},
    });
    t.equal(userBounded, false, 'user partition stops at readRetryLimit when failFast opted in');
  });

test('NB-r2-1 & NB-r2-2: ambiguous volatile BEGIN propagates reachability on promote and release',
  async (t) => {
    // NB-r2-1: retained ambiguous volatile participant promoted to authoritative keeps latch.
    {
      const rolledBack = [];
      let failPreSub = false;
      const coord = createDirectCoordinator({
        beginParticipant: async (_sessionId, partitionId) => {
          if (failPreSub) throw makePreSubmissionBeginError(partitionId);
          throw makeAmbiguousTimeoutError(partitionId);
        },
        rollbackParticipant: async (_sessionId, partitionId, req) => {
          rolledBack.push(partitionId);
          return answerParticipantTransactionRequest(
            {...req, operation: QUERY_OPERATION.ROLLBACK}, partitionId,
          );
        },
      });
      await coord.begin('s-nbr2-1');
      try {
        await coord.enlistParticipantsOwned(
          's-nbr2-1', ['p1'], PARTICIPANT_ENLISTMENT_MODE.VOLATILE_READ,
        );
      } catch (_err) {
        // expected ambiguous timeout
      }
      failPreSub = true;
      try {
        await coord.enlistParticipantsOwned(
          's-nbr2-1', ['p1'], PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE,
        );
      } catch (_err) {
        // expected pre-submission error on retry
      }
      const tx = coord.transactionsBySession.get('s-nbr2-1');
      t.equal(
        tx.participants.get('p1').beginDeliveryMayHaveReached,
        true,
        'promoted authoritative participant retains beginDeliveryMayHaveReached latch',
      );
      t.same(coord.getRollbackParticipantKeys(tx), ['p1'], 'P1 retained for rollback');
      await coord.rollback('s-nbr2-1');
      t.same(rolledBack, ['p1'], 'ROLLBACK delivered to promoted P1');
    }

    // NB-r2-2: releaseAttemptReadOnlyParticipants sends best-effort ROLLBACK to ambiguous entry.
    {
      const rolledBack = [];
      const coord = createDirectCoordinator({
        beginParticipant: async (_sessionId, partitionId, identity) => {
          if (partitionId === 'p-timeout') throw makeAmbiguousTimeoutError('p-timeout');
          return answerParticipantTransactionRequest(
            {...identity, operation: QUERY_OPERATION.BEGIN}, partitionId,
          );
        },
        rollbackParticipant: async (_sessionId, partitionId, req) => {
          rolledBack.push(partitionId);
          return answerParticipantTransactionRequest(
            {...req, operation: QUERY_OPERATION.ROLLBACK}, partitionId,
          );
        },
      });
      await coord.begin('s-nbr2-2');
      await coord.executeReadStatement('s-nbr2-2', null, async (transactionRead) => {
        const beforeKeys = transactionRead.snapshotReadOnlyParticipantKeys();
        try {
          await transactionRead.enlist(['p-ok', 'p-timeout']);
        } catch (_err) {
          // expected ambiguous timeout
        }
        await transactionRead.releaseAttemptReadOnlyParticipants(beforeKeys);
      });
      t.ok(rolledBack.includes('p-ok'), 'active volatile participant rolled back on attempt release');
      t.ok(
        rolledBack.includes('p-timeout'),
        'ambiguously timed-out volatile participant also rolled back on attempt release',
      );
    }
  });

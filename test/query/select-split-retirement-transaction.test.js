/**
 * Witness 2: Deterministic red-on-revert Core witness for explicit-transaction
 * SELECT across partition split + source retirement across SQLQueryEngine,
 * openApplicationDatabase, and pgwire.
 *
 * Covers:
 * - Subcase 2A (Pristine explicit tx): first non-locking SELECT before any
 *   prior participant/read/write/durable row replans onto V+1 under the EXACT
 *   same (transactionId, transactionEpoch), cleans up unbegun retired handle,
 *   and allows subsequent INSERT/UPDATE + COMMIT with full 2PC identity.
 * - Subcase 2B (Non-pristine explicit tx — transparent continuation UNSAFE):
 *   (i) prior read participant, (ii) prior write participant, (iii) locking
 *   read (SELECT ... FOR UPDATE), and (iv) active topology transition.
 *   Proves NO silent replan across generations, earlier participant identity
 *   preserved, unbegun P_src cleaned so ROLLBACK succeeds, routing cache
 *   refreshed to V+1, typed STALE_PARTITION_EPOCH / TOPOLOGY_TRANSITION_ACTIVE
 *   + deferRetry=true (ApplicationDatabaseError code + deferred=true, pgwire
 *   SQLSTATE 40001/55P03/57P03, NEVER XX000), and fresh retried tx succeeds.
 * - Subcase 2C (Ambiguously committed mutation guard): OUTCOME_UNKNOWN /
 *   commitPointReached / TRANSACTION_DECISION_IN_DOUBT is NEVER replayed or
 *   downgraded to STALE_PARTITION_EPOCH (08007 / TRANSACTION_OUTCOME_UNKNOWN
 *   strictly preserved).
 * - Subcase 2D (Negative control inside explicit tx): genuinely missing
 *   partition with unchanged authoritative topology and no active transition
 *   is NEVER falsely upgraded to STALE_PARTITION_EPOCH / retryable / 40001.
 */
import {test} from '../../src/test-helpers/tap.js';
import {TABLES} from '../../src/constants/index.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {PARTITION_TRANSITION_STATE} from
  '../../src/partition/partition-constants.js';
import {
  PARTICIPANT_TRANSACTION_FAILURE_CODE as TX_CODE,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {createBoundApplicationDatabaseRuntime} from
  '../../src/query/application-database.js';
import {ApplicationDatabaseError} from
  '../../src/query/application-database-error.js';
import {PG_ERROR_CODE} from '../../src/runtime/pgwire-protocol-constants.js';
import {resolveFailureSqlState} from '../../src/runtime/pgwire-result-mapper.js';
import {COMMIT_POINT_REACHED_FIELD} from
  '../../src/query/distributed/distributed-transaction-commit-point.js';
import {
  createSplitRetirementCluster,
  createTestPgWireAdapter,
  extractPgErrorSqlStates,
  installPostPlanEnlistPauseHook,
  runPgWireSequence,
} from './select-split-retirement-test-support.js';

const ITEMS_DDL =
  'CREATE TABLE items (id INTEGER PRIMARY KEY, tenant TEXT, name TEXT)';

function makeTwoPartitionCluster() {
  return createSplitRetirementCluster({
    tables: [
      {
        name: 'items',
        primaryKey: ['id'],
        ddl: ITEMS_DDL,
        version: 1,
        partitions: [
          {
            partitionId: 'items-p-sib',
            start: null,
            end: 100,
            rows: [{id: 10, tenant: 'acme', name: 'sib-row'}],
          },
          {
            partitionId: 'items-p-src',
            start: 100,
            end: null,
            rows: [
              {id: 120, tenant: 'acme', name: 'src-left'},
              {id: 220, tenant: 'acme', name: 'src-right'},
            ],
          },
        ],
      },
    ],
  });
}

function splitSrcInTwoPartitionCluster(cluster, dissolutionMode = 'incomplete', extra = {}) {
  cluster.applySplitOnAuthority({
    tableName: 'items',
    newVersion: 2,
    sourcePartitionId: 'items-p-src',
    dissolutionMode,
    keepSiblings: [{partitionId: 'items-p-sib', start: null, end: 100}],
    children: [
      {
        partitionId: 'items-p-left',
        start: 100,
        end: 200,
        rows: [{id: 120, tenant: 'acme', name: 'v2-left'}],
      },
      {
        partitionId: 'items-p-right',
        start: 200,
        end: null,
        rows: [{id: 220, tenant: 'acme', name: 'v2-right'}],
      },
    ],
    ...extra,
  });
}

test('Witness 2A (SQLQueryEngine): pristine explicit tx SELECT replans onto V+1 preserving exact (transactionId, transactionEpoch) and commits follow-up write',
  async (t) => {
    const cluster = makeTwoPartitionCluster();
    try {
      const sessionId = 'sess-pristine-engine';
      const beginRes = await cluster.engine.executeQuery('BEGIN', [], {sessionId});
      t.equal(beginRes.success, true, 'BEGIN succeeds');
      const txBefore = cluster.engine.transactionCoordinator.getTransaction(sessionId);
      const originalTxId = txBefore.transactionId;
      const originalTxEpoch = txBefore.transactionEpoch;

      const hook = installPostPlanEnlistPauseHook(cluster.engine, {
        onBeforeEnlist: async () => {
          splitSrcInTwoPartitionCluster(cluster, 'incomplete');
        },
      });

      const selectRes = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [220],
        {sessionId},
      );

      t.equal(selectRes.success, true, 'pristine tx SELECT succeeds on V+1');
      t.same(selectRes.rows, [{id: 220, name: 'v2-right'}], 'exact V+1 row returned');
      t.equal(hook.getEnlistCalls(), 2, 'planned/enlisted once on V, replanned once on V+1');

      const txAfterSelect = cluster.engine.transactionCoordinator.transactionsBySession.get(
        sessionId,
      );
      t.equal(txAfterSelect.transactionId, originalTxId, 'exact transactionId preserved');
      t.equal(txAfterSelect.transactionEpoch, originalTxEpoch, 'exact transactionEpoch preserved');
      t.equal(
        txAfterSelect.readOnlyParticipants?.has('items-p-src'),
        false,
        'retired unbegun P_src removed from readOnlyParticipants',
      );
      t.equal(
        txAfterSelect.readOnlyParticipants?.has('items-p-right'),
        true,
        'V+1 child enlisted as volatile read participant',
      );

      const writeRes = await cluster.engine.executeQuery(
        'INSERT INTO items (id, tenant, name) VALUES (?, ?, ?)',
        [230, 'acme', 'v2-inserted'],
        {sessionId},
      );
      t.equal(writeRes.success, true, 'follow-up INSERT in same tx succeeds on V+1');

      const commitRes = await cluster.engine.executeQuery('COMMIT', [], {sessionId});
      t.equal(commitRes.success, true, '2PC COMMIT succeeds cleanly');
      t.equal(commitRes.transactionId, originalTxId, 'COMMIT uses preserved transactionId');
      t.equal(
        commitRes.participants.includes('items-p-src'),
        false,
        'retired P_src is NEVER in committed 2PC participants',
      );

      const verifyRes = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [230],
      );
      t.same(verifyRes.rows, [{id: 230, name: 'v2-inserted'}], 'committed row durable on V+1');
    } finally {
      cluster.close();
    }
  });

test('Witness 2A (openApplicationDatabase): pristine db.transaction read-before-write succeeds across split + retirement',
  async (t) => {
    const cluster = makeTwoPartitionCluster();
    const runtime = createBoundApplicationDatabaseRuntime(cluster.engine);
    try {
      const db = runtime.openApplicationDatabase({applicationId: 'lagrange-images'});
      installPostPlanEnlistPauseHook(cluster.engine, {
        onBeforeEnlist: async () => {
          splitSrcInTwoPartitionCluster(cluster, 'complete');
        },
      });

      let outcome = null;
      let caught = null;
      try {
        outcome = await db.transaction(async (tx) => {
          const read = await tx.query('SELECT id, name FROM items WHERE id = ?', [120]);
          await tx.query(
            'UPDATE items SET name = ? WHERE id = ?',
            ['updated-after-split', 120],
          );
          return read.rows;
        });
      } catch (err) {
        caught = err;
      }

      t.equal(
        caught,
        null,
        `pristine app-db transaction should succeed (got: ${caught?.code} ${caught?.message})`,
      );
      t.same(outcome, [{id: 120, name: 'v2-left'}], 'pristine app-db transaction reads V+1 row');
      const after = await db.query('SELECT id, name FROM items WHERE id = ?', [120]);
      t.same(
        after.rows,
        [{id: 120, name: 'updated-after-split'}],
        'follow-up UPDATE committed cleanly via openApplicationDatabase',
      );
    } finally {
      runtime.close();
      cluster.close();
    }
  });

test('Witness 2B-i (prior read): non-pristine explicit tx refuses silent replan, cleans unbegun P_src, returns STALE_PARTITION_EPOCH + deferRetry across SQLQueryEngine, openApplicationDatabase, and pgwire',
  async (t) => {
    // Part 1: SQLQueryEngine
    {
      const cluster = makeTwoPartitionCluster();
      try {
        const sessionId = 'sess-nonpristine-read';
        await cluster.engine.executeQuery('BEGIN', [], {sessionId});
        const firstRead = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ?',
          [10],
          {sessionId},
        );
        t.equal(firstRead.success, true, 'first read on P_sib succeeds');

        const hook = installPostPlanEnlistPauseHook(cluster.engine, {
          onBeforeEnlist: async () => {
            splitSrcInTwoPartitionCluster(cluster, 'incomplete');
          },
        });

        const secondRead = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ?',
          [220],
          {sessionId},
        );

        t.equal(secondRead.success, false, 'second SELECT does NOT silently replan across generations');
        t.equal(hook.getEnlistCalls(), 1, 'no second enlistment attempt on non-pristine tx');
        t.equal(
          secondRead.errorCode,
          QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
          'returns documented typed STALE_PARTITION_EPOCH',
        );
        t.equal(secondRead.deferRetry, true, 'sets deferRetry=true');
        t.equal(
          cluster.cache.get(TABLES.TABLES, 'items')?.active_partition_version,
          2,
          'refreshes routing cache to V+1',
        );

        const tx = cluster.engine.transactionCoordinator.transactionsBySession.get(sessionId);
        t.equal(tx.readOnlyParticipants?.has('items-p-sib'), true, 'earlier P_sib participant preserved');
        t.equal(
          tx.readOnlyParticipants?.has('items-p-src'),
          false,
          'unbegun newly-failed P_src cleaned up so ROLLBACK cannot hang/fail',
        );

        const rollbackRes = await cluster.engine.executeQuery('ROLLBACK', [], {sessionId});
        t.equal(rollbackRes.success, true, 'ROLLBACK succeeds cleanly');

        // Fresh retried transaction succeeds immediately on V+1.
        await cluster.engine.executeQuery('BEGIN', [], {sessionId});
        const retried = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ?',
          [220],
          {sessionId},
        );
        const committed = await cluster.engine.executeQuery('COMMIT', [], {sessionId});
        t.equal(retried.success, true, 'fresh retried tx SELECT succeeds on V+1');
        t.same(retried.rows, [{id: 220, name: 'v2-right'}]);
        t.equal(committed.success, true, 'fresh retried tx COMMIT succeeds');
      } finally {
        cluster.close();
      }
    }

    // Part 2: openApplicationDatabase
    {
      const cluster = makeTwoPartitionCluster();
      const runtime = createBoundApplicationDatabaseRuntime(cluster.engine);
      try {
        const db = runtime.openApplicationDatabase({applicationId: 'lagrange-images'});
        let capturedError = null;
        try {
          await db.transaction(async (tx) => {
            await tx.query('SELECT id, name FROM items WHERE id = ?', [10]);
            installPostPlanEnlistPauseHook(cluster.engine, {
              onBeforeEnlist: async () => {
                splitSrcInTwoPartitionCluster(cluster, 'incomplete');
              },
            });
            await tx.query('SELECT id, name FROM items WHERE id = ?', [220]);
          });
        } catch (err) {
          capturedError = err;
        }
        t.ok(
          capturedError instanceof ApplicationDatabaseError,
          'throws ApplicationDatabaseError',
        );
        t.equal(
          capturedError?.code,
          QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
          'ApplicationDatabaseError carries code STALE_PARTITION_EPOCH',
        );
        t.equal(capturedError?.deferred, true, 'ApplicationDatabaseError carries deferred=true');

        const retriedRows = await db.transaction(async (tx) => {
          const r = await tx.query('SELECT id, name FROM items WHERE id = ?', [220]);
          return r.rows;
        });
        t.same(retriedRows, [{id: 220, name: 'v2-right'}], 'retried app-db tx succeeds on V+1');
      } finally {
        runtime.close();
        cluster.close();
      }
    }

    // Part 3: pgwire
    {
      const cluster = makeTwoPartitionCluster();
      try {
        const adapter = createTestPgWireAdapter(cluster.engine);
        let enlistCount = 0;
        const coord = cluster.engine.transactionCoordinator;
        const origEnlist = coord.enlistParticipantsOwned.bind(coord);
        coord.enlistParticipantsOwned = async (...args) => {
          enlistCount += 1;
          if (enlistCount === 2) {
            splitSrcInTwoPartitionCluster(cluster, 'incomplete');
          }
          return origEnlist(...args);
        };

        const exchanges = await runPgWireSequence(adapter, [
          'BEGIN',
          'SELECT id, name FROM items WHERE id = 10',
          'SELECT id, name FROM items WHERE id = 220',
          'ROLLBACK',
          'BEGIN',
          'SELECT id, name FROM items WHERE id = 220',
          'COMMIT',
        ]);

        const failureSqlStates = extractPgErrorSqlStates(exchanges[2]);
        t.equal(failureSqlStates.length, 1, 'pgwire emits ErrorResponse on stale second SELECT');
        t.ok(
          [
            PG_ERROR_CODE.SERIALIZATION_FAILURE,
            PG_ERROR_CODE.LOCK_NOT_AVAILABLE,
            PG_ERROR_CODE.CANNOT_CONNECT_NOW,
          ].includes(failureSqlStates[0]),
          `pgwire SQLSTATE is retryable (${failureSqlStates[0]}), NEVER XX000`,
        );
        t.not(failureSqlStates[0], PG_ERROR_CODE.INTERNAL_ERROR, 'pgwire SQLSTATE is never XX000');
        t.same(extractPgErrorSqlStates(exchanges[3]), [], 'pgwire ROLLBACK succeeds');
        t.same(extractPgErrorSqlStates(exchanges[5]), [], 'pgwire retried SELECT succeeds on V+1');
        t.same(extractPgErrorSqlStates(exchanges[6]), [], 'pgwire retried COMMIT succeeds');
      } finally {
        cluster.close();
      }
    }
  });

test('Witness 2B-ii (prior write) and 2B-iii (SELECT ... FOR UPDATE): non-pristine and locking reads refuse silent replan cleanly',
  async (t) => {
    // 2B-ii: Prior write staged on P_sib before SELECT on retired P_src.
    {
      const cluster = makeTwoPartitionCluster();
      try {
        const sessionId = 'sess-nonpristine-write';
        await cluster.engine.executeQuery('BEGIN', [], {sessionId});
        const upd = await cluster.engine.executeQuery(
          'UPDATE items SET name = ? WHERE id = ?',
          ['staged-write', 10],
          {sessionId},
        );
        t.equal(upd.success, true, 'prior write staged on P_sib');

        const hook = installPostPlanEnlistPauseHook(cluster.engine, {
          onBeforeEnlist: async () => {
            splitSrcInTwoPartitionCluster(cluster, 'incomplete');
          },
        });

        const sel = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ?',
          [220],
          {sessionId},
        );

        t.equal(sel.success, false, 'SELECT after staged write does NOT silently replan');
        t.equal(hook.getEnlistCalls(), 1);
        t.equal(sel.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
        t.equal(sel.deferRetry, true);

        const tx = cluster.engine.transactionCoordinator.transactionsBySession.get(sessionId);
        t.equal(tx.participants.has('items-p-sib'), true, 'prior write participant preserved');
        t.equal(tx.readOnlyParticipants?.has('items-p-src'), false, 'unbegun P_src cleaned');

        const rb = await cluster.engine.executeQuery('ROLLBACK', [], {sessionId});
        t.equal(rb.success, true, 'ROLLBACK succeeds cleanly after prior write');
      } finally {
        cluster.close();
      }
    }

    // 2B-iii: SELECT ... FOR UPDATE even as FIRST statement in explicit tx.
    {
      const cluster = makeTwoPartitionCluster();
      try {
        const sessionId = 'sess-locking-read';
        await cluster.engine.executeQuery('BEGIN', [], {sessionId});
        const hook = installPostPlanEnlistPauseHook(cluster.engine, {
          onBeforeEnlist: async () => {
            splitSrcInTwoPartitionCluster(cluster, 'incomplete');
          },
        });

        const lockRead = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ? FOR UPDATE',
          [220],
          {sessionId},
        );

        t.equal(lockRead.success, false, 'locking read does NOT silently replan');
        t.equal(hook.getEnlistCalls(), 1, 'no silent second attempt for locking read');
        t.equal(lockRead.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
        t.equal(lockRead.deferRetry, true);

        const rb = await cluster.engine.executeQuery('ROLLBACK', [], {sessionId});
        t.equal(rb.success, true, 'ROLLBACK succeeds cleanly after failed locking read');
      } finally {
        cluster.close();
      }
    }
  });

test('Witness 2B-iv: active transition refusal on non-pristine tx maps to TOPOLOGY_TRANSITION_ACTIVE and pgwire 55P03',
  async (t) => {
    const cluster = makeTwoPartitionCluster();
    try {
      const sessionId = 'sess-active-transition';
      await cluster.engine.executeQuery('BEGIN', [], {sessionId});
      const first = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [10],
        {sessionId},
      );
      t.equal(first.success, true);

      installPostPlanEnlistPauseHook(cluster.engine, {
        onBeforeEnlist: async () => {
          const tableRow = cluster.authorityTables.get('items');
          cluster.authorityTables.set('items', {
            ...tableRow,
            partition_transition_state: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
            updated_at: cluster.getNow() + 50,
          });
          cluster.partitions.get('items-p-src').splitReplication = {
            phase: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
          };
        },
      });

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [220],
        {sessionId},
      );

      t.equal(res.success, false);
      t.equal(
        res.errorCode,
        QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE,
        'active transition without newer version returns TOPOLOGY_TRANSITION_ACTIVE',
      );
      t.equal(res.deferRetry, true);
      t.equal(
        resolveFailureSqlState(res),
        PG_ERROR_CODE.LOCK_NOT_AVAILABLE,
        'pgwire maps TOPOLOGY_TRANSITION_ACTIVE to 55P03',
      );
      t.equal(
        resolveFailureSqlState({failureCode: TX_CODE.TOPOLOGY_TRANSITION_ACTIVE}),
        PG_ERROR_CODE.LOCK_NOT_AVAILABLE,
        'pgwire maps participant TOPOLOGY_TRANSITION_ACTIVE to 55P03',
      );
    } finally {
      cluster.close();
    }
  });

test('Witness 2C: ambiguously committed mutation guard strictly preserves OUTCOME_UNKNOWN / 08007 and never downgrades or replays',
  async (t) => {
    const cluster = makeTwoPartitionCluster();
    try {
      const sessionId = 'sess-outcome-unknown';
      await cluster.engine.executeQuery('BEGIN', [], {sessionId});

      const ambiguousFailure = {
        success: false,
        operation: 'SELECT',
        error: 'Transaction commit decision in doubt after commit point',
        errorCode: QUERY_ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN,
        outcomeUnknown: true,
        [COMMIT_POINT_REACHED_FIELD]: true,
        sqlState: PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN,
      };
      const origExecuteSelect = cluster.engine.queryExecutor.executeSelect.bind(
        cluster.engine.queryExecutor,
      );
      let calls = 0;
      cluster.engine.queryExecutor.executeSelect = async () => {
        calls += 1;
        // Even if topology changed concurrently, OUTCOME_UNKNOWN must NEVER
        // be replayed or rewritten to STALE_PARTITION_EPOCH.
        splitSrcInTwoPartitionCluster(cluster, 'incomplete');
        return ambiguousFailure;
      };

      const res = await cluster.engine.executeQuery(
        'SELECT id, name FROM items WHERE id = ?',
        [220],
        {sessionId},
      );
      cluster.engine.queryExecutor.executeSelect = origExecuteSelect;

      t.equal(calls, 1, 'ambiguously committed outcome is NEVER replayed');
      t.equal(res.success, false);
      t.equal(
        res.errorCode,
        QUERY_ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN,
        'TRANSACTION_OUTCOME_UNKNOWN strictly preserved',
      );
      t.equal(res[COMMIT_POINT_REACHED_FIELD], true, 'commitPointReached preserved');
      t.equal(
        resolveFailureSqlState(res),
        PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN,
        'pgwire SQLSTATE 08007 strictly preserved',
      );
    } finally {
      cluster.close();
    }
  });

test('Witness 2D (NEGATIVE CONTROL): genuinely missing partition inside explicit tx with unchanged topology is NEVER upgraded to STALE_PARTITION_EPOCH / retryable / 40001',
  async (t) => {
    const makeMissingCluster = () => createSplitRetirementCluster({
      tables: [
        {
          name: 'items',
          primaryKey: ['id'],
          ddl: ITEMS_DDL,
          version: 1,
          partitions: [
            {
              partitionId: 'items-p-sib',
              start: null,
              end: 100,
              rows: [{id: 10, tenant: 'acme', name: 'sib-row'}],
            },
            {
              partitionId: 'items-p-missing',
              start: 100,
              end: null,
              registerService: false,
              registered: false,
              rows: [],
            },
          ],
        },
      ],
    });

    // Pristine explicit tx negative control
    {
      const cluster = makeMissingCluster();
      try {
        const sessionId = 'sess-neg-pristine';
        await cluster.engine.executeQuery('BEGIN', [], {sessionId});
        const hook = installPostPlanEnlistPauseHook(cluster.engine, {
          onBeforeEnlist: async () => {},
        });
        const res = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ?',
          [220],
          {sessionId, timeoutMs: 250},
        );
        t.equal(res.success, false, 'pristine tx missing partition fails');
        t.equal(hook.getEnlistCalls(), 1, 'does not spin replanning on unchanged topology');
        t.not(res.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
          'pristine tx missing partition not upgraded to STALE_PARTITION_EPOCH');
        t.not(res.deferRetry, true, 'pristine tx missing partition not marked deferRetry');
        t.not(
          resolveFailureSqlState(res),
          PG_ERROR_CODE.SERIALIZATION_FAILURE,
          'not mapped to 40001',
        );
      } finally {
        cluster.close();
      }
    }

    // Non-pristine explicit tx negative control
    {
      const cluster = makeMissingCluster();
      try {
        const sessionId = 'sess-neg-nonpristine';
        await cluster.engine.executeQuery('BEGIN', [], {sessionId});
        const first = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ?',
          [10],
          {sessionId},
        );
        t.equal(first.success, true);

        const res = await cluster.engine.executeQuery(
          'SELECT id, name FROM items WHERE id = ?',
          [220],
          {sessionId, timeoutMs: 250},
        );
        t.equal(res.success, false, 'non-pristine tx missing partition fails');
        t.not(res.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
          'non-pristine tx missing partition not upgraded to STALE_PARTITION_EPOCH');
        t.not(res.errorCode, QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE,
          'non-pristine tx missing partition not upgraded to TOPOLOGY_TRANSITION_ACTIVE');
        t.not(res.deferRetry, true, 'non-pristine tx missing partition not marked deferRetry');
        t.not(
          resolveFailureSqlState(res),
          PG_ERROR_CODE.SERIALIZATION_FAILURE,
          'pgwire does not map unchanged missing partition to 40001',
        );
      } finally {
        cluster.close();
      }
    }
  });

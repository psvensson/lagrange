import assert from 'node:assert/strict';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {
  PARTICIPANT_CONCURRENCY_GRANULARITY,
  PARTICIPANT_READ_DEPENDENCY_SCOPE as READ_SCOPE,
  PARTICIPANT_TRANSACTION_FAILURE_CODE as CODE,
  PARTICIPANT_TRANSACTION_STATE as STATE,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {PARTITION_SERVICE_OPERATION} from '../../src/partition/partition-service-constants.js';
import {
  doExactKeyAndSpanOverlap,
  encodeGenerationHistoryFootprint,
  isGenerationRowTouchedByFootprint,
} from '../../src/partition/partition-footprint-span.js';
import {
  MAX_SCOPED_FOOTPRINT_TUPLES,
  assertStatementWriteFootprintConformance,
  extractStatementWriteFootprint,
} from '../../src/partition/partition-write-footprint-contract.js';
import {
  areGenerationRowsDisjointFromCandidate,
  decodeParticipantValidationText,
  getSessionReadDependencySnapshot,
} from '../../src/partition/partition-participant-read-dependencies.js';
import {validationTextOf} from '../../src/partition/partition-participant-transaction-bytes.js';
import {
  applyHydratedGenerationRow,
} from '../../src/partition/partition-row-key-generation-history.js';
import {
  findParticipantSession,
} from '../../src/partition/partition-participant-transaction-session.js';
import {
  getStagingReplayStats,
} from '../../src/partition/partition-participant-transaction-staging.js';
import {
  openParticipantTransactionStore,
  recordPartitionWriteOrigin,
} from '../../src/partition/partition-participant-transaction-store.js';
import {
  checkPartitionWriteLockingReadConflict,
  findConflictingStagedOrPreparedWrite,
  hasRowModificationSinceGeneration,
} from '../../src/partition/partition-locking-read-write-check.js';
import {
  acquireDbForUpdateReservation,
} from '../../src/partition/partition-locking-read-store.js';
import {
  executeLockingReadReservations,
} from '../../src/query/sql-locking-read-execution.js';
import {
  clearMemoryReservations,
} from '../../src/partition/partition-locking-read-reservation.js';
import {
  GENERATION_ORIGIN_INDEX,
  beginMessage,
  clearFixtureSingletons,
  commitMessage,
  identityOf,
  prepareMessage,
  queryMessage,
  resetFixtureSingletons,
  send,
  settleTicks,
  shutdownAll,
  startLeader,
  txMessage,
} from '../test-helpers/participant-transaction-fixture.js';

const OL_TABLE = 'order_line';
const OL_PK = Object.freeze(['w_id', 'd_id', 'o_id', 'line_number']);
const OL_COLS = Object.freeze([
  'w_id', 'd_id', 'o_id', 'line_number', 'amount_cents', 'delivery_d',
]);
const OL_SCHEMA = Object.freeze({
  columns: [
    {name: 'w_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'd_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'o_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'line_number', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'amount_cents', type: 'INTEGER', notNull: true},
    {name: 'delivery_d', type: 'TEXT'},
  ],
  primaryKey: ['w_id', 'd_id', 'o_id', 'line_number'],
  tableConstraints: [],
});
const TEXT_PK_SCHEMA = Object.freeze({
  columns: [
    {name: 'id', type: 'TEXT', primaryKey: true, notNull: true},
    {name: 'val', type: 'TEXT'},
  ],
  primaryKey: ['id'],
  tableConstraints: [],
});

const INSERT_OL =
  `INSERT INTO ${OL_TABLE} ` +
  '(w_id, d_id, o_id, line_number, amount_cents, delivery_d) VALUES (?, ?, ?, ?, ?, ?)';
const MARK_OL =
  `UPDATE ${OL_TABLE} SET delivery_d = ? WHERE w_id = ? AND d_id = ? AND o_id = ?`;
const SELECT_OL_PREFIX =
  `SELECT amount_cents, delivery_d FROM ${OL_TABLE} ` +
  'WHERE w_id = ? AND d_id = ? AND o_id = ? ORDER BY line_number';
const SELECT_OL_EXACT =
  `SELECT amount_cents, delivery_d FROM ${OL_TABLE} ` +
  'WHERE w_id = ? AND d_id = ? AND o_id = ? AND line_number = ?';

function txHex(prefix, n) {
  return `${prefix}${n.toString(16).padStart(31, '0')}`;
}

async function startOlLeader(partitionId, {enableWaitQueue = false, waitMs = 1000} = {}) {
  const started = await startLeader({tableName: OL_TABLE, schema: OL_SCHEMA}, partitionId);
  started.leader.concurrencyGranularity = PARTICIPANT_CONCURRENCY_GRANULARITY.ROW_KEY;
  started.leader.conflictSettleWaitMs = waitMs;
  if (enableWaitQueue) started.leader.cdcIntegrationService = {enabled: true};
  started.leader.controllablePort.setProposeHandler(async (entry) => {
    started.leader.controllablePort.commit(entry);
  });
  return started.leader;
}

async function commitTx(leader, tx) {
  const prep = await send(leader, prepareMessage(tx));
  assert.equal(prep.success, true, `PREPARE failed: ${JSON.stringify(prep)}`);
  const committed = await send(leader, commitMessage(tx, prep.preparedDigest));
  assert.equal(committed.success, true, `COMMIT failed: ${JSON.stringify(committed)}`);
  assert.equal(committed.state, STATE.COMMITTED);
}

test('Mod 1 & 2: mixed OR-then-AND prefix filtering, intersection, subsumption 1:1 invariant, and Cartesian overflow sentinel', () => {
  // 1. Prefix-tuple filtering by colMap (must loop tuple.length, not pkCols.length).
  const filtered = extractStatementWriteFootprint({
    sql: `UPDATE ${OL_TABLE} SET delivery_d = ? ` +
      'WHERE ((w_id = 1 AND d_id = 2) OR (w_id = 1 AND d_id = 3)) AND d_id = 2',
    params: ['ts'],
    pkCols: OL_PK,
    allCols: OL_COLS,
  });
  assertStatementWriteFootprintConformance(filtered);
  assert.equal(filtered.scoped, true);
  assert.deepEqual(filtered.rowKeys, []);
  assert.deepEqual(filtered.pkTuples, []);
  assert.deepEqual(filtered.prefixSpans, ['prefix:["1","2"]']);

  // 2. Mixed exact + span intersection across two scoped OR branches.
  const intersected = extractStatementWriteFootprint({
    sql: `UPDATE ${OL_TABLE} SET delivery_d = ? ` +
      'WHERE ((w_id = 1 AND d_id = 2 AND o_id = 50 AND line_number = 1) OR (w_id = 1 AND d_id = 3)) ' +
      'AND ((w_id = 1 AND d_id = 2) OR (w_id = 1 AND d_id = 3 AND o_id = 60))',
    params: ['ts'],
    pkCols: OL_PK,
    allCols: OL_COLS,
  });
  assertStatementWriteFootprintConformance(intersected);
  assert.equal(intersected.scoped, true);
  assert.deepEqual(intersected.rowKeys, ['["1","2","50","1"]']);
  assert.deepEqual(intersected.pkTuples, [[1, 2, 50, 1]]);
  assert.deepEqual(intersected.prefixSpans, ['prefix:["1","3","60"]']);

  // 3. Subsumed exact tuple dropped from BOTH rowKeys and pkTuples (1:1 invariant).
  const subsumed = extractStatementWriteFootprint({
    sql: `UPDATE ${OL_TABLE} SET delivery_d = ? ` +
      'WHERE (w_id = 1 AND d_id = 2 AND o_id = 50 AND line_number = 1) ' +
      'OR (w_id = 1 AND d_id = 2 AND o_id = 50) ' +
      'OR (w_id = 1 AND d_id = 4 AND o_id = 70 AND line_number = 2)',
    params: ['ts'],
    pkCols: OL_PK,
    allCols: OL_COLS,
  });
  assertStatementWriteFootprintConformance(subsumed);
  assert.equal(subsumed.scoped, true);
  assert.deepEqual(subsumed.rowKeys, ['["1","4","70","2"]']);
  assert.deepEqual(subsumed.pkTuples, [[1, 4, 70, 2]]);
  assert.deepEqual(subsumed.prefixSpans, ['prefix:["1","2","50"]']);

  // 4. Cartesian overflow sentinel returns unscoped (never falls back to leftEval prefix).
  const nineVals = Array.from({length: 9}, (_, i) => i + 1).join(', ');
  const overflow2d = extractStatementWriteFootprint({
    sql: `UPDATE items SET v = 1 WHERE k1 IN (${nineVals}) AND k2 IN (${nineVals})`,
    pkCols: ['k1', 'k2'],
    allCols: ['k1', 'k2', 'v'],
  });
  assert.equal(overflow2d.scoped, false);
  assert.deepEqual(overflow2d.rowKeys, []);
  assert.deepEqual(overflow2d.prefixSpans, []);

  const vals65 = Array.from({length: MAX_SCOPED_FOOTPRINT_TUPLES + 1}, (_, i) => i + 1).join(', ');
  const overflowPrefix = extractStatementWriteFootprint({
    sql: `UPDATE ${OL_TABLE} SET delivery_d = ? WHERE w_id = 1 AND d_id IN (${vals65})`,
    params: ['ts'],
    pkCols: OL_PK,
    allCols: OL_COLS,
  });
  assert.equal(overflowPrefix.scoped, false);
  assert.deepEqual(overflowPrefix.prefixSpans, []);
});

test('Mod 3: A5S own-session exact-vs-prefix write and read overlap forces replay and preserves read-your-own-writes', async () => {
  resetFixtureSingletons();
  const leader = await startOlLeader('p-mod3-ol');
  try {
    leader.db.prepare(INSERT_OL).run(1, 2, 50, 1, 100, null);

    // 1. Insert exact (1,2,50,2), then UPDATE prefix (1,2,50) -> MUST replay, then read prefix -> sees both rows updated!
    const tx1 = identityOf(txHex('1', 1), {partitionId: 'p-mod3-ol', sessionId: 'mod3-1'});
    assert.equal((await send(leader, beginMessage(tx1))).success, true);
    assert.equal(
      (await send(leader, queryMessage(tx1, INSERT_OL, [1, 2, 50, 2, 200, null]))).success,
      true,
    );
    const statsBeforeUpdate = getStagingReplayStats(leader);
    assert.equal(
      (await send(leader, queryMessage(tx1, MARK_OL, ['delivered-1', 1, 2, 50]))).success,
      true,
    );
    const statsAfterUpdate = getStagingReplayStats(leader);
    assert.equal(
      statsAfterUpdate.disjointDirectValidations,
      statsBeforeUpdate.disjointDirectValidations,
      'overlapping prefix UPDATE after exact INSERT must NOT take disjointDirectValidations',
    );
    const statsBeforeRead = getStagingReplayStats(leader);
    const readRes = await send(leader, queryMessage(tx1, SELECT_OL_PREFIX, [1, 2, 50]));
    const statsAfterRead = getStagingReplayStats(leader);
    assert.equal(readRes.success, true);
    assert.equal(readRes.rows.length, 2);
    assert.equal(readRes.rows[1].delivery_d, 'delivered-1');
    assert.equal(
      statsAfterRead.disjointDirectReads,
      statsBeforeRead.disjointDirectReads,
      'overlapping prefix SELECT after staged writes must NOT take disjointDirectReads',
    );
    await commitTx(leader, tx1);

    // 2. Reverse order: UPDATE prefix (1,2,50), then INSERT exact (1,2,50,3) -> MUST replay!
    const tx2 = identityOf(txHex('1', 2), {partitionId: 'p-mod3-ol', sessionId: 'mod3-2'});
    assert.equal((await send(leader, beginMessage(tx2))).success, true);
    assert.equal(
      (await send(leader, queryMessage(tx2, MARK_OL, ['delivered-2', 1, 2, 50]))).success,
      true,
    );
    const statsBeforeIns = getStagingReplayStats(leader);
    assert.equal(
      (await send(leader, queryMessage(tx2, INSERT_OL, [1, 2, 50, 3, 300, null]))).success,
      true,
    );
    const statsAfterIns = getStagingReplayStats(leader);
    assert.equal(
      statsAfterIns.disjointDirectValidations,
      statsBeforeIns.disjointDirectValidations,
      'overlapping exact INSERT after prefix UPDATE must NOT take disjointDirectValidations',
    );
    await commitTx(leader, tx2);
  } finally {
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('Mod 5: SPANS + exact-key accumulator retains SPANS scope, round-trips validationText, and enforces conflicts on both', async () => {
  resetFixtureSingletons();
  const leader = await startOlLeader('p-mod5-ol');
  try {
    leader.db.prepare(INSERT_OL).run(1, 2, 50, 1, 100, null);
    leader.db.prepare(INSERT_OL).run(1, 3, 60, 1, 200, null);

    const tx = identityOf(txHex('2', 1), {partitionId: 'p-mod5-ol', sessionId: 'mod5-1'});
    assert.equal((await send(leader, beginMessage(tx))).success, true);
    assert.equal(
      (await send(leader, queryMessage(tx, SELECT_OL_PREFIX, [1, 2, 50]))).success,
      true,
    );
    assert.equal(
      (await send(leader, queryMessage(tx, SELECT_OL_EXACT, [1, 3, 60, 1]))).success,
      true,
    );
    const session = findParticipantSession(leader, tx);
    assert.equal(session.readScope, READ_SCOPE.SPANS, 'exact read must never downgrade SPANS->KEYS');
    assert.equal(session.readKeyCount, 1);
    assert.equal(session.readPrefixSpanCount, 1);
    assert.deepEqual([...session.readRowKeys], ['["1","3","60","1"]']);
    assert.deepEqual([...session.readPrefixSpans], ['prefix:["1","2","50"]']);

    const snap = getSessionReadDependencySnapshot(session);
    const valText = validationTextOf(0, 'p-mod5-ol', GENERATION_ORIGIN_INDEX, snap);
    const decoded = decodeParticipantValidationText(valText);
    assert.equal(decoded?.readScope, READ_SCOPE.SPANS);
    assert.deepEqual(decoded?.readKeys, ['["1","3","60","1"]']);
    assert.deepEqual(decoded?.readPrefixSpans, ['prefix:["1","2","50"]']);

    // Intervening commit on the exact read key (1,3,60,1) must trigger STALE_READ.
    const txOther = identityOf(txHex('2', 2), {partitionId: 'p-mod5-ol', sessionId: 'mod5-2'});
    assert.equal((await send(leader, beginMessage(txOther))).success, true);
    assert.equal(
      (await send(leader, queryMessage(txOther, MARK_OL, ['mod', 1, 3, 60]))).success,
      true,
    );
    await commitTx(leader, txOther);

    const staleWrite = await send(leader, queryMessage(tx, INSERT_OL, [1, 4, 70, 1, 50, null]));
    assert.equal(staleWrite.success, false);
    assert.equal(staleWrite.failureCode, CODE.STALE_READ);
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, tx));
  } finally {
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('Mod 6: single-column TEXT PK reserved values prefix:* and * fail closed without throwing in validationTextOf', async () => {
  resetFixtureSingletons();
  const started = await startLeader({tableName: 'kv', schema: TEXT_PK_SCHEMA}, 'p-mod6-kv');
  const leader = started.leader;
  leader.concurrencyGranularity = PARTICIPANT_CONCURRENCY_GRANULARITY.ROW_KEY;
  leader.controllablePort.setProposeHandler(async (entry) => {
    leader.controllablePort.commit(entry);
  });
  try {
    leader.db.prepare('INSERT INTO kv (id, val) VALUES (?, ?)').run('prefix:foo', 'v1');
    leader.db.prepare('INSERT INTO kv (id, val) VALUES (?, ?)').run('*', 'v2');

    for (const reserved of ['prefix:foo', '*']) {
      const fp = extractStatementWriteFootprint({
        sql: 'UPDATE kv SET val = ? WHERE id = ?',
        params: ['new', reserved],
        pkCols: ['id'],
        allCols: ['id', 'val'],
      });
      assert.equal(fp.scoped, false, `reserved key "${reserved}" must widen to unscoped`);

      const encodedHistory = encodeGenerationHistoryFootprint({
        scoped: true,
        hasUnscopedWrite: false,
        rowKeys: [reserved],
        prefixSpans: [],
      });
      assert.equal(encodedHistory.scoped, 0);

      const tx = identityOf(txHex('3', reserved.length), {
        partitionId: 'p-mod6-kv',
        sessionId: `mod6-${reserved}`,
      });
      assert.equal((await send(leader, beginMessage(tx))).success, true);
      const readRes = await send(
        leader, queryMessage(tx, 'SELECT val FROM kv WHERE id = ?', [reserved]),
      );
      assert.equal(readRes.success, true);
      const sess = findParticipantSession(leader, tx);
      assert.equal(sess.readScope, READ_SCOPE.PARTITION);
      const valText = validationTextOf(
        0, 'p-mod6-kv', GENERATION_ORIGIN_INDEX, getSessionReadDependencySnapshot(sess),
      );
      assert.equal(decodeParticipantValidationText(valText)?.readScope, READ_SCOPE.PARTITION);
      await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, tx));
    }
  } finally {
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('Mod 6 & 9: pre-v2 raw JSON array row_keys_text fails closed across all 3 generation-history readers', () => {
  const preV2Row = {generation: 1, scoped: 1, row_keys_text: '["k1"]'};
  const disjointCandidate = {
    rowKeys: new Set(['k2']),
    prefixSpans: new Set(),
    hasUnscopedWrite: false,
    readScope: READ_SCOPE.NONE,
    readKeys: new Set(),
    readPrefixSpans: new Set(),
    hasUnscopedRead: false,
  };

  // Reader 1: isGenerationRowTouchedByFootprint / areGenerationRowsDisjointFromCandidate
  assert.equal(isGenerationRowTouchedByFootprint(preV2Row, 1, disjointCandidate), true);
  assert.equal(areGenerationRowsDisjointFromCandidate([preV2Row], 0, disjointCandidate), false);

  // Reader 2: applyHydratedGenerationRow
  const scopedGens = new Set();
  const committedGenMap = new Map();
  const committedSpanMap = new Map();
  assert.equal(
    applyHydratedGenerationRow(preV2Row, 1, scopedGens, committedGenMap, committedSpanMap),
    false,
  );
  assert.equal(scopedGens.size, 0);

  // Reader 3: hasRowModificationSinceGeneration (partition-locking-read-write-check.js)
  const db = new Database(':memory:');
  try {
    openParticipantTransactionStore(db);
    recordPartitionWriteOrigin(db, {index: 1, term: 1});
    db.prepare('UPDATE _partition_write_generation SET generation = 1 WHERE singleton = 1').run();
    db.prepare(
      'INSERT INTO _partition_write_generation_history (generation, scoped, row_keys_text) ' +
      'VALUES (1, 1, ?)',
    ).run('["k1"]');
    assert.equal(hasRowModificationSinceGeneration(db, 0, ['k2']), true);
  } finally {
    db.close();
  }
});

test('Mod 4 & 9: locking-read reciprocal exclusion with prefix writes and mixed-OR FOR UPDATE candidate resolution', async () => {
  resetFixtureSingletons();
  clearMemoryReservations();
  const leader = await startOlLeader('p-mod4-ol');
  try {
    leader.db.prepare(INSERT_OL).run(1, 2, 50, 1, 100, null);
    leader.db.prepare(INSERT_OL).run(1, 1, 99, 1, 200, null);

    // 1. Durable FOR UPDATE lock on (1,2,50,1) must refuse prefix DELIVERY_MARK_LINES AND mixed OR.
    const acquired = acquireDbForUpdateReservation(leader.db, {
      rowKey: 'order_line:p-mod4-ol:["1","2","50","1"]',
      tableName: OL_TABLE,
      partitionId: 'p-mod4-ol',
      transactionId: 'tx-lock-holder',
      sessionId: 'sess-lock-holder',
      acquiredAt: 1000,
    });
    assert.equal(acquired.status, 'acquired');
    const prefixConflict = checkPartitionWriteLockingReadConflict(leader, {
      sql: MARK_OL,
      params: ['ts', 1, 2, 50],
      transactionId: 'tx-writer-1',
    });
    assert.equal(prefixConflict?.conflict, true, 'prefix write must conflict with FOR UPDATE row');

    const mixedOrConflict = checkPartitionWriteLockingReadConflict(leader, {
      sql: `UPDATE ${OL_TABLE} SET delivery_d = ? ` +
        'WHERE (w_id = 1 AND d_id = 1 AND o_id = 99 AND line_number = 1) ' +
        'OR (w_id = 1 AND d_id = 2 AND o_id = 50)',
      params: ['ts'],
      transactionId: 'tx-writer-2',
    });
    assert.equal(
      mixedOrConflict?.conflict,
      true,
      'mixed exact+prefix OR write must conflict with FOR UPDATE row under the prefix branch',
    );

    // 2. Staged prefix write (1,2,50) blocks FOR UPDATE on (1,2,50,1) but allows disjoint (1,1,99,1).
    leader.db.prepare('DELETE FROM _lagrange_locking_read_reservations').run();
    const txStage = identityOf(txHex('4', 1), {partitionId: 'p-mod4-ol', sessionId: 'mod4-stage'});
    assert.equal((await send(leader, beginMessage(txStage))).success, true);
    assert.equal(
      (await send(leader, queryMessage(txStage, MARK_OL, ['ts', 1, 2, 50]))).success,
      true,
    );
    assert.equal(
      findConflictingStagedOrPreparedWrite(leader, {
        tableName: OL_TABLE,
        pkValues: [1, 2, 50, 1],
        transactionId: 'tx-for-update',
      }),
      txStage.transactionId,
    );
    assert.equal(
      findConflictingStagedOrPreparedWrite(leader, {
        tableName: OL_TABLE,
        pkValues: [1, 1, 99, 1],
        transactionId: 'tx-for-update',
      }),
      null,
    );
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txStage));

    // 3. Mod 4: mixed-OR SELECT ... FOR UPDATE (1 exact + 1 prefix) must NOT take the single-pkTuple
    // shortcut in resolveCanonicalPkTuples (must invoke fallback candidate query).
    let fallbackSelects = 0;
    const mockEngine = {
      partitionServicesProvider: () => new Map([['p-mod4-ol', leader]]),
      getTableInfo: () => ({
        table_name: OL_TABLE,
        primary_key: OL_PK.join(','),
        schema_json: JSON.stringify({primaryKey: OL_PK}),
      }),
      getTablePartitions: () => [{
        partition_id: 'p-mod4-ol',
        partition_key_start: null,
        partition_key_end: null,
      }],
      queryExecutor: {
        async executeSelect() {
          fallbackSelects += 1;
          return {
            success: true,
            rows: [{w_id: 1, d_id: 2, o_id: 50, line_number: 1}],
          };
        },
      },
    };
    const mixedSelectAst = {
      type: 'SELECT',
      locking: {strength: 'UPDATE'},
      columns: [{type: 'column_ref', column: 'amount_cents'}],
      from: {type: 'table', name: OL_TABLE},
      where: {
        type: 'binary',
        operator: 'OR',
        left: {
          type: 'binary',
          operator: 'AND',
          left: {
            type: 'binary',
            operator: 'AND',
            left: {
              type: 'binary', operator: '=',
              left: {type: 'column_ref', column: 'w_id'}, right: {type: 'literal', value: 1},
            },
            right: {
              type: 'binary', operator: '=',
              left: {type: 'column_ref', column: 'd_id'}, right: {type: 'literal', value: 1},
            },
          },
          right: {
            type: 'binary',
            operator: 'AND',
            left: {
              type: 'binary', operator: '=',
              left: {type: 'column_ref', column: 'o_id'}, right: {type: 'literal', value: 99},
            },
            right: {
              type: 'binary', operator: '=',
              left: {type: 'column_ref', column: 'line_number'},
              right: {type: 'literal', value: 1},
            },
          },
        },
        right: {
          type: 'binary',
          operator: 'AND',
          left: {
            type: 'binary', operator: '=',
            left: {type: 'column_ref', column: 'w_id'}, right: {type: 'literal', value: 1},
          },
          right: {
            type: 'binary', operator: '=',
            left: {type: 'column_ref', column: 'd_id'}, right: {type: 'literal', value: 2},
          },
        },
      },
    };
    const lockRes = await executeLockingReadReservations({
      engine: mockEngine,
      ast: mixedSelectAst,
      params: [],
      sessionId: 'sess-mixed-or',
      transactionRead: {identity: {transactionId: txHex('4', 9)}},
      selectResult: {success: true, rows: [{amount_cents: 100}], partitions: ['p-mod4-ol']},
    });
    assert.equal(lockRes.success, true);
    assert.equal(
      fallbackSelects,
      1,
      'mixed-OR FOR UPDATE must query canonical PK rows instead of locking wrong exact pkTuples[0]',
    );
  } finally {
    clearMemoryReservations();
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('Mod 7 & 9: FIFO waiter wake wakes exact before overlapping prefix waiter and detects prefix-only holder deadlock cycles', async () => {
  resetFixtureSingletons();
  const leader = await startOlLeader('p-mod7-ol', {enableWaitQueue: true, waitMs: 2000});
  try {
    leader.db.prepare(INSERT_OL).run(1, 1, 10, 1, 100, null);
    leader.db.prepare(INSERT_OL).run(1, 2, 20, 1, 200, null);
    leader.db.prepare(INSERT_OL).run(1, 3, 30, 1, 300, null);

    // 1. FIFO wake ordering: H holds (1,3,30); W1 waits on exact (1,3,30,2); W2 waits on prefix (1,3,30).
    // When H rolls back, W1 wakes first and stages (holding (1,3,30,2)) while W2 remains parked until W1 commits.
    const txH = identityOf(txHex('5', 1), {partitionId: 'p-mod7-ol', sessionId: 'fifo-h'});
    const txW1 = identityOf(txHex('5', 2), {partitionId: 'p-mod7-ol', sessionId: 'fifo-w1'});
    const txW2 = identityOf(txHex('5', 3), {partitionId: 'p-mod7-ol', sessionId: 'fifo-w2'});
    assert.equal((await send(leader, beginMessage(txH))).success, true);
    assert.equal((await send(leader, beginMessage(txW1))).success, true);
    assert.equal((await send(leader, beginMessage(txW2))).success, true);
    assert.equal((await send(leader, queryMessage(txH, MARK_OL, ['h', 1, 3, 30]))).success, true);

    let w1Done = false;
    let w2Done = false;
    const w1Promise = send(
      leader, queryMessage(txW1, INSERT_OL, [1, 3, 30, 2, 350, null]),
    ).then((res) => {
      w1Done = true;
      return res;
    });
    await settleTicks(4);
    const w2Promise = send(
      leader, queryMessage(txW2, MARK_OL, ['w2', 1, 3, 30]),
    ).then((res) => {
      w2Done = true;
      return res;
    });
    await settleTicks(4);
    assert.equal(w1Done, false);
    assert.equal(w2Done, false);

    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txH));
    await settleTicks(6);
    assert.equal(w1Done, true, 'first FIFO waiter W1 must wake and acquire (1,3,30,2)');
    assert.equal(w2Done, false, 'overlapping prefix waiter W2 must stay parked while W1 holds');
    assert.equal((await w1Promise).success, true);
    await commitTx(leader, txW1);
    const w2Res = await w2Promise;
    assert.equal(w2Res.success, true, `W2 must wake and acquire after W1 commits: ${JSON.stringify(w2Res)}`);
    await commitTx(leader, txW2);

    // 2. Prefix-only holder deadlock cycle: T1 holds prefix (1,1,10), T2 holds prefix (1,2,20).
    // T1 waits on (1,2,20,2) (held by T2); T2 requests (1,1,10,2) (held by T1) -> cycle doomed!
    const txC1 = identityOf(txHex('5', 4), {partitionId: 'p-mod7-ol', sessionId: 'cyc-1'});
    const txC2 = identityOf(txHex('5', 5), {partitionId: 'p-mod7-ol', sessionId: 'cyc-2'});
    assert.equal((await send(leader, beginMessage(txC1))).success, true);
    assert.equal((await send(leader, beginMessage(txC2))).success, true);
    assert.equal((await send(leader, queryMessage(txC1, MARK_OL, ['c1', 1, 1, 10]))).success, true);
    assert.equal((await send(leader, queryMessage(txC2, MARK_OL, ['c2', 1, 2, 20]))).success, true);

    const c1WaitPromise = send(leader, queryMessage(txC1, INSERT_OL, [1, 2, 20, 2, 10, null]));
    await settleTicks(4);
    const c2CycleRes = await send(leader, queryMessage(txC2, INSERT_OL, [1, 1, 10, 2, 20, null]));
    assert.equal(c2CycleRes.success, false);
    assert.equal(c2CycleRes.deadlockDetected, true, 'prefix-only holder AB-BA cycle must be detected');
    assert.equal(c2CycleRes.sqlState, '40001');

    // Survivor T1 wakes immediately (victim T2's prefix claims were released on doom) and commits!
    const c1StageRes = await c1WaitPromise;
    assert.equal(c1StageRes.success, true, `cycle survivor T1 failed: ${JSON.stringify(c1StageRes)}`);
    await commitTx(leader, txC1);
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txC2));
  } finally {
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('Verifier P0 regression: composite TEXT PK starting with __uq__: enforces phantom-read and write-write exclusion without false unique-key overlap', async () => {
  // 1. Direct overlap algebra: genuine secondary unique key does NOT falsely overlap a normal PK span,
  //    while a composite TEXT PK starting with '__uq__:' DOES overlap its own leading prefix span.
  assert.equal(
    doExactKeyAndSpanOverlap('["__uq__:email","a@b.com"]', 'prefix:["1","2"]'),
    false,
    'secondary unique-index key must not falsely overlap a normal PK prefix span',
  );
  assert.equal(
    doExactKeyAndSpanOverlap('["__uq__:foo","1"]', 'prefix:["__uq__:foo"]'),
    true,
    'composite TEXT PK starting with __uq__: must overlap its own prefix span',
  );

  // 2. End-to-end PartitionService isolation on PRIMARY KEY (tenant TEXT, id INTEGER).
  resetFixtureSingletons();
  const compositeTextSchema = {
    columns: [
      {name: 'tenant', type: 'TEXT', primaryKey: true, notNull: true},
      {name: 'id', type: 'INTEGER', primaryKey: true, notNull: true},
      {name: 'val', type: 'TEXT'},
    ],
    primaryKey: ['tenant', 'id'],
    tableConstraints: [],
  };
  const started = await startLeader(
    {tableName: 'tenant_items', schema: compositeTextSchema},
    'p-uq-prefix-text',
  );
  const {leader} = started;
  leader.concurrencyGranularity = PARTICIPANT_CONCURRENCY_GRANULARITY.ROW_KEY;
  leader.controllablePort.setProposeHandler(async (entry) => {
    leader.controllablePort.commit(entry);
  });
  try {
    leader.db.prepare('INSERT INTO tenant_items (tenant, id, val) VALUES (?, ?, ?)').run(
      '__uq__:foo', 1, 'seed',
    );
    const selectPrefix = 'SELECT id, val FROM tenant_items WHERE tenant = ? ORDER BY id';
    const updatePrefix = 'UPDATE tenant_items SET val = ? WHERE tenant = ?';
    const insertExact = 'INSERT INTO tenant_items (tenant, id, val) VALUES (?, ?, ?)';

    // 2a. Phantom-read refusal: T1 reads prefix ('__uq__:foo'), T2 inserts ('__uq__:foo', 2) and commits,
    //     T1 tries to update/prepare -> MUST be refused with STALE_READ / CONFLICT (40001).
    const txRead = identityOf(txHex('6', 1), {
      partitionId: 'p-uq-prefix-text', sessionId: 'uq-phantom-reader',
    });
    const txIns = identityOf(txHex('6', 2), {
      partitionId: 'p-uq-prefix-text', sessionId: 'uq-phantom-writer',
    });
    assert.equal((await send(leader, beginMessage(txRead))).success, true);
    assert.equal((await send(leader, beginMessage(txIns))).success, true);
    const readRes = await send(leader, queryMessage(txRead, selectPrefix, ['__uq__:foo']));
    assert.equal(readRes.success, true);
    assert.equal(readRes.rows.length, 1);

    assert.equal(
      (await send(leader, queryMessage(txIns, insertExact, ['__uq__:foo', 2, 'phantom']))).success,
      true,
    );
    await commitTx(leader, txIns);

    const afterPhantomWrite = await send(
      leader, queryMessage(txRead, updatePrefix, ['stale-upd', '__uq__:foo']),
    );
    const phantomRefused = !afterPhantomWrite.success ?
      afterPhantomWrite :
      await send(leader, prepareMessage(txRead));
    assert.equal(
      phantomRefused.success,
      false,
      'phantom insert under __uq__: prefix must refuse reader',
    );
    assert.ok(
      phantomRefused.failureCode === CODE.STALE_READ ||
      phantomRefused.failureCode === CODE.CONFLICT,
      `expected STALE_READ or CONFLICT, got ${JSON.stringify(phantomRefused)}`,
    );
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txRead));

    // 2b. Concurrent write-write refusal: T3 holds prefix UPDATE on ('__uq__:foo'),
    //     T4 attempts concurrent INSERT ('__uq__:foo', 3) -> MUST be refused ALREADY_ACTIVE!
    const txW1 = identityOf(txHex('6', 3), {
      partitionId: 'p-uq-prefix-text', sessionId: 'uq-ww-prefix',
    });
    const txW2 = identityOf(txHex('6', 4), {
      partitionId: 'p-uq-prefix-text', sessionId: 'uq-ww-exact',
    });
    assert.equal((await send(leader, beginMessage(txW1))).success, true);
    assert.equal((await send(leader, beginMessage(txW2))).success, true);
    assert.equal(
      (await send(leader, queryMessage(txW1, updatePrefix, ['locked', '__uq__:foo']))).success,
      true,
    );
    const wwRes = await send(
      leader, queryMessage(txW2, insertExact, ['__uq__:foo', 3, 'concurrent']),
    );
    assert.equal(
      wwRes.success,
      false,
      'concurrent insert under __uq__: prefix write must be refused',
    );
    assert.equal(wwRes.failureCode, CODE.ALREADY_ACTIVE);

    // Reverse order: T5 holds exact INSERT ('__uq__:foo', 4), T6 attempts prefix UPDATE ('__uq__:foo') -> ALREADY_ACTIVE!
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txW1));
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txW2));
    const txW3 = identityOf(txHex('6', 5), {
      partitionId: 'p-uq-prefix-text', sessionId: 'uq-ww-exact-first',
    });
    const txW4 = identityOf(txHex('6', 6), {
      partitionId: 'p-uq-prefix-text', sessionId: 'uq-ww-prefix-second',
    });
    assert.equal((await send(leader, beginMessage(txW3))).success, true);
    assert.equal((await send(leader, beginMessage(txW4))).success, true);
    assert.equal(
      (await send(leader, queryMessage(txW3, insertExact, ['__uq__:foo', 4, 'first']))).success,
      true,
    );
    const wwRevRes = await send(
      leader, queryMessage(txW4, updatePrefix, ['second', '__uq__:foo']),
    );
    assert.equal(
      wwRevRes.success,
      false,
      'concurrent prefix update over __uq__: exact insert must be refused',
    );
    assert.equal(wwRevRes.failureCode, CODE.ALREADY_ACTIVE);
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txW3));
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txW4));
  } finally {
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});
